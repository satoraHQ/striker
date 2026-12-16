# Maker local API v1 (draft)

How a hedger, or an operator, drives a running `striker-maker` (crates/maker). Today it takes an
offer off the market at once ("cancel now"), re-prices it at once ("replace now") and resumes it.
It is the start of the maker API of issue #12 (trades, inventory, exposure, quotes, pause and
resume), which grows around these routes.

Status: draft; breaking changes are fine until it ships.

## Conventions

- **Local only:** the maker listens on `apiAddr` from its config (default `127.0.0.1:7171`; port
  `0` picks a free one) and reports the URL in its `api` event at start. There is no
  authentication: never expose it beyond localhost.
- Base URL `http://<apiAddr>/v1`. JSON bodies. Amounts are decimal strings, rates
  `{ "num", "den" }`, as in Striker's API (docs/api.md §1).
- Errors: HTTP 4xx/5xx with `{ "error": { "code": "…", "message": "…" } }`.
- One maker serves one key and one offer per asset: offers are named by their asset id (hex).
- Requests run one at a time, between the maker's own checks of its quotes: a cancel never races
  the maker re-signing or re-submitting the same offer.

## Offers

`GET /v1/offers`

```json
[
  {
    "asset": "<asset id>",
    "offerId": "5120…",
    "epoch": "1",
    "address": "tark1…",
    "state": "resting",
    "coin": "<txid>:<vout>",
    "quote": {
      "rate": { "num": "1", "den": "100000" },
      "minFill": "1",
      "floor": "0",
      "expiry": "1800000000"
    }
  }
]
```

- `offerId` is the offer's script, hex: Striker's id for it (docs/api.md §6.1).
- `state`: `resting` (the maker keeps it on Striker's book and its quote fresh) or `paused`
  (cancelled: neither quoted nor re-submitted, also after a restart, until replaced or resumed;
  no `quote`).
- `coin`: the coin the maker last saw the offer on.

## Cancel now

`POST /v1/offers/<asset>/cancel`

The maker spends the offer's coin through the Owner leaf (`[maker, arkd]`) into the same offer at
the next epoch, with every sat and asset. That voids every quote it ever signed for the old epoch
(DESIGN.md §3): nobody can fill them any more, whoever holds them. It sends the spend to arkd at
once, never waiting for Striker, and tells Striker alongside (`DELETE /v1/offers/<offerId>`,
docs/api.md §3.2), best effort: Striker also notices the spend by itself.

- **A round in flight** races the spend at arkd. If the round wins, the maker spends the round's
  change coin instead (the coin with the offer's liquidity at the address), so the fill stands and
  the rest moves to the next epoch.
- **A renewal in progress:** while Striker's renewal batch holds the coin, arkd refuses the spend
  (`VTXO_ALREADY_REGISTERED`). The batch finishes; the maker retries every 500 ms and spends the
  renewed coin as soon as arkd's indexer shows it. The renewed coin is at the old epoch, so the old
  quotes are fillable again in between: the answer comes once the bump landed, which can take a
  batch.
- The maker gives up after 5 minutes without a successful spend (`502 bump_failed`); the offer
  stays paused.
- The offer is paused before anything is sent, so the maker never rests it again by itself.

Response `200`:

```json
{
  "offer": { "…": "the offer at the next epoch, as GET /v1/offers shows it (paused)" },
  "previous": { "offerId": "5120…", "epoch": "0", "coin": "<txid>:<vout>" },
  "txid": "<ark txid of the epoch bump>",
  "waited": false,
  "striker": "removed"
}
```

- `previous.coin` is the coin the bump spent (the resting coin, a round's change, or a renewed
  coin), or `unknown` when the maker found the bump already landed (arkd took it but finalizing
  failed, or the maker stopped before recording it) and only sees its result at the new epoch.
- `waited`: the first attempt was refused (a batch or round held the coin) and the bump went out
  once it was free.
- `striker`: Striker's answer to the cancel (`removed`, `removing`) or why it did not take it.

Errors: `404 unknown_offer` (no offer for this asset), `502 bump_failed`.

## Replace now

`POST /v1/offers/<asset>/replace`

```json
{ "rate": { "num": "95", "den": "10000000" }, "minFill": "1", "size": "50000000000" }
```

Cancel now, then rest the offer at its new epoch with a quote at `rate` (`minFill` default `1`)
that sells at most `size` asset units of the coin (its `floor` is the coin's units less `size`;
default: all of them). The price set here holds over the config file's until the maker restarts.
A paused offer is bumped again too: a maker stopped between pausing an offer and its bump still
has quotes out for the epoch it rests at.

Response `200 { "cancelled": <as for cancel now>, "offer": <the offer resting at its new epoch> }`.
Errors: `400 invalid_request`, `404 unknown_offer`, `409 no_coin`, `502 bump_failed`,
`502 striker_refused`, `502 striker_unavailable`.

## Resume

`POST /v1/offers/<asset>/resume`

Rests a paused offer at its current epoch with a quote at the configured price; no-op for a
resting offer. Response `200` with the offer.

## Events

The maker also reports on stdout (crates/maker/README.md): `api { url }` at start,
`cancelled { asset, epoch, offerAddress, coin, spent, waited, striker }` after an epoch bump, and
`quote` when a quote was signed and accepted.
