// A standalone maker: the `striker-maker` binary (crates/maker, built by `npm run harness`), run
// as its own process against a running Striker's API. Its config file and SQLite store live in a
// directory the caller owns, so a test can stop it and start it again on the same store.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Env, hex } from '../env.js';
import { jsonProcess } from '../process.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BIN = process.env.STRIKER_MAKER_BIN ?? './target/debug/striker-maker';

export interface MakerOffer {
  assetId: string;
  rate: { num: bigint; den: bigint };
  minFill?: bigint;
  sats: bigint;
  units: bigint;
}

export interface MakerFiles {
  /** Directory for the config file and the store (`maker.sqlite`). */
  dir: string;
  secret: Uint8Array;
}

/** Writes (or rewrites: the running maker re-reads it) the maker's config file. */
export function writeMakerConfig(env: Env, files: MakerFiles, strikerUrl: string, offer: MakerOffer) {
  const config = {
    arkUrl: env.arkUrl,
    strikerUrl,
    secretHex: hex(files.secret),
    db: 'maker.sqlite',
    quoteTtlSecs: 3_600,
    pollSecs: 1,
    // The local API on a free port; the maker reports it in its `api` event.
    apiAddr: '127.0.0.1:0',
    offers: [{
      assetId: offer.assetId,
      rate: { num: String(offer.rate.num), den: String(offer.rate.den) },
      minFill: String(offer.minFill ?? 1n),
      sats: String(offer.sats),
      units: String(offer.units),
    }],
  };
  const path = join(files.dir, 'maker.json');
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  return path;
}

/**
 * Starts the maker on its config file. Events: `api`, `wallet`, `resting`, `quote`, `cancelled`
 * (crates/maker/README.md).
 */
export function startMaker(configPath: string, label = 'maker') {
  return jsonProcess(BIN, [configPath], { cwd: ROOT, label });
}
export type MakerProcess = ReturnType<typeof startMaker>;

/** The maker's local API (docs/maker-api.md), at the `url` of its `api` event. */
export function makerApi(url: string) {
  async function call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json: any = await res.json();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${json?.error?.code}: ${json?.error?.message}`);
    return json;
  }
  return {
    offers: () => call('GET', '/v1/offers'),
    cancel: (assetId: string) => call('POST', `/v1/offers/${assetId}/cancel`),
    replace: (assetId: string, r: { rate: { num: bigint; den: bigint }; minFill?: bigint; size?: bigint }) =>
      call('POST', `/v1/offers/${assetId}/replace`, {
        rate: { num: String(r.rate.num), den: String(r.rate.den) },
        ...(r.minFill === undefined ? {} : { minFill: String(r.minFill) }),
        ...(r.size === undefined ? {} : { size: String(r.size) }),
      }),
    resume: (assetId: string) => call('POST', `/v1/offers/${assetId}/resume`),
  };
}
export type MakerApi = ReturnType<typeof makerApi>;
