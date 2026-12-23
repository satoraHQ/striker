// The SDK against the wire fixtures that crates/common/tests/wire_fixtures.rs writes from the Rust
// types: every message Striker sends passes the SDK's shape checks unchanged, and every message
// the SDK sends is the one Striker parses.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decodeBook, decodeEvent, decodeInfo, decodeServerMessage, WireError } from '../src/decode.js';
import type { ClientMessage } from '../src/types.js';

const DIR = new URL('./fixtures/wire/', import.meta.url);
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`${name}.json`, DIR), 'utf8'));
const names = (prefix: string) =>
  readdirSync(DIR).filter(f => f.startsWith(prefix)).map(f => f.slice(0, -'.json'.length));

test('info and book decode unchanged', () => {
  assert.deepEqual(decodeInfo(fixture('info')), fixture('info'));
  assert.deepEqual(decodeBook(fixture('book')), fixture('book'));
});

test('every server message and event decodes unchanged', () => {
  const server = names('server-'), events = names('event-');
  assert.ok(server.length > 0 && events.length > 0, 'fixtures missing');
  for (const name of server) assert.deepEqual(decodeServerMessage(fixture(name)), fixture(name), name);
  for (const name of events) {
    assert.deepEqual(decodeEvent(fixture(name)), fixture(name), name);
    assert.deepEqual(decodeServerMessage(fixture(name)), fixture(name), name);
  }
});

test('the client messages the SDK types describe are the ones Striker parses', () => {
  const PSBT = 'cHNidP8BAAoCAAAAAAAAAAAAAAA=';
  const sent: Record<string, ClientMessage> = {
    'client-subscribe': { type: 'subscribe', topics: ['order:o1', 'trades'], since: 6 },
    'client-subscribe-no-since': { type: 'subscribe', topics: ['order:o1'] },
    'client-signature': {
      type: 'signature',
      roundId: 'r1',
      orderId: 'o1',
      arkTx: PSBT,
      checkpoints: { 0: PSBT, 2: PSBT },
    },
    'client-refuse': { type: 'refuse', roundId: 'r1', orderId: 'o1', reason: 'below the limit' },
  };
  assert.deepEqual(Object.keys(sent).sort(), names('client-').sort());
  for (const [name, message] of Object.entries(sent)) {
    assert.deepEqual(JSON.parse(JSON.stringify(message)), fixture(name), name);
  }
});

test('fields the SDK does not know are dropped', () => {
  const settled = { ...(fixture('server-settled') as object), extra: 1 };
  assert.deepEqual(decodeServerMessage(settled), fixture('server-settled'));
});

test('message and event types the SDK does not know are skipped', () => {
  const withdrawal = { type: 'withdrawal', cursor: 9, time: 1, offerId: 'x' };
  assert.equal(decodeServerMessage(withdrawal), undefined);
  assert.equal(decodeEvent(withdrawal), undefined);
});

test('malformed messages are refused with the path of the bad field', () => {
  const sign = fixture('server-sign') as Record<string, unknown> & { fill: Record<string, unknown> };
  const bad: [unknown, RegExp][] = [
    [null, /message: expected an object/],
    [{ type: 7 }, /message\.type: expected a string/],
    [{ ...sign, fill: { ...sign.fill, sold: 50000 } }, /message\.fill\.sold: expected a decimal amount/],
    [{ ...sign, fill: { ...sign.fill, sold: '-1' } }, /message\.fill\.sold/],
    [{ ...sign, fill: { ...sign.fill, sold: '007' } }, /message\.fill\.sold/],
    [{ ...sign, checkpoints: { first: 'x' } }, /message\.checkpoints/],
    [{ ...sign, deadline: '1' }, /message\.deadline/],
    [{ type: 'settled', orderId: 'o1' }, /message\.arkTxid: expected a string/],
  ];
  for (const [message, error] of bad) {
    assert.throws(() => decodeServerMessage(message), (e: unknown) => e instanceof WireError && error.test(e.message));
  }
  const book = fixture('book') as { offers: { quotes: { side: string }[] }[] };
  book.offers[0]!.quotes[0]!.side = 'sideways';
  assert.throws(() => decodeBook(book), /book\.offers\[0\]\.quotes\[0\]\.side/);
  const zeroRate = fixture('book') as { offers: { quotes: { rate: { den: string } }[] }[] };
  zeroRate.offers[0]!.quotes[0]!.rate.den = '0';
  assert.throws(() => decodeBook(zeroRate), /rate\.den: expected a positive amount/);
});
