// A maker takes its offer off the market at once (issue #18; docs/maker-api.md, docs/api.md §3.2):
// "cancel now" through the maker's local API spends the offer's coin through the Owner leaf into
// the same offer at the next epoch, which voids every quote signed for the old one, and tells
// Striker alongside (`DELETE /v1/offers/<offerId>`, signed by the maker key). "Replace now" rests
// the offer at its new epoch with a new quote. Black-box: the maker is the `striker-maker` binary,
// outcomes are checked on arkd's indexer and Striker's public API and event stream.
import { ArkAddress, SingleKey } from '@arkade-os/sdk';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BUY_BTC, type OfferContract, offerContract } from '../../contracts/offer.js';
import {
  type BookOffer,
  BTC,
  type Event,
  type RemovalEvent,
  type RenewalEvent,
  StrikerClient,
} from '../../sdk/ts/src/index.js';
import { makerApi, type MakerOffer, type MakerProcess, startMaker, writeMakerConfig } from '../actors/maker.js';
import { takerB } from '../actors/taker-b.js';
import {
  assetOf,
  coinsAt,
  connect,
  disposeWallets,
  type Env,
  faucet,
  freshSecret,
  fund,
  harnessWallet,
  hex,
  holdings,
  issueAsset,
  sleep,
  unhex,
  waitFor,
} from '../env.js';
import { launch, type Sut } from '../sut.js';
import { buildTx, pkScriptOf, refusedByCovenant, submit, walletInputs } from '../tx.js';

const UNIT = 100_000_000n;
/** 100 000 USD/BTC: sats per asset base unit. */
const PRICE = { num: 1n, den: 100_000n };
/** 95 000 USD/BTC: more units per sat for the taker. */
const CHEAP = { num: 95n, den: 10_000_000n };
const LIMIT = { num: '99000', den: '1' };
const SELL = 50_000n;
const FEE = 500n;
const OFFER: Omit<MakerOffer, 'assetId'> = { rate: PRICE, sats: 100_000n, units: 1_000n * UNIT };
/** A week: every regtest coin is inside Striker's renew window at once. */
const WINDOW = 7n * 86_400n;

let env: Env;
let usd: Awaited<ReturnType<typeof issueAsset>>;
let feeAddress: string;
const running: (Sut | MakerProcess)[] = [];
const sockets: { close(): void }[] = [];
const dirs: string[] = [];

