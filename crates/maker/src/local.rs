//! The maker's local API (docs/maker-api.md): HTTP on localhost, no authentication. It is how a
//! hedger (or an operator) drives the maker; today it takes an offer off the market at once
//! ("cancel now", an epoch bump), replaces it at a new price and size, and resumes it.
//!
//! The server only parses requests: each one becomes a [`Command`] for the maker's main loop
//! ([`crate::service`]), which owns the wallet and the store, so commands and the maker's own
//! re-quoting never run at the same time.

use crate::config::Price;
use ark_core::asset::AssetId;
use axum::extract::Path;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::routing::get;
use axum::routing::post;
use axum::Json;
use axum::Router;
use serde::Deserialize;
use serde::Serialize;
use serde_json::json;
use std::str::FromStr;
use striker_common::wire;
use striker_common::wire::parse_amount;
use tokio::sync::mpsc;
use tokio::sync::oneshot;

/// What the main loop is asked to do; each answers on its `reply`.
pub enum Command {
    List {
        reply: oneshot::Sender<Vec<OfferView>>,
    },
    Cancel {
        asset: AssetId,
        reply: oneshot::Sender<Result<Cancelled, Refusal>>,
    },
    Replace {
        asset: AssetId,
        price: Price,
        /// Asset units the new quote may sell from the coin; `None`: all of them.
        size: Option<u64>,
        reply: oneshot::Sender<Result<Replaced, Refusal>>,
    },
    Resume {
        asset: AssetId,
        reply: oneshot::Sender<Result<OfferView, Refusal>>,
    },
}

/// An error answer: `{ "error": { "code", "message" } }` with its HTTP status.
#[derive(Debug)]
pub struct Refusal {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

impl Refusal {
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    pub fn internal(e: impl std::fmt::Display) -> Self {
        Self::new(500, "internal", e.to_string())
    }
}

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (
            status,
            Json(json!({ "error": { "code": self.code, "message": self.message } })),
        )
            .into_response()
    }
}

/// One offer as the maker holds it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfferView {
    pub asset: String,
    /// The offer's script, hex: Striker's `offerId` (docs/api.md §6.1).
    pub offer_id: String,
    pub epoch: String,
    pub address: String,
    /// `resting` (quoted and kept on Striker's book) or `paused` (cancelled; neither quoted nor
    /// re-submitted until replaced or resumed).
    pub state: &'static str,
    /// The coin the maker last saw the offer on (`txid:vout`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coin: Option<String>,
    /// The quote it rests with; none while paused.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote: Option<QuoteView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteView {
    pub rate: wire::Rate,
    pub min_fill: String,
    pub floor: String,
    pub expiry: String,
}

/// The offer at the epoch it left.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Previous {
    pub offer_id: String,
    pub epoch: String,
    /// The coin the epoch bump spent.
    pub coin: String,
}

/// The answer to "cancel now": the epoch bump arkd accepted.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cancelled {
    /// The offer, now at the next epoch and paused.
    pub offer: OfferView,
    pub previous: Previous,
    /// The bump's Arkade transaction.
    pub txid: String,
    /// The first spend attempt did not go through (a renewal batch or a round held the coin),
    /// and the bump went out once it was free.
    pub waited: bool,
    /// What Striker answered to the cancel sent alongside: `removed`, `removing`, or why it did
    /// not take it (best effort: Striker also notices the spend by itself).
    pub striker: String,
}

/// The answer to "replace now".
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Replaced {
    /// The epoch bump.
    pub cancelled: Cancelled,
    /// The offer resting at its new epoch with the new quote.
    pub offer: OfferView,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReplaceBody {
    rate: wire::Rate,
    min_fill: Option<String>,
    size: Option<String>,
}

type Commands = mpsc::Sender<Command>;

pub fn router(commands: Commands) -> Router {
    Router::new()
        .route("/v1/offers", get(list))
        .route("/v1/offers/{asset}/cancel", post(cancel))
        .route("/v1/offers/{asset}/replace", post(replace))
        .route("/v1/offers/{asset}/resume", post(resume))
        .with_state(commands)
}

fn asset(s: &str) -> Result<AssetId, Refusal> {
    AssetId::from_str(s).map_err(|e| Refusal::new(400, "invalid_request", format!("asset: {e}")))
}

/// Hands `make(reply)` to the main loop and waits for its answer.
async fn ask<T>(
    commands: &Commands,
    make: impl FnOnce(oneshot::Sender<T>) -> Command,
) -> Result<T, Refusal> {
    let (tx, rx) = oneshot::channel();
    commands
        .send(make(tx))
        .await
        .map_err(|_| Refusal::new(503, "unavailable", "the maker is stopping"))?;
    rx.await
        .map_err(|_| Refusal::new(503, "unavailable", "the maker is stopping"))
}

async fn list(State(c): State<Commands>) -> Result<Json<Vec<OfferView>>, Refusal> {
    Ok(Json(ask(&c, |reply| Command::List { reply }).await?))
}

async fn cancel(
    State(c): State<Commands>,
    Path(a): Path<String>,
) -> Result<Json<Cancelled>, Refusal> {
    let asset = asset(&a)?;
    Ok(Json(
        ask(&c, |reply| Command::Cancel { asset, reply }).await??,
    ))
}

async fn replace(
    State(c): State<Commands>,
    Path(a): Path<String>,
    Json(body): Json<ReplaceBody>,
) -> Result<Json<Replaced>, Refusal> {
    let asset = asset(&a)?;
    let amount = |s: &str, what: &str| {
        parse_amount(s)
            .ok_or_else(|| Refusal::new(400, "invalid_request", format!("{what}: not an amount")))
    };
    let price = Price {
        rate_num: amount(&body.rate.num, "rate.num")?,
        rate_den: amount(&body.rate.den, "rate.den")?,
        min_fill: body
            .min_fill
            .as_deref()
            .map(|m| amount(m, "minFill"))
            .transpose()?
            .unwrap_or(1),
    };
    if price.rate_num == 0 || price.rate_den == 0 || price.min_fill == 0 {
        return Err(Refusal::new(
            400,
            "invalid_request",
            "rate and minFill must be positive",
        ));
    }
    let size = body
        .size
        .as_deref()
        .map(|s| amount(s, "size"))
        .transpose()?;
    if size == Some(0) {
        return Err(Refusal::new(
            400,
            "invalid_request",
            "size must be positive",
        ));
    }
    Ok(Json(
        ask(&c, |reply| Command::Replace {
            asset,
            price,
            size,
            reply,
        })
        .await??,
    ))
}

async fn resume(
    State(c): State<Commands>,
    Path(a): Path<String>,
) -> Result<Json<OfferView>, Refusal> {
    let asset = asset(&a)?;
    Ok(Json(
        ask(&c, |reply| Command::Resume { asset, reply }).await??,
    ))
}
