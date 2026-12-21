// `trade()`: one order from placement to settlement, checking the settlement before signing it.
import { ArkAddress, Transaction } from '@arkade-os/sdk';
import { randomBytes } from '@noble/hashes/utils.js';
import { checkFill, FillRefused, signFill, type TakerCoin } from './check.js';
import { StrikerClient, StrikerError } from './client.js';
import { base64, hex, unbase64 } from './encoding.js';
import { type Signer, signOrder } from './order.js';
import type { OrderBody, Rate, ServerMessage, SignRequest } from './types.js';

export interface TradeParams {
  api: string;
  /** The operator's checkpoint tapscript (hex), read from arkd's `/v1/info`, not from Striker. */
  checkpointTapscript: string;
  /** Signs the order and the settlement; its x-only key must be in every coin's `leaf`. */
  signer: Signer;
  coins: TakerCoin[];
  market: { base: string; quote: string };
  sell: string;
  amount: { exact: 'in' | 'out'; value: bigint };
  limit: Rate;
  minFill?: bigint;
  payout: string;
  change: string;
  ttlMs?: number;
  /** Called for every settlement refused by the check (the order is then cancelled). */
  onRefused?: (reason: string, request: SignRequest) => void;
}

export interface TradeResult {
  orderId: string;
  arkTxid: string;
  sold: bigint;
  received: bigint;
}

/** Places one order and follows it to settlement; rejects on refusal, expiry or error. */
export async function trade(p: TradeParams): Promise<TradeResult> {
  const client = new StrikerClient(p.api);
  const body: OrderBody = {
    market: p.market,
    sell: p.sell,
    amount: { exact: p.amount.exact, value: p.amount.value.toString() },
    limit: p.limit,
    minFill: (p.minFill ?? p.amount.value).toString(),
    coins: p.coins.map(c => ({
      txid: c.coin.txid,
      vout: c.coin.vout,
      tapTree: hex(c.tapTree),
      leaf: hex(c.leaf[1].subarray(0, -1)),
    })),
    payout: p.payout,
    change: p.change,
    ttlMs: p.ttlMs ?? 10_000,
    key: hex(await p.signer.xOnlyPublicKey()),
    nonce: hex(randomBytes(16)),
  };
  const own = [ArkAddress.decode(p.payout).pkScript, ArkAddress.decode(p.change).pkScript];
  // Before connecting: a wallet may prompt, and the socket would sit idle while it waits.
  const order = await signOrder(body, p.signer);

  let orderId = '';
  let checked: { sold: bigint; received: bigint } | undefined;
  let settle!: (r: TradeResult) => void, fail!: (e: Error) => void;
  const done = new Promise<TradeResult>((res, rej) => {
    settle = res;
    fail = rej;
  });
  const pending: ServerMessage[] = [];

  const ws = await client.connect(m => (orderId ? handle(m) : pending.push(m)));
  async function handle(m: ServerMessage) {
    if ('orderId' in m && m.orderId !== orderId) return;
    try {
      if (m.type === 'sign') {
        const arkTx = Transaction.fromPSBT(unbase64(m.arkTx));
        let c;
        try {
          c = checkFill(arkTx, body, p.coins, p.checkpointTapscript, own);
        } catch (e) {
          if (!(e instanceof FillRefused)) throw e;
          p.onRefused?.(e.message, m);
          ws.send({ type: 'refuse', roundId: m.roundId, orderId, reason: e.message });
          return fail(e);
        }
        checked = c;
        const signed = await signFill(arkTx, c, p.signer);
        ws.send({
          type: 'signature',
          roundId: m.roundId,
          orderId,
          arkTx: base64(signed.arkTx.toPSBT()),
          checkpoints: Object.fromEntries(Object.entries(signed.checkpoints).map(([i, t]) => [i, base64(t.toPSBT())])),
        });
      } else if (m.type === 'settled') {
        if (!checked) return fail(new StrikerError('protocol', 'settled before any signed round'));
        settle({ orderId, arkTxid: m.arkTxid, ...checked });
      } else if (m.type === 'expired') {
        fail(new StrikerError('expired', `order ${orderId} expired unfilled`));
      } else if (m.type === 'error') {
        fail(new StrikerError(m.error.code, m.error.message));
      }
    } catch (e) {
      fail(e instanceof Error ? e : new Error(String(e)));
    }
  }

  try {
    orderId = await client.placeOrder(order);
    ws.send({ type: 'subscribe', topics: [`order:${orderId}`] });
    for (const m of pending.splice(0)) void handle(m);
    return await done;
  } finally {
    ws.close();
  }
}