before(async () => {
  env = await connect();
  usd = await issueAsset(env);
  feeAddress = (await harnessWallet(env, freshSecret())).address;
});
after(async () => {
  sockets.splice(0).forEach(s => s.close());
  await Promise.all(running.splice(0).map(p => p.stop()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await disposeWallets();
});

const offerIdOf = (address: string) => hex(ArkAddress.decode(address).pkScript);
const outpoint = (c: { txid: string; vout: number }) => `${c.txid}:${c.vout}`;
const operatorKey = () => unhex(env.info.signerPubkey).slice(-32);

/** A Striker with an empty book, and a standalone maker resting one offer with it. */
async function standalone(renew?: { windowSecs: bigint }) {
  const s = await launch(env, usd, [], { feeSats: FEE, feeAddress, ...(renew ? { renew } : {}) });
  running.push(s);
  assert.ok(s.api, 'the SUT reports no Striker API');
  const dir = mkdtempSync(join(tmpdir(), 'striker-cancel-'));
  dirs.push(dir);
  const files = { dir, secret: freshSecret() };
  const config = writeMakerConfig(env, files, s.api, { assetId: usd.assetId, ...OFFER });
  const m = startMaker(config, 'maker');
  running.push(m);
  const api = makerApi((await m.next('api', undefined, 60_000)).url);
  const wallet = await m.next('wallet', undefined, 60_000);
  await fund(env, wallet.address, OFFER.sats + 20_000n, { issuer: usd, units: OFFER.units });
  const resting = await m.next('resting', undefined, 120_000);
  return { striker: s.api, sut: s, maker: m, api, secret: files.secret, resting };
}

async function book(api: string): Promise<BookOffer[]> {
  return (await new StrikerClient(api).book(BTC, usd.assetId)).offers;
}

/** A WebSocket on `offer:<id>` topics, collecting their events. */
async function watch(api: string, ids: string[]) {
  const events: Event[] = [];
  const ws = await new StrikerClient(api).connect(m => {
    if (m.type === 'trade' || m.type === 'renewal' || m.type === 'removal') events.push(m);
  });
  ws.send({ type: 'subscribe', topics: ids.map(id => `offer:${id}`), since: 0 });
  sockets.push(ws);
  await sleep(300);
  return {
    events,
    removal: (id: string) =>
      waitFor(
        async () => events.find((e): e is RemovalEvent => e.type === 'removal' && e.offerId === id),
        `removal of ${id.slice(0, 12)}…`,
        30_000,
      ),
    renewals: () => events.filter((e): e is RenewalEvent => e.type === 'renewal'),
  };
}

/** Sends `DELETE /v1/offers/<id>` signed by `secret` at `timestamp` (unix ms). */
async function deleteOffer(api: string, id: string, secret: Uint8Array, timestamp = Date.now()) {
  const ts = new Uint8Array(8);
  new DataView(ts.buffer).setBigUint64(0, BigInt(timestamp), true);
  const digest = sha256(Buffer.concat([Buffer.from('striker/offer-cancel/v1'), unhex(id), ts]));
  const res = await fetch(`${api}/v1/offers/${id}`, {
    method: 'DELETE',
    headers: { 'Striker-Signature': hex(schnorr.sign(digest, secret)), 'Striker-Timestamp': String(timestamp) },
  });
  return { status: res.status, body: await res.json() as any };
}

/** The offer covenant the maker rests, at `epoch`. */
function offerAt(resting: Record<string, any>, epoch: bigint): OfferContract {
  return offerContract(
    {
      maker: unhex(resting.pubkey),
      epoch,
      asset: usd.assetId,
      striker: unhex(resting.striker),
      renewWindow: BigInt(resting.renewWindow),
      maxFee: BigInt(resting.maxFee),
    },
    { key: operatorKey(), exitDelaySeconds: BigInt(env.info.unilateralExitDelay) },
  );
}

/** Taker B buys with `SELL` sats against the offer at `address`, which must pay at `price`. */
async function fillAt(api: string, address: string, price: { num: bigint; den: bigint }) {
  const before = await holdings(env, address, usd.assetId);
  const b = await takerB(env, SELL + 20_000n);
  const r = await b.trade(api, {
    market: { base: BTC, quote: usd.assetId },
    sell: BTC,
    amount: { exact: 'in', value: SELL },
    limit: LIMIT,
  });
  const after = await waitFor(async () => {
    const h = await holdings(env, address, usd.assetId);
    return h.asset < before.asset ? h : undefined;
  }, 'maker change');
  assert.equal(before.asset - after.asset, r.received, 'the offer sold exactly what the taker bought');
  const owed = (r.received * price.num + price.den - 1n) / price.den;
  assert.ok(after.sats - before.sats >= owed, `maker got ${after.sats - before.sats} sats, its price is ${owed}`);
  return r;
}

test(
  'cancel now voids the old quote at arkd and takes the offer off the book; replace now rests and fills at the new epoch',
  {
    timeout: 600_000,
  },
  async t => {
    const { striker, api, secret, resting } = await standalone();
    const oldId = offerIdOf(resting.offerAddress);
    const [listed] = await book(striker);
    assert.ok(listed, 'the offer rests with Striker');
    const oldQuote = listed.quotes[0]!;
    const ws = await watch(striker, [oldId]);

    // Not the maker, and not an offer Striker holds: refused.
    const stranger = await deleteOffer(striker, oldId, freshSecret());
    assert.equal(stranger.status, 401, JSON.stringify(stranger.body));
    assert.equal(stranger.body.error.code, 'unauthorized');
    const stale = await deleteOffer(striker, oldId, secret, Date.now() - 120_000);
    assert.equal(stale.status, 401, 'a cancel off Striker clock (e.g. replayed) is refused');
    const unknown = await deleteOffer(striker, offerIdOf(offerAt(resting, 99n).address('tark', operatorKey())), secret);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error.code, 'unknown_offer');
    assert.equal((await book(striker)).length, 1, 'refused cancels change nothing');

    // Cancel now: the coin moves to the next epoch, whole.
    const c = await api.cancel(usd.assetId);
    t.diagnostic(`cancelled: ${JSON.stringify(c)}`);
    assert.equal(c.previous.offerId, oldId);
    assert.equal(c.previous.coin, `${listed.coin.txid}:${listed.coin.vout}`, 'the bump spent the resting coin');
    assert.equal(c.offer.epoch, '1');
    assert.equal(c.offer.state, 'paused');
    assert.equal(c.striker, 'removed', 'Striker took the cancel');
    const next = offerAt(resting, 1n);
    assert.equal(c.offer.address, next.address('tark', operatorKey()), 'the same covenant, at epoch 1 (TS and Rust)');
    const moved = await waitFor(
      async () => (await coinsAt(env, c.offer.address)).find(x => x.txid === c.txid),
      'the bumped coin',
    );
    assert.equal(BigInt(moved.value), BigInt(listed.coin.sats), 'every sat moved');
    assert.equal(assetOf(moved, usd.assetId), BigInt(listed.coin.units), 'every unit moved');

    // Off the book, with a removal event.
    assert.equal((await book(striker)).length, 0, 'the book is empty');
    const removal = await ws.removal(oldId);
    assert.equal(removal.reason, 'cancelled');
    assert.equal(outpoint(removal.coin), c.previous.coin);

    // The old quote fills nothing: on the new coin its signature is for another epoch, and arkd's
    // covenant check refuses it; the old coin is spent.
    const taker = await harnessWallet(env, freshSecret());
    faucet(taker.address, 100_000);
    const [paying] = await waitFor(async () => {
      const coins = await walletInputs(env, taker);
      return coins.length ? coins : undefined;
    }, 'taker funding');
    const sold = 10n * UNIT;
    const paid = (sold * PRICE.num + PRICE.den - 1n) / PRICE.den;
    const oldFill = await buildTx(
      env,
      [
        {
          coin: moved,
          tapTree: next.tree.encode(),
          tapLeafScript: next.leaf(next.leaves.fill[BUY_BTC]),
          script: next.fill[BUY_BTC],
          witness: next.fillWitness(BUY_BTC, unhex(oldQuote.message), unhex(oldQuote.signature)),
        },
        paying!,
      ],
      [
        {
          script: next.tree.pkScript,
          amount: BigInt(moved.value) + paid,
          assets: [{ assetId: usd.assetId, amount: assetOf(moved, usd.assetId) - sold }],
        },
        {
          script: pkScriptOf(taker.address),
          amount: BigInt(paying!.coin.value) - paid,
          assets: [{ assetId: usd.assetId, amount: sold }],
        },
      ],
    );
    await refusedByCovenant(
      async () => submit(env, oldFill),
      0,
      /OP_CHECKSIGFROMSTACK.*signature verification failed/,
    );

    // A paused maker does not re-rest the offer by itself.
    await sleep(3_000);
    assert.equal((await book(striker)).length, 0, 'still off the book');

    // Replace now: the new epoch rests with a new quote and fills at the new price. A cancel signed
    // before it (captured and replayed) cannot take the replaced offer off the book.
    const early = Date.now();
    await sleep(5);
    const r = await api.replace(usd.assetId, { rate: CHEAP });
    // A paused offer is bumped again (epoch 1 to 2): a maker stopped mid-cancel may have quotes
    // out for the epoch it rests at.
    assert.equal(r.cancelled.previous.offerId, offerIdOf(c.offer.address));
    assert.equal(r.offer.state, 'resting');
    assert.equal(r.offer.epoch, '2');
    const [replaced] = await book(striker);
    assert.equal(replaced?.epoch, '2');
    assert.equal(replaced?.quotes[0]?.rate.num, String(CHEAP.num));
    const replay = await deleteOffer(striker, offerIdOf(r.offer.address), secret, early);
    assert.equal(replay.status, 401, 'a cancel older than the offer is refused');
    assert.equal(replay.body.error.code, 'unauthorized');
    assert.equal((await book(striker)).length, 1, 'still resting');
    const filled = await fillAt(striker, r.offer.address, CHEAP);
    assert.ok(filled.received * PRICE.num > (SELL - FEE) * PRICE.den, 'at the new, better price');
  },
);

test('cancel now racing a round: either wins, nothing is lost', { timeout: 600_000 }, async t => {
  const { striker, api, resting } = await standalone();
  const [listed] = await book(striker);
  assert.ok(listed);
  const b = await takerB(env, SELL + 20_000n);
  const placed = b.trade(striker, {
    market: { base: BTC, quote: usd.assetId },
    sell: BTC,
    amount: { exact: 'in', value: SELL },
    limit: LIMIT,
    ttlMs: 15_000,
  }).then(r => ({ ok: true as const, r }), (e: Error) => ({ ok: false as const, e }));
  // The round collects for 2 s, then asks the taker to sign and submits: cancel into that.
  await sleep(2_100);
  const c = await api.cancel(usd.assetId);
  const trade = await placed;
  t.diagnostic(
    `round ${trade.ok ? `won (${trade.r.arkTxid})` : `lost (${trade.e.message})`}; bump ${JSON.stringify(c)}`,
  );

  const moved = await waitFor(
    async () => (await coinsAt(env, c.offer.address)).find(x => x.txid === c.txid),
    'the bumped coin',
  );
  if (trade.ok) {
    // The round won: the bump spent its change coin, which holds the rest.
    assert.equal(c.previous.coin.split(':')[0], trade.r.arkTxid, 'the bump moved the change of the round');
    assert.equal(assetOf(moved, usd.assetId), OFFER.units - trade.r.received);
    assert.ok(BigInt(moved.value) > OFFER.sats, 'with the sats the taker paid');
  } else {
    // The bump won: the round never settled; the taker keeps its sats and the offer all of it.
    assert.equal(c.previous.coin, `${listed.coin.txid}:${listed.coin.vout}`);
    assert.equal(assetOf(moved, usd.assetId), OFFER.units);
    assert.equal(BigInt(moved.value), OFFER.sats);
    assert.equal((await holdings(env, b.address, usd.assetId)).asset, 0n);
    assert.equal((await holdings(env, b.address, usd.assetId)).sats, SELL + 20_000n, 'the taker lost nothing');
  }
  await waitFor(async () => (await book(striker)).length === 0 || undefined, 'the offer leaves the book');
  assert.equal(offerIdOf(c.offer.address) !== offerIdOf(resting.offerAddress), true);
});

test('cancel during a renewal waits for the batch and bumps the renewed coin right after', {
  timeout: 600_000,
}, async t => {
  const { striker, api, maker, resting } = await standalone({ windowSecs: WINDOW });
  const id = offerIdOf(resting.offerAddress);
  const ws = await watch(striker, [id]);
  // Striker renews the offer at once (the window covers every regtest coin): it leaves the book,
  // and registers the renewal intent with arkd right after. Cancel into that: a batch runs every
  // few seconds on regtest, so waiting any longer would find it renewed already.
  const leaving = Date.now() + 60_000;
  while ((await book(striker)).length > 0) {
    assert.ok(Date.now() < leaving, 'the offer leaves the book for its renewal');
    await sleep(50);
  }
  const asked = Date.now();
  const c = await api.cancel(usd.assetId);
  t.diagnostic(`cancel took ${Date.now() - asked} ms: ${JSON.stringify(c)}`);
  for (const e of maker.seen.filter(e => e.event === 'log' && /cancel/.test(e.line))) t.diagnostic(e.line);

  const [renewal] = ws.renewals();
  assert.ok(renewal, 'the batch renewed the offer');
  assert.equal(c.previous.coin, outpoint(renewal.newCoin), 'the bump spent the renewed coin');
  assert.equal(c.waited, true, 'the first spend attempt was refused while the batch held the coin');
  const renewedAt = ws.events.indexOf(renewal);
  const removal = await ws.removal(id);
  assert.ok(ws.events.indexOf(removal) > renewedAt);
  const moved = await waitFor(
    async () => (await coinsAt(env, c.offer.address)).find(x => x.txid === c.txid),
    'the bumped coin',
  );
  assert.equal(assetOf(moved, usd.assetId), OFFER.units, 'every unit moved');
  assert.equal((await book(striker)).length, 0, 'not back on the book after the renewal');
});

test('an offer whose coin is spent outside Striker leaves the book by itself', { timeout: 600_000 }, async () => {
  // The maker withdraws through the Owner leaf without telling Striker (as if its DELETE were lost
  // or it crashed): Striker sees the spend on arkd's indexer and drops the offer, with an event.
  const { striker, maker, secret, resting } = await standalone();
  const id = offerIdOf(resting.offerAddress);
  const ws = await watch(striker, [id]);
  await maker.stop();
  const offer = offerAt(resting, BigInt(resting.epoch));
  const [coin] = await coinsAt(env, resting.offerAddress);
  assert.ok(coin, 'the offer coin');
  const wallet = await harnessWallet(env, freshSecret());
  const txid = await submit(
    env,
    await buildTx(
      env,
      [{
        coin,
        tapTree: offer.tree.encode(),
        tapLeafScript: offer.leaf('owner'),
        signer: SingleKey.fromPrivateKey(secret),
      }],
      [{
        script: pkScriptOf(wallet.address),
        amount: BigInt(coin.value),
        assets: [{ assetId: usd.assetId, amount: assetOf(coin, usd.assetId) }],
      }],
    ),
  );
  const removal = await ws.removal(id);
  assert.equal(removal.reason, 'coin_spent');
  assert.equal(outpoint(removal.coin), outpoint(coin));
  assert.equal(removal.txid, txid);
  assert.equal((await book(striker)).length, 0, 'off the book');
});
