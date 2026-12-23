//! The JSON fixtures the TypeScript SDK tests its message parsing against
//! (sdk/ts/test/fixtures/wire), written from the Rust wire types so the two cannot drift apart.
//! After changing a wire type, regenerate them with
//! `STRIKER_UPDATE_FIXTURES=1 cargo test -p striker-common --test wire_fixtures`.

use serde_json::json;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use striker_common::wire::*;

const TXID: &str = "4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b";
const TXID2: &str = "0e3e2357e806b6cdb1f70b54c3a3a17b6714ee1f0e68bebb44a74b1efd512098";
const KEY: &str = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const KEY2: &str = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const ASSET: &str = "4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b0000";
const OFFER: &str = "5120c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const PSBT: &str = "cHNidP8BAAoCAAAAAAAAAAAAAAA=";
const SIG: &str = "e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0";

fn coin(txid: &str, vout: u32) -> CoinRef {
    CoinRef {
        txid: txid.into(),
        vout,
    }
}

fn offer() -> BookOffer {
    BookOffer {
        maker: KEY2.into(),
        epoch: "1".into(),
        asset: ASSET.into(),
        renew: BookRenew {
            striker: KEY.into(),
            window: "86400".into(),
            max_fee: "500".into(),
        },
        coin: BookCoin {
            txid: TXID.into(),
            vout: 0,
            sats: "100000".into(),
            units: "4950000000".into(),
        },
        quotes: vec![BookQuote {
            side: "buyBtc".into(),
            rate: Rate {
                num: "99000".into(),
                den: "1".into(),
            },
            floor: "1000000".into(),
            min_fill: "1000".into(),
            expiry: "1765251234".into(),
            message: "00".repeat(40),
            signature: SIG.into(),
        }],
    }
}

fn trade(state: TradeState) -> TradeEvent {
    TradeEvent {
        cursor: 7,
        time: 1765251234567,
        trade_id: "r1:0".into(),
        offer_id: OFFER.into(),
        side: "buyBtc".into(),
        asset_id: ASSET.into(),
        state,
        sats: "49950".into(),
        units: "4945050000".into(),
        quote: TradeQuote {
            quote_id: TXID2.into(),
            rate: Rate {
                num: "99000".into(),
                den: "1".into(),
            },
            expiry: "1765251234".into(),
        },
        remaining: Holdings {
            sats: "149950".into(),
            units: "4950000".into(),
        },
        txid: None,
        old_coin: None,
        new_coin: None,
        reason: None,
        message: None,
    }
}

fn to_json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("serializes")
}

/// Server → client, written from the Rust types.
fn server_fixtures() -> Vec<(&'static str, Value)> {
    let submitted = TradeEvent {
        txid: Some(TXID2.into()),
        old_coin: Some(coin(TXID, 0)),
        new_coin: Some(coin(TXID2, 1)),
        ..trade(TradeState::Submitted)
    };
    let settled = TradeEvent {
        state: TradeState::Settled,
        ..submitted.clone()
    };
    let failed = TradeEvent {
        reason: Some("coin_spent".into()),
        message: Some("the taker's coin was spent elsewhere".into()),
        ..trade(TradeState::Failed)
    };
    let messages = [
        ServerMessage::Sign {
            round_id: "r1".into(),
            order_id: "o1".into(),
            ark_tx: PSBT.into(),
            checkpoints: BTreeMap::from([("0".into(), PSBT.into()), ("2".into(), PSBT.into())]),
            fill: Fill {
                sold: "50000".into(),
                received: "4945050000".into(),
                fee: "50".into(),
                makers: vec![KEY2.into()],
            },
            deadline: 1765251239567,
        },
        ServerMessage::Book {
            offers: vec![offer()],
        },
        ServerMessage::Settled {
            order_id: "o1".into(),
            ark_txid: TXID2.into(),
        },
        ServerMessage::Rebuilt {
            round_id: "r1".into(),
        },
        ServerMessage::Expired {
            order_id: "o1".into(),
        },
        ServerMessage::Error {
            order_id: Some("o1".into()),
            error: ApiError {
                code: "dropped".into(),
                message: "did not sign by the deadline".into(),
            },
        },
        ServerMessage::Error {
            order_id: None,
            error: ApiError {
                code: "invalid_message".into(),
                message: "unknown topic".into(),
            },
        },
    ];
    let events = [
        Event::Trade(Box::new(trade(TradeState::Matched))),
        Event::Trade(Box::new(submitted)),
        Event::Trade(Box::new(settled)),
        Event::Trade(Box::new(failed)),
        Event::Renewal(RenewalEvent {
            cursor: 8,
            time: 1765251300000,
            offer_id: OFFER.into(),
            old_coin: coin(TXID2, 1),
            new_coin: coin(TXID, 0),
            fee: "120".into(),
            txid: TXID.into(),
        }),
    ];
    let mut fixtures = vec![
        (
            "info",
            to_json(&Info {
                version: "1".into(),
                network: "regtest".into(),
                operator: InfoOperator {
                    pubkey: KEY.into(),
                    url: "http://localhost:7070".into(),
                },
                striker: InfoStriker {
                    pubkey: KEY2.into(),
                    cosigner: KEY.into(),
                    renew_window: "86400".into(),
                },
                fee: InfoFee {
                    bps: 10,
                    sats: "0".into(),
                    address: "tark1qq".into(),
                },
                round: InfoRound {
                    window_ms: 200,
                    sign_timeout_ms: 5000,
                },
                markets: vec![InfoMarket {
                    base: BTC.into(),
                    quote: ASSET.into(),
                    min_order: "1000".into(),
                }],
            }),
        ),
        (
            "book",
            to_json(&Book {
                offers: vec![offer()],
            }),
        ),
    ];
    fixtures.extend(messages.iter().map(|m| (server_name(m), to_json(m))));
    fixtures.extend(events.iter().map(|e| (event_name(e), to_json(e))));
    fixtures
}

