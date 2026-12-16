//! The standalone maker: rests each configured offer with Striker and keeps it alive.
//!
//! For each offer (one per asset) it resumes the offer from its store ([`crate::store`]) or funds
//! the offer covenant, signs a quote (or reuses the stored one) and submits it (`POST /v1/offers`).
//! Then, every `pollSecs`, it re-signs a quote that is past half its lifetime or whose price
//! changed in the config file, and re-submits an offer Striker's book no longer shows (e.g. after
//! Striker restarted). Progress goes to stdout as JSON lines ([`emit`]).
//!
//! Its local API ([`crate::local`], docs/maker-api.md) takes an offer off the market at once: the
//! maker spends the offer's coin through the Owner leaf into the same offer at the next epoch,
//! which voids every quote it signed for the old one, and tells Striker alongside
//! (`DELETE /v1/offers/<offerId>`). The offer then stays paused (neither re-quoted nor
//! re-submitted, also after a restart) until it is replaced at a new price or resumed.

use crate::api;
use crate::api::Response;
use crate::config::Config;
use crate::config::OfferConfig;
use crate::config::Price;
use crate::local;
use crate::local::Command;
use crate::local::Refusal;
use crate::store::OfferRow;
use crate::store::OfferState;
use crate::store::QuoteRow;
use crate::store::Store;
use crate::wallet::Liquidity;
use crate::wallet::Maker;
use crate::SIDE;
use ark_core::asset::AssetId;
use ark_core::server::Info;
use bitcoin::secp256k1::schnorr;
use bitcoin::secp256k1::PublicKey;
use bitcoin::OutPoint;
use serde_json::json;
use serde_json::Value;
use std::io::Write;
use std::path::PathBuf;
use std::str::FromStr;
use std::time::Duration;
use std::time::SystemTime;
use striker_common::ark;
use striker_common::error::Context;
use striker_common::indexer::Coin;
use striker_common::indexer::Indexer;
use striker_common::indexer::Query;
use striker_common::wire;
use striker_common::Error;
use striker_common::Result;
use striker_contracts::offer::Offer;
use striker_contracts::offer::Quote;
use tokio::sync::mpsc;

/// How long to wait for the wallet to be funded before saying so again.
const FUNDING_LOG_EVERY: Duration = Duration::from_secs(60);
/// How long "cancel now" keeps trying to spend the offer's coin (through a renewal batch, a round
/// that won the race, or an indexer that lags behind arkd) before it gives up.
const BUMP_TIMEOUT: Duration = Duration::from_secs(300);
/// How soon a refused epoch bump is tried again: right after the batch or round that held the coin.
const BUMP_RETRY: Duration = Duration::from_millis(500);
/// How long a new offer is re-submitted while Striker's indexer does not show its coin yet.
const SUBMIT_TIMEOUT: Duration = Duration::from_secs(20);

/// One JSON event per stdout line: `wallet`, `resting`, `quote`, `log`, `error`.
pub fn emit(event: &str, body: Value) {
    let mut line = json!({ "event": event });
    if let (Some(l), Value::Object(b)) = (line.as_object_mut(), body) {
        l.extend(b);
    }
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}

