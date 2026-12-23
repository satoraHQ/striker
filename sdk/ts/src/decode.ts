// Shape checks for everything Striker sends. Striker is not trusted (docs/api.md, Principles), so
// a message is checked against its documented shape before the SDK reads it. Fields and message
// types the SDK does not know are dropped, so a newer Striker stays compatible.
import type {
  Book,
  BookOffer,
  BookQuote,
  CoinRef,
  Event,
  Info,
  Rate,
  RenewalEvent,
  ServerMessage,
  SignRequest,
  TradeEvent,
  TradeState,
} from './types.js';

export class WireError extends Error {
  override name = 'WireError';
}

const DECIMAL = /^(0|[1-9][0-9]*)$/;

class Fields {
  private constructor(private readonly o: Record<string, unknown>, private readonly path: string) {}

  static of(v: unknown, path: string): Fields {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new WireError(`${path}: expected an object`);
    return new Fields(v as Record<string, unknown>, path);
  }

  private fail(key: string, want: string): never {
    throw new WireError(`${this.path}.${key}: expected ${want}`);
  }

  has(key: string): boolean {
    return this.o[key] !== undefined;
  }
  str(key: string): string {
    const v = this.o[key];
    return typeof v === 'string' ? v : this.fail(key, 'a string');
  }
  /** A decimal string of a non-negative integer, as every amount on the wire is. */
  amount(key: string): string {
    const v = this.o[key];
    return typeof v === 'string' && DECIMAL.test(v) ? v : this.fail(key, 'a decimal amount');
  }
  positive(key: string): string {
    const v = this.amount(key);
    return v === '0' ? this.fail(key, 'a positive amount') : v;
  }
  int(key: string): number {
    const v = this.o[key];
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : this.fail(key, 'a non-negative integer');
  }
  oneOf<T extends string>(key: string, values: readonly T[]): T {
    const v = this.o[key];
    return values.includes(v as T) ? (v as T) : this.fail(key, values.join(' | '));
  }
  obj(key: string): Fields {
    return Fields.of(this.o[key], `${this.path}.${key}`);
  }
  list<T>(key: string, item: (f: Fields) => T): T[] {
    const v = this.o[key];
    if (!Array.isArray(v)) this.fail(key, 'an array');
    return v.map((x, i) => item(Fields.of(x, `${this.path}.${key}[${i}]`)));
  }
  strings(key: string): string[] {
    const v = this.o[key];
    if (!Array.isArray(v) || !v.every(x => typeof x === 'string')) this.fail(key, 'an array of strings');
    return v;
  }
  /** A map from input index (decimal) to a string. */
  byIndex(key: string): Record<string, string> {
    const v = this.o[key];
    const ok = typeof v === 'object' && v !== null && !Array.isArray(v)
      && Object.entries(v).every(([k, x]) => DECIMAL.test(k) && typeof x === 'string');
    return ok ? { ...(v as Record<string, string>) } : this.fail(key, 'a map from input index to string');
  }
}

const rate = (f: Fields): Rate => ({ num: f.positive('num'), den: f.positive('den') });
const coinRef = (f: Fields): CoinRef => ({ txid: f.str('txid'), vout: f.int('vout') });

const quote = (f: Fields): BookQuote => ({
  side: f.oneOf('side', ['sellBtc', 'buyBtc']),
  rate: rate(f.obj('rate')),
  floor: f.amount('floor'),
  minFill: f.amount('minFill'),
  expiry: f.amount('expiry'),
  message: f.str('message'),
  signature: f.str('signature'),
});

const offer = (f: Fields): BookOffer => {
  const renew = f.obj('renew'), coin = f.obj('coin');
  return {
    maker: f.str('maker'),
    epoch: f.amount('epoch'),
    asset: f.str('asset'),
    renew: { striker: renew.str('striker'), window: renew.amount('window'), maxFee: renew.amount('maxFee') },
    coin: { txid: coin.str('txid'), vout: coin.int('vout'), sats: coin.amount('sats'), units: coin.amount('units') },
    quotes: f.list('quotes', quote),
  };
};

const TRADE_STATES: readonly TradeState[] = ['matched', 'submitted', 'settled', 'failed'];