// The fixture names below match without wildcard arms, so a new wire variant does not compile
// until it is named here; give it a sample above at the same time.

fn server_name(m: &ServerMessage) -> &'static str {
    match m {
        ServerMessage::Sign { .. } => "server-sign",
        ServerMessage::Book { .. } => "server-book",
        ServerMessage::Settled { .. } => "server-settled",
        ServerMessage::Rebuilt { .. } => "server-rebuilt",
        ServerMessage::Expired { .. } => "server-expired",
        ServerMessage::Error {
            order_id: Some(_), ..
        } => "server-error",
        ServerMessage::Error { order_id: None, .. } => "server-error-no-order",
    }
}

fn event_name(e: &Event) -> &'static str {
    match e {
        Event::Trade(t) => match t.state {
            TradeState::Matched => "event-trade-matched",
            TradeState::Submitted => "event-trade-submitted",
            TradeState::Settled => "event-trade-settled",
            TradeState::Failed => "event-trade-failed",
        },
        Event::Renewal(_) => "event-renewal",
    }
}

fn client_name(m: &ClientMessage) -> &'static str {
    match m {
        ClientMessage::Subscribe { since: Some(_), .. } => "client-subscribe",
        ClientMessage::Subscribe { since: None, .. } => "client-subscribe-no-since",
        ClientMessage::Signature { .. } => "client-signature",
        ClientMessage::Refuse { .. } => "client-refuse",
    }
}

/// Client → server. `ClientMessage` only deserializes, so these are written out here and
/// [`client_fixtures_parse`] checks that Striker reads each one as intended.
fn client_fixtures() -> Vec<(&'static str, Value)> {
    vec![
        (
            "client-subscribe",
            json!({ "type": "subscribe", "topics": ["order:o1", "trades"], "since": 6 }),
        ),
        (
            "client-subscribe-no-since",
            json!({ "type": "subscribe", "topics": ["order:o1"] }),
        ),
        (
            "client-signature",
            json!({
                "type": "signature", "roundId": "r1", "orderId": "o1", "arkTx": PSBT,
                "checkpoints": { "0": PSBT, "2": PSBT }
            }),
        ),
        (
            "client-refuse",
            json!({ "type": "refuse", "roundId": "r1", "orderId": "o1", "reason": "below the limit" }),
        ),
    ]
}

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../sdk/ts/test/fixtures/wire")
}

fn all() -> Vec<(&'static str, Value)> {
    let mut v = server_fixtures();
    v.extend(client_fixtures());
    v
}

#[test]
fn fixtures_match_the_wire_types() {
    let dir = dir();
    if std::env::var_os("STRIKER_UPDATE_FIXTURES").is_some() {
        fs::create_dir_all(&dir).unwrap();
        for entry in fs::read_dir(&dir).unwrap() {
            fs::remove_file(entry.unwrap().path()).unwrap();
        }
        for (name, value) in all() {
            let text = serde_json::to_string_pretty(&value).unwrap() + "\n";
            fs::write(dir.join(format!("{name}.json")), text).unwrap();
        }
    }
    let mut expected: Vec<String> = all().iter().map(|(n, _)| format!("{n}.json")).collect();
    let mut found: Vec<String> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    expected.sort();
    found.sort();
    assert_eq!(
        found, expected,
        "stale fixture set: run STRIKER_UPDATE_FIXTURES=1 cargo test -p striker-common --test wire_fixtures"
    );
    for (name, value) in all() {
        let text = fs::read_to_string(dir.join(format!("{name}.json"))).unwrap();
        let on_disk: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            on_disk, value,
            "{name}.json is stale: run STRIKER_UPDATE_FIXTURES=1 cargo test -p striker-common --test wire_fixtures"
        );
    }
}

#[test]
fn client_fixtures_parse() {
    let parse = |name: &str| {
        let (_, value) = client_fixtures()
            .into_iter()
            .find(|(n, _)| *n == name)
            .unwrap();
        serde_json::from_value::<ClientMessage>(value).unwrap()
    };
    for (name, _) in client_fixtures() {
        assert_eq!(client_name(&parse(name)), name);
    }
    let ClientMessage::Subscribe { topics, since } = parse("client-subscribe") else {
        panic!("client-subscribe is not a subscribe");
    };
    assert_eq!(topics, ["order:o1", "trades"]);
    assert_eq!(since, Some(6));
    let ClientMessage::Subscribe { topics, since } = parse("client-subscribe-no-since") else {
        panic!("client-subscribe-no-since is not a subscribe");
    };
    assert_eq!(
        (topics.as_slice(), since),
        (["order:o1".to_string()].as_slice(), None)
    );

    let ClientMessage::Signature {
        round_id,
        order_id,
        ark_tx,
        checkpoints,
    } = parse("client-signature")
    else {
        panic!("client-signature is not a signature");
    };
    assert_eq!(
        (round_id.as_str(), order_id.as_str(), ark_tx.as_str()),
        ("r1", "o1", PSBT)
    );
    assert_eq!(checkpoints.keys().collect::<Vec<_>>(), ["0", "2"]);

    let ClientMessage::Refuse {
        round_id,
        order_id,
        reason,
    } = parse("client-refuse")
    else {
        panic!("client-refuse is not a refusal");
    };
    assert_eq!(
        (round_id.as_str(), order_id.as_str(), reason.as_str()),
        ("r1", "o1", "below the limit")
    );
}
