// Offline: what `connect()` and `trade()` do with messages that fail the SDK's shape checks, over a
// stand-in WebSocket and fetch.
import { ArkAddress } from '@arkade-os/sdk';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { StrikerClient, StrikerError, trade } from '../src/client.js';
import { BTC, type ClientMessage, type ServerMessage } from '../src/types.js';

/** Opens at once, records what the SDK sends and lets the test push frames. */
class FakeSocket {
  static last: FakeSocket | undefined;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (e: { data: string }) => void;
  onSend?: (m: ClientMessage) => void;
  constructor(readonly url: string) {
    FakeSocket.last = this;
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string) {
    this.onSend?.(JSON.parse(data) as ClientMessage);
  }
  close() {}
  push(frame: unknown) {
    this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
  }
}

const real = { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch };
afterEach(() => Object.assign(globalThis, real));

function fakeStriker() {
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  globalThis.fetch = (async () => new Response(JSON.stringify({ orderId: 'o1' }))) as typeof fetch;
}

/** Starts a trade and, once it subscribes to its order, pushes `frames` to it. A trade that never
 * ends fails its test on the timeout instead of hanging the run. */
function tradeReceiving(...frames: unknown[]) {
  fakeStriker();
  const address = new ArkAddress(new Uint8Array(32).fill(2), new Uint8Array(32).fill(3), 'tark').encode();
  const result = trade({
    api: 'http://striker',
    checkpointTapscript: '',
    secret: new Uint8Array(randomBytes(32)),
    coins: [],
    market: { base: BTC, quote: 'ab'.repeat(34) },
    sell: BTC,
    amount: { exact: 'in', value: 1000n },
    limit: { num: '1', den: '1' },
    payout: address,
    change: address,
  });
  const ws = FakeSocket.last!;
  ws.onSend = m => {
    if (m.type === 'subscribe') { for (const f of frames) ws.push(f); }
  };
  return result;
}

const code = (code: string) => (e: unknown) => e instanceof StrikerError && e.code === code;

test('connect: a malformed frame arrives as a wire_error, an unknown type not at all', async () => {
  fakeStriker();
  const got: ServerMessage[] = [];
  await new StrikerClient('http://striker').connect(m => got.push(m));
  const ws = FakeSocket.last!;
  ws.push('not json');
  ws.push({ type: 'settled', orderId: 'o1' });
  ws.push({ type: 'withdrawal', cursor: 1 });
  ws.push({ type: 'settled', orderId: 'o1', arkTxid: 'ab' });
  assert.deepEqual(got.map(m => (m.type === 'error' ? m.error.code : m.type)), ['wire_error', 'wire_error', 'settled']);
});

test('trade: a malformed message fails the trade with wire_error', { timeout: 5000 }, async () => {
  await assert.rejects(tradeReceiving({ type: 'settled', orderId: 'o1' }), code('wire_error'));
});

test('trade: an unknown message type does not end the trade', { timeout: 5000 }, async () => {
  await assert.rejects(
    tradeReceiving({ type: 'withdrawal', cursor: 1 }, { type: 'expired', orderId: 'o1' }),
    code('expired'),
  );
});