fn log(line: impl Into<String>) {
    emit("log", json!({ "line": line.into() }));
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// An offer the maker keeps resting, with its current signed quote.
struct Live {
    asset: AssetId,
    offer: Offer,
    quote: Quote,
    message: Vec<u8>,
    signature: schnorr::Signature,
    /// Taken off the market through the local API: not re-quoted or re-submitted. `quote` is
    /// then of no use (signed for an earlier epoch, or never sent).
    paused: bool,
    /// The price was set through the local API: it holds over the config file's.
    pinned: bool,
}

impl Live {
    fn price(&self) -> Price {
        Price {
            rate_num: self.quote.rate_num,
            rate_den: self.quote.rate_den,
            min_fill: self.quote.min_fill,
        }
    }

    fn row(&self) -> QuoteRow {
        QuoteRow {
            quote: self.quote,
            message: self.message.clone(),
            signature: self.signature,
        }
    }

    fn submission(&self) -> wire::OfferSubmission {
        let t = &self.offer.quote_terms;
        wire::OfferSubmission {
            maker: t.maker.to_string(),
            epoch: t.epoch.to_string(),
            asset: t.asset.clone(),
            renew: wire::BookRenew {
                striker: self.offer.renew_terms.striker.to_string(),
                window: self.offer.renew_terms.renew_window.to_string(),
                max_fee: self.offer.renew_terms.max_fee.to_string(),
            },
            quote: wire::BookQuote {
                side: SIDE.function().into(),
                rate: wire::Rate {
                    num: self.quote.rate_num.to_string(),
                    den: self.quote.rate_den.to_string(),
                },
                floor: self.quote.floor.to_string(),
                min_fill: self.quote.min_fill.to_string(),
                expiry: self.quote.expiry.to_string(),
                message: hex::encode(&self.message),
                signature: hex::encode(self.signature.serialize()),
            },
        }
    }
}

pub struct Service {
    config_path: PathBuf,
    config: Config,
    maker: Maker,
    client: ark_grpc::Client,
    info: Info,
    indexer: Indexer,
    striker: api::Striker,
    /// Striker's tree-signer key, which every offer pins for renewal.
    cosigner: PublicKey,
    /// Striker's renew window (seconds), which every offer pins too.
    renew_window: i64,
    store: Store,
    live: Vec<Live>,
    /// Requests from the local API.
    commands: mpsc::Receiver<Command>,
}

impl Service {
    pub async fn start(config_path: PathBuf) -> Result<Self> {
        let config = Config::load(&config_path)?;
        let (client, info) = ark::connect(&config.ark_url).await?;
        let striker = api::Striker::new(&config.striker_url)?;
        let sinfo = striker.info().await?;
        if sinfo.network != info.network.to_string() {
            return Err(Error(format!(
                "Striker runs on {}, arkd on {}",
                sinfo.network, info.network
            )));
        }
        if sinfo.operator.pubkey != info.signer_pk.x_only_public_key().0.to_string() {
            return Err(Error::msg(
                "Striker works with another operator than arkUrl",
            ));
        }
        let cosigner =
            PublicKey::from_str(&sinfo.striker.cosigner).context("Striker cosigner key")?;
        let renew_window =
            i64::from_str(&sinfo.striker.renew_window).context("Striker renew window")?;
        let maker = Maker::new(config.keypair, &info)?;
        let store = Store::open(&config.db).await?;
        store.claim(&maker.keypair.x_only_public_key().0).await?;
        let listener = tokio::net::TcpListener::bind(config.api_addr)
            .await
            .context(format!("local API: bind {}", config.api_addr))?;
        let url = format!(
            "http://{}",
            listener.local_addr().context("local API address")?
        );
        let (tx, commands) = mpsc::channel(16);
        let app = local::router(tx);
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, app).await {
                log(format!("local API stopped: {e}"));
            }
        });
        emit("api", json!({ "url": url }));
        Ok(Self {
            commands,
            store,
            config_path,
            config,
            maker,
            indexer: Indexer::new(client.clone()),
            client,
            info,
            striker,
            cosigner,
            renew_window,
            live: vec![],
        })
    }

    /// Rests every configured offer, then keeps them alive until the process is stopped.
    pub async fn run(mut self) -> Result<()> {
        emit(
            "wallet",
            json!({
                "address": self.maker.address().encode(),
                "pubkey": self.maker.keypair.x_only_public_key().0.to_string(),
            }),
        );
        for o in self.config.offers.clone() {
            let (live, resumed) = self.rest(&o).await?;
            if live.paused {
                log(format!(
                    "offer {} is paused: not resting it until it is replaced or resumed",
                    live.asset
                ));
            } else {
                self.submit(&live).await?;
            }
            emit(
                "resting",
                json!({
                    "asset": live.asset.to_string(),
                    "pubkey": live.offer.quote_terms.maker.to_string(),
                    "epoch": live.offer.quote_terms.epoch.to_string(),
                    "striker": live.offer.renew_terms.striker.to_string(),
                    "renewWindow": live.offer.renew_terms.renew_window.to_string(),
                    "maxFee": live.offer.renew_terms.max_fee.to_string(),
                    "offerAddress": live.offer.instance.address().encode(),
                    "expiry": live.quote.expiry.to_string(),
                    "resumed": resumed,
                    "paused": live.paused,
                }),
            );
            self.live.push(live);
        }
        let mut next_tick = tokio::time::Instant::now();
        loop {
            next_tick += Duration::from_secs(self.config.poll_secs);
            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(next_tick) => break,
                    Some(cmd) = self.commands.recv() => self.command(cmd).await,
                }
            }
            if let Err(e) = self.tick().await {
                log(format!("tick: {e}"));
            }
            next_tick = next_tick.max(tokio::time::Instant::now());
        }
    }

    /// Resumes the offer from the store, or funds it from the wallet; then makes sure it has a
    /// live quote at the configured price. `true`: the offer was already resting.
    ///
    /// A stored offer keeps the `maxFee` its address commits to; a changed `maxFee` in the config
    /// applies when the offer is next rested anew (at the next epoch).
    async fn rest(&mut self, o: &OfferConfig) -> Result<(Live, bool)> {
        let asset = o.asset.to_string();
        let cosigner = self.cosigner.to_string();
        let row = self.store.offer(&asset).await?;
        let (mut epoch, max_fee) = match &row {
            Some(r) if r.striker != cosigner => {
                return Err(Error(format!(
                    "offer {asset} pins Striker key {}, but this Striker is {cosigner}",
                    r.striker
                )));
            }
            Some(r) if r.renew_window != self.renew_window => {
                return Err(Error(format!(
                    "offer {asset} pins renew window {}, but this Striker renews within {}",
                    r.renew_window, self.renew_window
                )));
            }
            Some(r) => (r.epoch, r.max_fee),
            None => (0, o.max_fee),
        };
        let paused = row.as_ref().is_some_and(|r| r.paused);
        let mut offer = self.maker.offer(
            &self.info,
            o.asset,
            epoch,
            self.cosigner,
            self.renew_window,
            max_fee,
        )?;
        if let Some(r) = row
            .as_ref()
            .filter(|r| r.address != offer.instance.address().encode())
        {
            return Err(Error(format!(
                "offer {asset}: the store's address {} is not this covenant's {} (stored under \
                 another contract version?)",
                r.address,
                offer.instance.address().encode()
            )));
        }
        let mut coin = self.find_coin(&offer).await?;
        if coin.is_none() && row.as_ref().is_some_and(|r| r.state == OfferState::Resting) {
            // Filled out or withdrawn: rest anew under the next epoch.
            epoch += 1;
            log(format!(
                "offer {asset} holds no coin: resting it anew at epoch {epoch}"
            ));
            offer = self.maker.offer(
                &self.info,
                o.asset,
                epoch,
                self.cosigner,
                self.renew_window,
                o.max_fee,
            )?;
            coin = self.find_coin(&offer).await?;
        }
        let mut stored = OfferRow {
            asset: asset.clone(),
            epoch,
            striker: cosigner,
            renew_window: offer.renew_terms.renew_window,
            max_fee: offer.renew_terms.max_fee,
            address: offer.instance.address().encode(),
            sats: o.sats,
            units: o.units,
            state: OfferState::Funding,
            coin: None,
            paused,
        };
        let resumed = coin.is_some();
        let coin = match coin {
            Some(c) => c,
            None => {
                // Recorded before the funding goes out: a maker that stops halfway finds the coin
                // at the same address when it starts again.
                self.store.put_offer(&stored).await?;
                self.fund(o, &offer).await?
            }
        };
        stored.state = OfferState::Resting;
        stored.coin = Some(coin.to_string());
        self.store.put_offer(&stored).await?;

        let reusable = self.store.latest_quote(&asset, epoch).await?.filter(|q| {
            let p = Price {
                rate_num: q.quote.rate_num,
                rate_den: q.quote.rate_den,
                min_fill: q.quote.min_fill,
            };
            p == o.price && !self.due(q.quote.expiry)
        });
        let live = match reusable {
            Some(q) => {
                log(format!(
                    "offer {asset}: reusing the stored quote until {}",
                    q.quote.expiry
                ));
                Live {
                    asset: o.asset,
                    offer,
                    quote: q.quote,
                    message: q.message,
                    signature: q.signature,
                    paused,
                    pinned: false,
                }
            }
            None => {
                let mut live = self.sign(o.asset, offer, o.price, 0).await?;
                live.paused = paused;
                live
            }
        };
        Ok((live, resumed))
    }

    async fn fund(&self, o: &OfferConfig, offer: &Offer) -> Result<OutPoint> {
        let coins = loop {
            match self
                .maker
                .wait_funded(&self.indexer, o.sats, o.asset, o.units, FUNDING_LOG_EVERY)
                .await
            {
                Ok(coins) => break coins,
                Err(e) => log(format!(
                    "waiting for funds at {}: {e}",
                    self.maker.address().encode()
                )),
            }
        };
        let coin = self
            .maker
            .fund(
                &self.client,
                &self.info,
                offer,
                Liquidity {
                    asset: o.asset,
                    sats: o.sats,
                    units: o.units,
                },
                &coins,
            )
            .await?;
        log(format!("offer {} funded at {coin}", o.asset));
        Ok(coin)
    }

    /// The offer's coin on the indexer, if it holds one.
    async fn find_coin(&self, offer: &Offer) -> Result<Option<OutPoint>> {
        let script = offer.instance.script_pubkey();
        Ok(self
            .indexer
            .vtxos(Query::Addresses(&[offer.instance.address()]))
            .await?
            .iter()
            .filter(|c| c.script == script && !c.is_spent && !c.is_swept)
            .max_by_key(|c| c.amount)
            .map(|c| c.outpoint))
    }

    /// The coin holding the offer's liquidity: the unspent one at its address with the most units
    /// of `asset` (then sats), as Striker picks it.
    async fn coin_at(&self, offer: &Offer, asset: &AssetId) -> Result<Option<Coin>> {
        let script = offer.instance.script_pubkey();
        Ok(self
            .indexer
            .vtxos(Query::Addresses(&[offer.instance.address()]))
            .await?
            .into_iter()
            .filter(|c| c.script == script && !c.is_spent && !c.is_swept && !c.is_unrolled)
            .max_by_key(|c| (units_of(c, asset), c.amount)))
    }

    /// Whether a quote expiring at `expiry` is due for renewal (past half its lifetime).
    fn due(&self, expiry: u64) -> bool {
        self.config.refresh_quotes && expiry <= now_secs() + self.config.quote_ttl_secs / 2
    }

    /// Signs and stores a fresh quote at `price`, expiring later than any quote signed before for
    /// this asset: Striker accepts only a later quote than the one it holds.
    async fn sign(&self, asset: AssetId, offer: Offer, price: Price, floor: u64) -> Result<Live> {
        let previous = self.store.last_expiry(&asset.to_string()).await?;
        let quote = Quote {
            side: SIDE,
            rate_num: price.rate_num,
            rate_den: price.rate_den,
            floor,
            min_fill: price.min_fill,
            expiry: (now_secs() + self.config.quote_ttl_secs).max(previous + 1),
        };
        let (message, signature) = self.maker.sign(&offer, &quote)?;
        let live = Live {
            asset,
            offer,
            quote,
            message,
            signature,
            paused: false,
            pinned: false,
        };
        self.store
            .add_quote(
                &asset.to_string(),
                live.offer.quote_terms.epoch,
                &live.row(),
            )
            .await?;
        Ok(live)
    }

    async fn submit(&self, live: &Live) -> Result<()> {
        match self.striker.submit(&live.submission()).await? {
            Response::Ok(b) => {
                self.store.accepted(&live.row()).await?;
                log(format!(
                    "offer {} resting with Striker at {}:{}, quote until {}",
                    live.asset, b.coin.txid, b.coin.vout, live.quote.expiry
                ));
                Ok(())
            }
            Response::Err(e) => Err(Error(format!(
                "POST /v1/offers: {} {}: {}",
                e.status, e.code, e.message
            ))),
        }
    }

    /// Re-signs quotes that are due or re-priced, and re-submits offers Striker does not show.
    async fn tick(&mut self) -> Result<()> {
        match Config::load(&self.config_path) {
            Ok(c) => self.config = c,
            Err(e) => log(format!("config not reloaded: {e}")),
        }
        for i in 0..self.live.len() {
            let Some(live) = self.live.get(i) else { break };
            if live.paused {
                continue;
            }
            let asset = live.asset;
            let configured = self.config.offers.iter().find(|o| o.asset == asset);
            let price = match configured {
                Some(o) if !live.pinned => o.price,
                _ => live.price(),
            };
            if self.due(live.quote.expiry) || price != live.price() {
                let pinned = live.pinned;
                let mut next = self
                    .sign(asset, live.offer.clone(), price, live.quote.floor)
                    .await?;
                next.pinned = pinned;
                self.submit(&next).await?;
                emit(
                    "quote",
                    json!({
                        "asset": asset.to_string(),
                        "rate": { "num": price.rate_num.to_string(), "den": price.rate_den.to_string() },
                        "expiry": next.quote.expiry.to_string(),
                    }),
                );
                self.live[i] = next;
                continue;
            }
            match self.listed(live).await? {
                None => {
                    // Also while Striker renews the offer: it is out of the book until the
                    // batch ends, and Striker takes the same quote again as a no-op.
                    log(format!(
                        "offer {asset} missing from Striker's book: re-submitting"
                    ));
                    self.submit(live).await?;
                }
                Some(coin) => self.track_coin(&asset.to_string(), coin).await?,
            }
        }
        Ok(())
    }

    /// Records the coin Striker's book shows for the offer: fills and renewals move it.
    async fn track_coin(&self, asset: &str, coin: String) -> Result<()> {
        let Some(mut row) = self.store.offer(asset).await? else {
            return Ok(());
        };
        if row.coin.as_deref() == Some(coin.as_str()) {
            return Ok(());
        }
        log(format!(
            "offer {asset} now rests on {coin} (was {})",
            row.coin.as_deref().unwrap_or("none")
        ));
        row.coin = Some(coin);
        self.store.put_offer(&row).await
    }

    /// The coin Striker's book shows for this offer with its current quote, if it does.
    async fn listed(&self, live: &Live) -> Result<Option<String>> {
        let book = self.striker.book(&live.asset.to_string()).await?;
        let t = &live.offer.quote_terms;
        let (maker, epoch) = (t.maker.to_string(), t.epoch.to_string());
        let sig = hex::encode(live.signature.serialize());
        Ok(book
            .offers
            .iter()
            .find(|o| {
                o.maker == maker && o.epoch == epoch && o.quotes.iter().any(|q| q.signature == sig)
            })
            .map(|o| format!("{}:{}", o.coin.txid, o.coin.vout)))
    }
}

