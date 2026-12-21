// Offline: canonical JSON and order signatures (docs/api.md §4).
import { SeedIdentity, SingleKey } from '@arkade-os/sdk';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { StrikerClient } from '../src/client.js';
import { cancelDigest, canonicalJson, signCancel, type Signer, signOrder, verifyOrder } from '../src/order.js';
import type { OrderBody } from '../src/types.js';

const bodyFor = (key: Uint8Array): OrderBody => ({
  market: { base: 'btc', quote: 'ab'.repeat(34) },
  sell: 'btc',
  amount: { exact: 'in', value: '50000' },
  limit: { num: '99000', den: '1' },
  minFill: '50000',
  coins: [{ txid: 'cd'.repeat(32), vout: 0, tapTree: '00', leaf: '51' }],
  payout: 'tark1a',
  change: 'tark1b',
  ttlMs: 10_000,
  key: Buffer.from(key).toString('hex'),
  nonce: '00'.repeat(16),
});

test('canonical JSON sorts keys at every level and drops whitespace', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [2, 'x'], c: null } }), '{"a":{"c":null,"d":[2,"x"]},"b":1}');
  assert.throws(() => canonicalJson({ a: 1.5 }), /safe integers/);
});

test('an order verifies under its key and fails after any change', async () => {
  const secret = new Uint8Array(randomBytes(32));
  const signer = SingleKey.fromPrivateKey(secret);
  const body = bodyFor(schnorr.getPublicKey(secret));

  const order = await signOrder(body, signer);
  assert.ok(verifyOrder(order));
  // Key order in the object must not matter.
  const { market, ...rest } = order;
  assert.ok(verifyOrder({ ...rest, market } as typeof order));
  assert.ok(!verifyOrder({ ...order, limit: { num: '98999', den: '1' } }));
  assert.ok(!verifyOrder({ ...order, payout: 'tark1evil' }));
  assert.equal(verifyOrder({ ...order, signature: 'abc' }), false);
  assert.equal(verifyOrder({ ...order, key: 'zz'.repeat(32) }), false);
  assert.equal(verifyOrder({ ...order, ttlMs: 1.5 }), false);
  await assert.rejects(signOrder({ ...body, key: '11'.repeat(32) }, signer), /not the signing key/);
});

test("a cancel is signed over the order id by the order's key", async () => {
  const secret = new Uint8Array(randomBytes(32));
  const sig = Buffer.from(await signCancel('order-1', SingleKey.fromPrivateKey(secret)), 'hex');
  assert.ok(schnorr.verify(sig, cancelDigest('order-1'), schnorr.getPublicKey(secret)));
  assert.ok(!schnorr.verify(sig, cancelDigest('order-2'), schnorr.getPublicKey(secret)));
});

test('an HD wallet identity signs orders Striker verifies', async () => {
  const signer = SeedIdentity.fromSeed(new Uint8Array(randomBytes(64)), { isMainnet: false });
  assert.ok(verifyOrder(await signOrder(bodyFor(await signer.xOnlyPublicKey()), signer)));
});

test('a signer whose schnorr signMessage is not plain BIP340 over the message is refused', async () => {
  const key = SingleKey.fromPrivateKey(new Uint8Array(randomBytes(32)));
  const hashing: Signer = {
    xOnlyPublicKey: () => key.xOnlyPublicKey(),
    signMessage: m => key.signMessage(sha256(m), 'schnorr'),
    sign: tx => key.sign(tx),
  };
  const body = bodyFor(await key.xOnlyPublicKey());
  await assert.rejects(signOrder(body, hashing), /not a BIP340 signature over m/);
  await assert.rejects(signCancel('order-1', hashing), /not a BIP340 signature over m/);
});

test('cancel sends a Striker-Signature that verifies under the order key', async () => {
  const signer = SingleKey.fromPrivateKey(new Uint8Array(randomBytes(32)));
  const real = globalThis.fetch;
  let sent: { url: string; init?: RequestInit } | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent = { url, init };
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    await new StrikerClient('http://striker').cancel('order 1', signer);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(sent?.url, 'http://striker/v1/orders/order%201');
  assert.equal(sent?.init?.method, 'DELETE');
  const header = (sent?.init?.headers as Record<string, string>)['Striker-Signature']!;
  assert.ok(schnorr.verify(Buffer.from(header, 'hex'), cancelDigest('order 1'), await signer.xOnlyPublicKey()));
});
