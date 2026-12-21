import { MultisigTapscript, VtxoScript } from '@arkade-os/sdk';
import { schnorr } from '@noble/curves/secp256k1.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import type { Signer } from '../src/order.js';
import { trade } from '../src/trade.js';
import { BTC } from '../src/types.js';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

test('a signer that declines the order fails the trade before it connects', async () => {
  const pub = schnorr.getPublicKey(schnorr.utils.randomSecretKey());
  const operator = schnorr.getPublicKey(schnorr.utils.randomSecretKey());
  const leaf = MultisigTapscript.encode({ pubkeys: [pub, operator] }).script;
  const tree = new VtxoScript([leaf]);
  const address = tree.address('tark', operator).encode();
  const signer: Signer = {
    xOnlyPublicKey: async () => pub,
    signMessage: async () => {
      throw new Error('declined');
    },
    sign: async () => {
      throw new Error('declined');
    },
  };
  // Nothing listens on port 9: connecting first would fail with ws_error instead.
  await assert.rejects(
    trade({
      api: 'http://127.0.0.1:9',
      checkpointTapscript: '',
      signer,
      coins: [{
        coin: { txid: hex(randomBytes(32)), vout: 0, value: 60_000 },
        tapTree: tree.encode(),
        leaf: tree.findLeaf(hex(leaf)),
      }],
      market: { base: BTC, quote: hex(randomBytes(32)) + '0000' },
      sell: BTC,
      amount: { exact: 'in', value: 50_000n },
      limit: { num: '1', den: '1' },
      payout: address,
      change: address,
    }),
    /declined/,
  );
});