/// Units of `asset` a coin holds.
fn units_of(c: &Coin, asset: &AssetId) -> u64 {
    c.assets
        .iter()
        .filter(|a| &a.asset_id == asset)
        .map(|a| a.amount)
        .sum()
}

/// The offer's id on Striker: its script, hex.
fn offer_id(offer: &Offer) -> String {
    hex::encode(offer.instance.script_pubkey().as_bytes())
}

/// The local API's commands ([`crate::local`]).
impl Service {
    async fn command(&mut self, cmd: Command) {
        match cmd {
            Command::List { reply } => {
                let mut views = vec![];
                for i in 0..self.live.len() {
                    match self.view(i).await {
                        Ok(v) => views.push(v),
                        Err(e) => log(format!("local API: {e}")),
                    }
                }
                let _ = reply.send(views);
            }
            Command::Cancel { asset, reply } => {
                let r = match self.index(&asset) {
                    Ok(i) => self.cancel_now(i).await,
                    Err(e) => Err(e),
                };
                let _ = reply.send(r);
            }
            Command::Replace {
                asset,
                price,
                size,
                reply,
            } => {
                let r = match self.index(&asset) {
                    Ok(i) => self.replace_now(i, price, size).await,
                    Err(e) => Err(e),
                };
                let _ = reply.send(r);
            }
            Command::Resume { asset, reply } => {
                let r = match self.index(&asset) {
                    Ok(i) => self.resume(i).await,
                    Err(e) => Err(e),
                };
                let _ = reply.send(r);
            }
        }
    }

