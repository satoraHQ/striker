// Order authentication (docs/api.md §4): BIP340 by the order's key over
// SHA256(tag ‖ canonical JSON). Canonical JSON: object keys sorted, no whitespace, strings and
// integers only, so every implementation hashes the same bytes.
import type { Identity } from '@arkade-os/sdk';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hex, unhex } from './encoding.js';
import type { Order, OrderBody } from './types.js';

/**
 * The taker's key as the SDK uses it: signs orders, cancels and settlements. `SingleKey`,
 * `SeedIdentity` and the other `@arkade-os/sdk` identities fit, so the secret can stay inside the
 * wallet. `signMessage(m, 'schnorr')` must be plain BIP340 over `m`, which Striker verifies.
 */
export type Signer = Pick<Identity, 'xOnlyPublicKey' | 'signMessage' | 'sign'>;

export const ORDER_TAG = 'striker/order/v1';
export const CANCEL_TAG = 'striker/cancel/v1';

const utf8 = (s: string) => new TextEncoder().encode(s);

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error(`canonical JSON allows safe integers only, got ${v}`);
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
  }
  throw new Error(`canonical JSON cannot encode ${typeof v}`);
}

const tagged = (tag: string, body: Uint8Array) => {
  const t = utf8(tag);
  const out = new Uint8Array(t.length + body.length);
  out.set(t);
  out.set(body, t.length);
  return sha256(out);
};

export const orderDigest = (body: OrderBody) => tagged(ORDER_TAG, utf8(canonicalJson(body)));
export const cancelDigest = (orderId: string) => tagged(CANCEL_TAG, utf8(orderId));

export async function signOrder(
  body: OrderBody,
  signer: Pick<Signer, 'xOnlyPublicKey' | 'signMessage'>,
): Promise<Order> {
  if (hex(await signer.xOnlyPublicKey()) !== body.key) throw new Error('order key is not the signing key');
  return { ...body, signature: await bip340(signer, orderDigest(body), body.key) };
}

export function verifyOrder(order: Order): boolean {
  const { signature, ...body } = order;
  try {
    return verifies(signature, orderDigest(body), order.key);
  } catch {
    return false; // a body canonical JSON cannot encode, such as a fractional number
  }
}

export const signCancel = async (orderId: string, signer: Pick<Signer, 'xOnlyPublicKey' | 'signMessage'>) =>
  bip340(signer, cancelDigest(orderId), hex(await signer.xOnlyPublicKey()));

function verifies(signature: string, digest: Uint8Array, key: string) {
  try {
    return schnorr.verify(unhex(signature), digest, unhex(key));
  } catch {
    return false; // malformed hex in the signature or key
  }
}

/** `Identity` leaves the scheme behind `signMessage` to each wallet, so the result is checked here
 * rather than refused by Striker without saying why. */
async function bip340(signer: Pick<Signer, 'signMessage'>, digest: Uint8Array, key: string) {
  const signature = hex(await signer.signMessage(digest, 'schnorr'));
  if (!verifies(signature, digest, key)) {
    throw new Error("the signer's signMessage(m, 'schnorr') is not a BIP340 signature over m by its key");
  }
  return signature;
}