function trade(f: Fields): TradeEvent {
  const q = f.obj('quote'), remaining = f.obj('remaining');
  const event: TradeEvent = {
    type: 'trade',
    cursor: f.int('cursor'),
    time: f.int('time'),
    tradeId: f.str('tradeId'),
    offerId: f.str('offerId'),
    side: f.oneOf('side', ['buyBtc', 'sellBtc']),
    assetId: f.str('assetId'),
    state: f.oneOf('state', TRADE_STATES),
    sats: f.amount('sats'),
    units: f.amount('units'),
    quote: { quoteId: q.str('quoteId'), rate: rate(q.obj('rate')), expiry: q.amount('expiry') },
    remaining: { sats: remaining.amount('sats'), units: remaining.amount('units') },
  };
  if (f.has('txid')) event.txid = f.str('txid');
  if (f.has('oldCoin')) event.oldCoin = coinRef(f.obj('oldCoin'));
  if (f.has('newCoin')) event.newCoin = coinRef(f.obj('newCoin'));
  if (f.has('reason')) event.reason = f.str('reason');
  if (f.has('message')) event.message = f.str('message');
  return event;
}

const renewal = (f: Fields): RenewalEvent => ({
  type: 'renewal',
  cursor: f.int('cursor'),
  time: f.int('time'),
  offerId: f.str('offerId'),
  oldCoin: coinRef(f.obj('oldCoin')),
  newCoin: coinRef(f.obj('newCoin')),
  fee: f.amount('fee'),
  txid: f.str('txid'),
});

function sign(f: Fields): SignRequest {
  const fill = f.obj('fill');
  return {
    type: 'sign',
    roundId: f.str('roundId'),
    orderId: f.str('orderId'),
    arkTx: f.str('arkTx'),
    checkpoints: f.byIndex('checkpoints'),
    fill: {
      sold: fill.amount('sold'),
      received: fill.amount('received'),
      fee: fill.amount('fee'),
      makers: fill.strings('makers'),
    },
    deadline: f.int('deadline'),
  };
}

export function decodeInfo(v: unknown): Info {
  const f = Fields.of(v, 'info');
  const operator = f.obj('operator'), striker = f.obj('striker'), fee = f.obj('fee'), round = f.obj('round');
  return {
    version: f.str('version'),
    network: f.str('network'),
    operator: { pubkey: operator.str('pubkey'), url: operator.str('url') },
    striker: {
      pubkey: striker.str('pubkey'),
      cosigner: striker.str('cosigner'),
      renewWindow: striker.amount('renewWindow'),
    },
    fee: { bps: fee.int('bps'), sats: fee.amount('sats'), address: fee.str('address') },
    round: { windowMs: round.int('windowMs'), signTimeoutMs: round.int('signTimeoutMs') },
    markets: f.list('markets', m => ({ base: m.str('base'), quote: m.str('quote'), minOrder: m.amount('minOrder') })),
  };
}

export const decodeBook = (v: unknown): Book => ({ offers: Fields.of(v, 'book').list('offers', offer) });

/** `undefined` for an event type this SDK does not know, such as `withdrawal` (docs/api.md 6.1). */
export function decodeEvent(v: unknown): Event | undefined {
  const f = Fields.of(v, 'event');
  const type = f.str('type');
  if (type === 'trade') return trade(f);
  if (type === 'renewal') return renewal(f);
  return undefined;
}

/** `undefined` for a message type this SDK does not know. */
export function decodeServerMessage(v: unknown): ServerMessage | undefined {
  const f = Fields.of(v, 'message');
  const type = f.str('type');
  switch (type) {
    case 'sign':
      return sign(f);
    case 'book':
      return { type, offers: f.list('offers', offer) };
    case 'settled':
      return { type, orderId: f.str('orderId'), arkTxid: f.str('arkTxid') };
    case 'rebuilt':
      return { type, roundId: f.str('roundId') };
    case 'expired':
      return { type, orderId: f.str('orderId') };
    case 'error': {
      const error = f.obj('error');
      return {
        type,
        ...(f.has('orderId') ? { orderId: f.str('orderId') } : {}),
        error: { code: error.str('code'), message: error.str('message') },
      };
    }
    case 'trade':
      return trade(f);
    case 'renewal':
      return renewal(f);
    default:
      return undefined;
  }
}