    fn index(&self, asset: &AssetId) -> Result<usize, Refusal> {
        self.live
            .iter()
            .position(|l| &l.asset == asset)
            .ok_or_else(|| Refusal::new(404, "unknown_offer", "no offer for this asset"))
    }

    async fn view(&self, i: usize) -> Result<local::OfferView> {
        let live = self.live.get(i).context("no such offer")?;
        let row = self.store.offer(&live.asset.to_string()).await?;
        let q = &live.quote;
        Ok(local::OfferView {
            asset: live.asset.to_string(),
            offer_id: offer_id(&live.offer),
            epoch: live.offer.quote_terms.epoch.to_string(),
            address: live.offer.instance.address().encode(),
            state: if live.paused { "paused" } else { "resting" },
            coin: row.and_then(|r| r.coin),
            quote: (!live.paused).then(|| local::QuoteView {
                rate: wire::Rate {
                    num: q.rate_num.to_string(),
                    den: q.rate_den.to_string(),
                },
                min_fill: q.min_fill.to_string(),
                floor: q.floor.to_string(),
                expiry: q.expiry.to_string(),
            }),
        })
    }

    /// Pauses offer `i` (in memory and in the store) or resumes it.
    async fn set_paused(&mut self, i: usize, paused: bool) -> Result<()> {
        let live = self.live.get_mut(i).context("no such offer")?;
        live.paused = paused;
        let asset = live.asset.to_string();
        let mut row = self
            .store
            .offer(&asset)
            .await?
            .context("offer not stored")?;
        row.paused = paused;
        self.store.put_offer(&row).await
    }

    /// "Cancel now": moves the offer's coin into the same offer at the next epoch, which voids
    /// every quote signed for this one, and tells Striker alongside. The spend goes to arkd at
    /// once, never waiting for Striker. If arkd refuses it because a renewal batch (or a round
    /// Striker submitted) holds the coin, it is sent again on the coin that comes out of it as
    /// soon as the indexer shows that, every [`BUMP_RETRY`]. The offer stays paused.
    async fn cancel_now(&mut self, i: usize) -> Result<local::Cancelled, Refusal> {
        let (old, asset) = {
            let live = self
                .live
                .get(i)
                .ok_or_else(|| Refusal::internal("no such offer"))?;
            (live.offer.clone(), live.asset)
        };
        // First: no tick may re-quote or re-submit it, also after a crash mid-way.
        self.set_paused(i, true).await.map_err(Refusal::internal)?;
        let told = {
            let striker = self.striker.clone();
            let keypair = self.maker.keypair;
            let script = old.instance.script_pubkey().to_bytes();
            tokio::spawn(async move { striker.cancel(&script, &keypair).await })
        };
        let epoch = old.quote_terms.epoch + 1;
        let next = self
            .maker
            .offer(
                &self.info,
                asset,
                epoch,
                old.renew_terms.striker,
                old.renew_terms.renew_window,
                old.renew_terms.max_fee,
            )
            .map_err(Refusal::internal)?;
        let (spent, coin, waited) = self
            .bump(&old, &next, &asset)
            .await
            .map_err(|e| Refusal::new(502, "bump_failed", e.0))?;
        // Unknown only when the bump was found already landed.
        let spent = spent.map_or_else(|| "unknown".to_string(), |o| o.to_string());
        let mut row = self
            .store
            .offer(&asset.to_string())
            .await
            .map_err(Refusal::internal)?
            .ok_or_else(|| Refusal::internal("offer not stored"))?;
        row.epoch = epoch;
        row.address = next.instance.address().encode();
        row.coin = Some(coin.to_string());
        row.state = OfferState::Resting;
        row.paused = true;
        self.store
            .put_offer(&row)
            .await
            .map_err(Refusal::internal)?;
        if let Some(live) = self.live.get_mut(i) {
            live.offer = next;
            live.pinned = false;
        }
        let striker = match told.await {
            Ok(Ok(Response::Ok(c))) => c.state,
            Ok(Ok(Response::Err(e))) => format!("{} {}: {}", e.status, e.code, e.message),
            Ok(Err(e)) => e.0,
            Err(e) => e.to_string(),
        };
        let offer = self.view(i).await.map_err(Refusal::internal)?;
        log(format!(
            "offer {asset} cancelled: {spent} -> {coin} at epoch {epoch} (Striker: {striker})"
        ));
        emit(
            "cancelled",
            json!({
                "asset": asset.to_string(),
                "epoch": epoch.to_string(),
                "offerAddress": offer.address,
                "coin": coin.to_string(),
                "spent": spent.clone(),
                "waited": waited,
                "striker": striker,
            }),
        );
        Ok(local::Cancelled {
            previous: local::Previous {
                offer_id: offer_id(&old),
                epoch: old.quote_terms.epoch.to_string(),
                coin: spent,
            },
            txid: coin.txid.to_string(),
            offer,
            waited,
            striker,
        })
    }

    /// Spends the offer's coin into `next`, retrying on the coin that holds its liquidity until
    /// arkd takes it. Returns the coin spent (`None` if the bump is only seen landed: see below),
    /// the new coin, and whether it had to wait.
    async fn bump(
        &self,
        old: &Offer,
        next: &Offer,
        asset: &AssetId,
    ) -> Result<(Option<OutPoint>, OutPoint, bool)> {
        let deadline = tokio::time::Instant::now() + BUMP_TIMEOUT;
        let mut waited = false;
        let mut tried = None;
        loop {
            let why = match self.coin_at(old, asset).await {
                Ok(Some(c)) => {
                    tried = Some(c.outpoint);
                    match self
                        .maker
                        .bump(&self.client, &self.info, old, &c, next)
                        .await
                    {
                        Ok(new) => return Ok((Some(c.outpoint), new, waited)),
                        Err(e) => format!("arkd refused the epoch bump of {}: {e}", c.outpoint),
                    }
                }
                // Nothing at the old address: between a renewal's forfeit and the renewed coin on
                // the indexer, or the bump already landed (arkd took it but finalizing failed, or
                // a maker stopped before recording it): then the liquidity is at `next`.
                Ok(None) => match self.coin_at(next, asset).await {
                    Ok(Some(c)) => return Ok((tried, c.outpoint, waited)),
                    Ok(None) => "no coin at the offer's address yet".to_string(),
                    Err(e) => e.0,
                },
                Err(e) => e.0,
            };
            if tokio::time::Instant::now() > deadline {
                return Err(Error(format!("gave up after {BUMP_TIMEOUT:?}: {why}")));
            }
            if !waited {
                log(format!(
                    "cancel: {why}; retrying until the coin is free (a renewal batch or a round may hold it)"
                ));
            }
            waited = true;
            tokio::time::sleep(BUMP_RETRY).await;
        }
    }

    /// "Replace now": cancel now, then rest the offer at its new epoch with a quote at `price`,
    /// selling at most `size` units (all if `None`). The price holds over the config file's.
    async fn replace_now(
        &mut self,
        i: usize,
        price: Price,
        size: Option<u64>,
    ) -> Result<local::Replaced, Refusal> {
        // Always a bump, also for a paused offer: a maker stopped between pausing and its bump
        // still has quotes out for the epoch it rests at.
        let cancelled = self.cancel_now(i).await?;
        self.rest_again(i, price, size, true).await?;
        Ok(local::Replaced {
            cancelled,
            offer: self.view(i).await.map_err(Refusal::internal)?,
        })
    }

    /// Resumes a paused offer at the configured price.
    async fn resume(&mut self, i: usize) -> Result<local::OfferView, Refusal> {
        let live = self
            .live
            .get(i)
            .ok_or_else(|| Refusal::internal("no such offer"))?;
        if live.paused {
            let asset = live.asset;
            let price = self
                .config
                .offers
                .iter()
                .find(|o| o.asset == asset)
                .map(|o| o.price)
                .unwrap_or(live.price());
            self.rest_again(i, price, None, false).await?;
        }
        self.view(i).await.map_err(Refusal::internal)
    }

    /// Signs a quote for offer `i` at its current epoch and rests it with Striker; unpauses it.
    async fn rest_again(
        &mut self,
        i: usize,
        price: Price,
        size: Option<u64>,
        pinned: bool,
    ) -> Result<(), Refusal> {
        let (offer, asset) = {
            let live = self
                .live
                .get(i)
                .ok_or_else(|| Refusal::internal("no such offer"))?;
            (live.offer.clone(), live.asset)
        };
        let floor = match size {
            None => 0,
            Some(size) => {
                let coin = self
                    .coin_at(&offer, &asset)
                    .await
                    .map_err(Refusal::internal)?
                    .ok_or_else(|| Refusal::new(409, "no_coin", "the offer holds no coin"))?;
                let units = units_of(&coin, &asset);
                units.checked_sub(size).ok_or_else(|| {
                    Refusal::new(
                        400,
                        "invalid_request",
                        format!("size {size} is more than the offer's {units} units"),
                    )
                })?
            }
        };
        let mut live = self
            .sign(asset, offer, price, floor)
            .await
            .map_err(Refusal::internal)?;
        live.pinned = pinned;
        // Striker finds the new epoch's coin on the indexer, which may lag behind arkd a moment.
        let deadline = tokio::time::Instant::now() + SUBMIT_TIMEOUT;
        loop {
            match self.striker.submit(&live.submission()).await {
                Ok(Response::Ok(_)) => break,
                Ok(Response::Err(e))
                    if e.code == "unknown_coin" && tokio::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(BUMP_RETRY).await;
                }
                Ok(Response::Err(e)) => {
                    return Err(Refusal::new(
                        502,
                        "striker_refused",
                        format!("POST /v1/offers: {} {}: {}", e.status, e.code, e.message),
                    ))
                }
                Err(e) => return Err(Refusal::new(502, "striker_unavailable", e.0)),
            }
        }
        self.store
            .accepted(&live.row())
            .await
            .map_err(Refusal::internal)?;
        let epoch = live.offer.quote_terms.epoch;
        let expiry = live.quote.expiry;
        if let Some(slot) = self.live.get_mut(i) {
            *slot = live;
        }
        self.set_paused(i, false).await.map_err(Refusal::internal)?;
        log(format!(
            "offer {asset} resting at epoch {epoch}, quote until {expiry}"
        ));
        emit(
            "quote",
            json!({
                "asset": asset.to_string(),
                "epoch": epoch.to_string(),
                "rate": { "num": price.rate_num.to_string(), "den": price.rate_den.to_string() },
                "expiry": expiry.to_string(),
            }),
        );
        Ok(())
    }
}
