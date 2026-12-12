//! Paper calls. `POST /calls` checks an Ed25519 wallet signature, a one-time nonce, and a devnet
//! Memo whose text is `247macro:v1:` plus the sha256 of the canonical call terms. Nothing here
//! moves tokens: the transaction may only be a Memo (and an optional compute-budget instruction).
//! The devnet keypair is never loaded.
//!
//! Once the hour is up, `resolve_due` reads the CoinGecko print at expiry and stores win, loss,
//! or flat. A call that has not expired stays open. A missing CoinGecko price is left open.
//!
//! `GET /feed` and `GET /leaderboard` publish only resolved calls. A hit rate is always paired
//! with N. `POST /push-token` stores an Expo token or a follow, under the same wallet signature,
//! nonce, and rate limit as a call. `notify_shifts` pushes only when a followed asset leaves WAIT.

use std::{
    collections::{HashMap, VecDeque},
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use futures::future::BoxFuture;
use jiff::{SignedDuration, Timestamp};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{canon, cg::Cg, resolve, snapshots, solana};

const BODY_LIMIT: usize = 4096;
const RATE_WINDOW: Duration = Duration::from_secs(60);
const SKEW_SECS: i64 = 600;
const AUTH_MAX_SECS: i64 = 900;
const MIN_BAND_PCT: f64 = 0.0035;
const MAX_BAND_PCT: f64 = 0.50;
const DEFAULT_CALLS_LIMIT: i64 = 100;
const MAX_CALLS_LIMIT: i64 = 200;
const MEMO_PREFIX: &str = "247macro:v1:";
const MEMO_V2_PREFIX: &str = "247macro:v2:";
const COMPUTE_BUDGET: &str = "ComputeBudget111111111111111111111111111111";
const PAYLOAD_KEYS: &[&str] = &[
    "asset",
    "at",
    "exp",
    "expiresAt",
    "nonce",
    "price",
    "side",
    "tx",
    "v",
];

const CALL_COLUMNS: &str = "id, address, asset, side, price, taken_at, expires_at, tx_signature, memo, kind, result, resolve_price, resolve_proxy, engine_side, engine_result, horizon, band_pct";

const PUSH_KEYS: &[&str] = &["asset", "exp", "nonce", "op", "token", "v"];

const SCHEMA: &str = "\
CREATE TABLE IF NOT EXISTS social_nonces (\
    nonce TEXT PRIMARY KEY,\
    address TEXT NOT NULL,\
    exp BIGINT NOT NULL\
);\
CREATE TABLE IF NOT EXISTS social_calls (\
    id TEXT PRIMARY KEY,\
    address TEXT NOT NULL,\
    asset TEXT NOT NULL,\
    side TEXT NOT NULL,\
    price TEXT NOT NULL,\
    taken_at TEXT NOT NULL,\
    expires_at TEXT NOT NULL,\
    tx_signature TEXT NOT NULL UNIQUE,\
    memo TEXT NOT NULL,\
    kind TEXT NOT NULL DEFAULT 'crypto',\
    result TEXT,\
    resolve_price TEXT,\
    resolve_proxy BOOLEAN NOT NULL DEFAULT FALSE\
);\
ALTER TABLE social_calls ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'crypto';\
ALTER TABLE social_calls ADD COLUMN IF NOT EXISTS result TEXT;\
ALTER TABLE social_calls ADD COLUMN IF NOT EXISTS resolve_price TEXT;\
ALTER TABLE social_calls ADD COLUMN IF NOT EXISTS resolve_proxy BOOLEAN NOT NULL DEFAULT FALSE;\
ALTER TABLE social_calls ADD COLUMN IF NOT EXISTS engine_side TEXT;\
ALTER TABLE social_calls ADD COLUMN IF NOT EXISTS engine_result TEXT;\
ALTER TABLE social_calls ADD COLUMN IF NOT EXISTS horizon TEXT NOT NULL DEFAULT '1h';\
ALTER TABLE social_calls ADD COLUMN IF NOT EXISTS band_pct DOUBLE PRECISION;\
CREATE INDEX IF NOT EXISTS idx_social_calls_address ON social_calls (address, taken_at DESC);\
CREATE TABLE IF NOT EXISTS social_push_tokens (\
    address TEXT PRIMARY KEY,\
    token TEXT NOT NULL\
);\
CREATE TABLE IF NOT EXISTS social_follows (\
    address TEXT NOT NULL,\
    asset TEXT NOT NULL,\
    PRIMARY KEY (address, asset)\
);\
CREATE TABLE IF NOT EXISTS social_signals (\
    asset TEXT PRIMARY KEY,\
    side TEXT NOT NULL\
);\
CREATE TABLE IF NOT EXISTS social_siws_nonces (\
    nonce TEXT PRIMARY KEY,\
    payload TEXT NOT NULL,\
    expires_at TEXT NOT NULL\
);\
CREATE TABLE IF NOT EXISTS social_seeker_verified (\
    address TEXT PRIMARY KEY,\
    mint_address TEXT NOT NULL,\
    verified_at TEXT NOT NULL\
);";

#[derive(Clone)]
struct Call {
    id: String,
    address: String,
    asset: String,
    side: String,
    price: String,
    at: String,
    expires_at: String,
    tx: String,
    memo: String,
    kind: String,
    result: Option<String>,
    resolve_price: Option<String>,
    resolve_proxy: bool,
    engine_side: Option<String>,
    engine_result: Option<String>,
    horizon: String,
    band_pct: Option<f64>,
}

struct Watch {
    asset: String,
    token: Option<String>,
}

struct PushCmd {
    address: String,
    nonce: String,
    exp: i64,
    op: String,
    asset: String,
    token: String,
}

#[derive(Debug)]
struct Reject {
    status: StatusCode,
    message: &'static str,
}

impl Reject {
    fn new(status: StatusCode, message: &'static str) -> Self {
        Self { status, message }
    }

    fn bad(message: &'static str) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }
}

#[derive(Debug)]
enum StoreError {
    Nonce,
    Tx,
    Unavailable,
}

enum ChainFail {
    Unavailable,
    NotFound,
}

struct ChainTx {
    failed: bool,
    memo_only: bool,
    memo: Option<String>,
    fee_payer: Option<String>,
}

trait CallStore: Send + Sync {
    fn insert<'a>(
        &'a self,
        call: &'a Call,
        nonce: &'a str,
        exp: i64,
    ) -> BoxFuture<'a, Result<(), StoreError>>;
    fn get<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<Option<Call>, StoreError>>;
    fn due<'a>(&'a self, now_iso: &'a str) -> BoxFuture<'a, Result<Vec<Call>, StoreError>>;
    fn close<'a>(
        &'a self,
        id: &'a str,
        result: &'a str,
        price: &'a str,
        proxy: bool,
        engine_result: Option<&'a str>,
    ) -> BoxFuture<'a, Result<bool, StoreError>>;
    fn resolved<'a>(&'a self) -> BoxFuture<'a, Result<Vec<Call>, StoreError>>;
    fn by_address<'a>(
        &'a self,
        address: &'a str,
        status: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<Call>, StoreError>>;
    fn push_token_of<'a>(
        &'a self,
        address: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, StoreError>>;
    fn apply_push<'a>(&'a self, cmd: &'a PushCmd) -> BoxFuture<'a, Result<(), StoreError>>;
    fn follows<'a>(&'a self) -> BoxFuture<'a, Result<Vec<Watch>, StoreError>>;
    fn signal_of<'a>(&'a self, asset: &'a str) -> BoxFuture<'a, Result<Option<String>, StoreError>>;
    fn remember_signal<'a>(
        &'a self,
        asset: &'a str,
        side: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>>;
    fn store_siws_nonce<'a>(
        &'a self,
        nonce: &'a str,
        payload_json: &'a str,
        expires_at: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>>;
    fn consume_siws_nonce<'a>(
        &'a self,
        nonce: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, StoreError>>;
    fn save_seeker_verified<'a>(
        &'a self,
        address: &'a str,
        mint_address: &'a str,
        verified_at: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>>;
    fn seeker_verified_at<'a>(
        &'a self,
        address: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, StoreError>>;
}

trait Signals: Send + Sync {
    fn sides<'a>(&'a self) -> BoxFuture<'a, Option<HashMap<String, String>>>;
}

trait Push: Send + Sync {
    fn send<'a>(&'a self, token: &'a str, title: &'a str, body: &'a str) -> BoxFuture<'a, bool>;
}

trait Chain: Send + Sync {
    fn lookup<'a>(&'a self, signature: &'a str) -> BoxFuture<'a, Result<ChainTx, ChainFail>>;
}

trait Quotes: Send + Sync {
    fn at<'a>(
        &'a self,
        asset: &'a str,
        kind: &'a str,
        at_ms: i64,
    ) -> BoxFuture<'a, Option<resolve::Quote>>;

    fn at_horizon<'a>(
        &'a self,
        asset: &'a str,
        kind: &'a str,
        _horizon: &'a str,
        at_ms: i64,
    ) -> BoxFuture<'a, Option<resolve::Quote>> {
        self.at(asset, kind, at_ms)
    }
}

struct CgQuotes {
    cg: Cg,
}

impl Quotes for CgQuotes {
    fn at<'a>(
        &'a self,
        asset: &'a str,
        kind: &'a str,
        at_ms: i64,
    ) -> BoxFuture<'a, Option<resolve::Quote>> {
        Box::pin(async move {
            if kind != "rwa" && crate::token_check::valid_solana_mint(asset) {
                let path = format!("/onchain/networks/solana/tokens/{asset}");
                if let Ok(body) = self.cg.get(&path, Duration::from_secs(30)).await
                    && let Some(quote) = resolve::quote_from_onchain_token(body.as_ref(), self.cg.now_ms(), at_ms)
                {
                    return Some(quote);
                }
            }
            let path = resolve::chart_path(asset, kind)?;
            let body = self.cg.get(&path, Duration::from_secs(30)).await.ok()?;
            resolve::quote_from_chart(kind, body.as_ref(), at_ms)
        })
    }

    fn at_horizon<'a>(
        &'a self,
        asset: &'a str,
        kind: &'a str,
        horizon: &'a str,
        at_ms: i64,
    ) -> BoxFuture<'a, Option<resolve::Quote>> {
        Box::pin(async move {
            if kind == "rwa"
                && horizon == "15m"
                && let Some(fine_path) = resolve::fine_chart_path(asset, kind)
                && let Ok(body) = self.cg.get(&fine_path, Duration::from_secs(30)).await
                && let Some(quote) = resolve::quote_from_chart(kind, body.as_ref(), at_ms)
            {
                return Some(quote);
            }
            self.at(asset, kind, at_ms).await
        })
    }
}

struct Limiter {
    hits: HashMap<String, VecDeque<Instant>>,
}

impl Limiter {
    fn new() -> Self {
        Self {
            hits: HashMap::new(),
        }
    }

    fn allow(&mut self, key: &str, now: Instant, max: u32, window: Duration) -> bool {
        let queue = self.hits.entry(key.to_string()).or_default();
        while queue
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) >= window)
        {
            queue.pop_front();
        }
        if queue.len() as u32 >= max {
            return false;
        }
        queue.push_back(now);
        if self.hits.len() > 10_000 {
            self.hits.retain(|_, q| !q.is_empty());
        }
        true
    }
}

pub struct Social {
    store: Arc<dyn CallStore>,
    chain: Arc<dyn Chain>,
    quotes: Arc<dyn Quotes>,
    signals: Arc<dyn Signals>,
    pusher: Arc<dyn Push>,
    sgt: Arc<dyn crate::seeker::SgtLookup>,
    limiter: Mutex<Limiter>,
    now: Arc<dyn Fn() -> Timestamp + Send + Sync>,
    max_hits: u32,
}

impl Social {
    pub fn postgres(store: PgStore, rpc: &str, max_hits: u32) -> Arc<Self> {
        Arc::new(Self {
            store: Arc::new(store),
            chain: Arc::new(DevnetChain::new(rpc)),
            quotes: Arc::new(CgQuotes { cg: Cg::live() }),
            signals: Arc::new(ScreenerSignals { cg: Cg::live() }),
            pusher: Arc::new(ExpoPush),
            sgt: Arc::new(crate::seeker::MainnetSgtLookup::from_env()),
            limiter: Mutex::new(Limiter::new()),
            now: Arc::new(Timestamp::now),
            max_hits: max_hits.clamp(1, 600),
        })
    }

    /// Close calls whose hour has passed. An open call, and a call with no CoinGecko price, stay open.
    pub async fn resolve_due(&self) -> Result<usize, ()> {
        let now = self.clock();
        let due = self.store.due(&snapshots::iso(now)).await.map_err(|_| ())?;
        let mut closed = 0usize;
        for call in due {
            let Some(expires) = parse_iso(&call.expires_at) else {
                continue;
            };
            if expires > now {
                continue;
            }
            let Some(quote) = self
                .quotes
                .at_horizon(&call.asset, &call.kind, &call.horizon, expires.as_millisecond())
                .await
            else {
                continue;
            };
            let Some(sealed) = serde_json::from_str::<f64>(&call.price)
                .ok()
                .filter(|price| price.is_finite() && *price > 0.0)
            else {
                continue;
            };
            let Some(printed) = price_text(&json!(quote.price)) else {
                continue;
            };
            let outcome = resolve::judge_with_band(&call.side, sealed, quote.price, call.band_pct);
            let engine = call.engine_side.as_deref().map(|side| {
                resolve::judge_with_band(side, sealed, quote.price, call.band_pct).as_str()
            });
            if self
                .store
                .close(&call.id, outcome.as_str(), &printed, quote.proxy, engine)
                .await
                .unwrap_or(false)
            {
                closed += 1;
                if let Some((title, body)) =
                    crate::track::resolved_alert_text(&call.asset, &call.horizon, outcome.as_str())
                    && let Ok(Some(token)) = self.store.push_token_of(&call.address).await
                    && crate::track::valid_expo_token(&token)
                {
                    let _ = self.pusher.send(&token, &title, &body).await;
                }
            }
        }
        Ok(closed)
    }

    /// Notify followers when an asset leaves WAIT for LONG or SHORT. The first reading is stored and not sent.
    pub async fn notify_shifts(&self) -> Result<usize, ()> {
        let watches = self.store.follows().await.map_err(|_| ())?;
        if watches.is_empty() {
            return Ok(0);
        }
        let Some(sides) = self.signals.sides().await else {
            return Ok(0);
        };
        let mut assets = Vec::new();
        for watch in &watches {
            if !assets.iter().any(|asset: &String| asset == &watch.asset) {
                assets.push(watch.asset.clone());
            }
        }
        let mut sent = 0usize;
        for asset in assets {
            let Some(current) = sides.get(&asset) else {
                continue;
            };
            if !matches!(current.as_str(), "long" | "short" | "wait") {
                continue;
            }
            let previous = self.store.signal_of(&asset).await.map_err(|_| ())?;
            let fire = crate::track::leaves_wait(previous.as_deref(), current);
            self.store
                .remember_signal(&asset, current)
                .await
                .map_err(|_| ())?;
            if !fire {
                continue;
            }
            let Some((title, body)) = crate::track::alert_text(&asset, current) else {
                continue;
            };
            for watch in watches.iter().filter(|watch| watch.asset == asset) {
                let Some(token) = watch
                    .token
                    .as_deref()
                    .filter(|token| crate::track::valid_expo_token(token))
                else {
                    continue;
                };
                if self.pusher.send(token, &title, &body).await {
                    sent += 1;
                }
            }
        }
        Ok(sent)
    }

    fn clock(&self) -> Timestamp {
        (self.now)()
    }

    fn allow(&self, key: &str) -> bool {
        let mut guard = self.limiter.lock().unwrap_or_else(|e| e.into_inner());
        guard.allow(key, Instant::now(), self.max_hits, RATE_WINDOW)
    }
}

pub fn router(state: Arc<Social>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/calls", post(create_call).get(list_calls))
        .route("/calls/{id}", get(get_call))
        .route("/feed", get(get_feed))
        .route("/leaderboard", get(get_leaderboard))
        .route("/push-token", post(post_push))
        .route("/seeker/nonce", post(post_seeker_nonce))
        .route("/seeker/verify", post(post_seeker_verify))
        .route("/seeker/status", get(get_seeker_status))
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .with_state(state)
}

pub fn assert_devnet_rpc(url: &str) -> Result<(), &'static str> {
    let lower = url.trim().to_ascii_lowercase();
    if lower.starts_with("http://127.0.0.1") || lower.starts_with("http://localhost") {
        return Ok(());
    }
    if lower.starts_with("https://") && lower.contains("devnet") && !lower.contains("mainnet") {
        return Ok(());
    }
    Err("social only talks to devnet")
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true }))
}

async fn create_call(
    State(state): State<Arc<Social>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> axum::response::Response {
    let ip = client_ip(peer, &headers);
    if !state.allow(&format!("ip:{ip}")) {
        return reject(Reject::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests.",
        ));
    }
    match state.create(&body).await {
        Ok(call) => (
            StatusCode::CREATED,
            Json(json!({ "call": call_json(&call) })),
        )
            .into_response(),
        Err(reason) => reject(reason),
    }
}

#[derive(Deserialize)]
struct CallsQuery {
    address: Option<String>,
    status: Option<String>,
    limit: Option<i64>,
}

async fn list_calls(
    State(state): State<Arc<Social>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<CallsQuery>,
) -> axum::response::Response {
    if !allow_ip(&state, peer, &headers) {
        return reject(Reject::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests.",
        ));
    }
    let Some(address) = query.address.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return reject(Reject::bad("Missing address."));
    };
    if decode_len(address, 32).is_err() {
        return reject(Reject::bad("Invalid address."));
    }
    let status = match query.status.as_deref().map(str::trim) {
        None | Some("") | Some("all") => "all",
        Some("open") => "open",
        Some("resolved") => "resolved",
        Some(_) => return reject(Reject::bad("Invalid status filter.")),
    };
    let limit = query
        .limit
        .unwrap_or(DEFAULT_CALLS_LIMIT)
        .clamp(1, MAX_CALLS_LIMIT);
    match state.store.by_address(address, status, limit).await {
        Ok(calls) => Json(json!({
            "calls": calls.iter().map(call_json).collect::<Vec<_>>()
        }))
        .into_response(),
        Err(_) => reject(Reject::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "The call service is unavailable.",
        )),
    }
}

async fn get_call(
    State(state): State<Arc<Social>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> axum::response::Response {
    let ip = client_ip(peer, &headers);
    if !state.allow(&format!("ip:{ip}")) {
        return reject(Reject::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests.",
        ));
    }
    if !is_id(&id) {
        return reject(Reject::new(StatusCode::NOT_FOUND, "No call with that id."));
    }
    match state.store.get(&id).await {
        Ok(Some(call)) => Json(call_json(&call)).into_response(),
        Ok(None) => reject(Reject::new(StatusCode::NOT_FOUND, "No call with that id.")),
        Err(_) => reject(Reject::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "The call service is unavailable.",
        )),
    }
}

fn reject(reason: Reject) -> axum::response::Response {
    (reason.status, Json(json!({ "message": reason.message }))).into_response()
}

fn call_json(call: &Call) -> Value {
    let price: Value = positive_number(&call.price);
    let resolve_price = call
        .resolve_price
        .as_deref()
        .map(positive_number)
        .unwrap_or(Value::Null);
    json!({
        "id": call.id,
        "address": call.address,
        "asset": call.asset,
        "side": call.side,
        "price": price,
        "at": call.at,
        "expiresAt": call.expires_at,
        "tx": call.tx,
        "memo": call.memo,
        "kind": call.kind,
        "horizon": call.horizon,
        "bandPct": call.band_pct,
        "result": call.result.as_deref().map(Value::from).unwrap_or(Value::Null),
        "resolvePrice": resolve_price,
        "resolveProxy": call.resolve_proxy,
        "engine": call.engine_side.as_deref().map(Value::from).unwrap_or(Value::Null),
        "engineResult": call
            .engine_result
            .as_deref()
            .map(Value::from)
            .unwrap_or(Value::Null),
        "cluster": "devnet",
        "paper": true,
    })
}

async fn get_feed(
    State(state): State<Arc<Social>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> axum::response::Response {
    if !allow_ip(&state, peer, &headers) {
        return reject(Reject::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests.",
        ));
    }
    match state.store.resolved().await {
        Ok(calls) => Json(json!({
            "calls": calls.iter().map(call_json).collect::<Vec<_>>()
        }))
        .into_response(),
        Err(_) => reject(Reject::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "The call service is unavailable.",
        )),
    }
}

async fn get_leaderboard(
    State(state): State<Arc<Social>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> axum::response::Response {
    if !allow_ip(&state, peer, &headers) {
        return reject(Reject::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests.",
        ));
    }
    match state.store.resolved().await {
        Ok(calls) => {
            let rows = calls
                .into_iter()
                .filter_map(|call| {
                    Some(crate::track::Tally {
                        address: call.address,
                        result: call.result?,
                        engine_result: call.engine_result,
                    })
                })
                .collect::<Vec<_>>();
            Json(crate::track::leaderboard(&rows)).into_response()
        }
        Err(_) => reject(Reject::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "The call service is unavailable.",
        )),
    }
}

async fn post_push(
    State(state): State<Arc<Social>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> axum::response::Response {
    if !allow_ip(&state, peer, &headers) {
        return reject(Reject::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests.",
        ));
    }
    match state.register_push(&body).await {
        Ok(()) => (StatusCode::CREATED, Json(json!({ "ok": true }))).into_response(),
        Err(reason) => reject(reason),
    }
}

#[derive(Deserialize)]
struct SeekerStatusQuery {
    address: Option<String>,
}

async fn post_seeker_nonce(
    State(state): State<Arc<Social>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> axum::response::Response {
    if !allow_ip(&state, peer, &headers) {
        return reject(Reject::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests.",
        ));
    }
    let domain = crate::env::var("SEEKER_SIWS_DOMAIN")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "macrostrategy.app".into());
    let uri = crate::env::var("SEEKER_SIWS_URI")
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("https://{domain}"));
    let issued = crate::seeker::issue_siws(state.clock(), &domain, &uri);
    let Ok(payload_json) = serde_json::to_string(&issued) else {
        return reject(Reject::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not build challenge.",
        ));
    };
    if state
        .store
        .store_siws_nonce(&issued.nonce, &payload_json, &issued.expiration_time)
        .await
        .is_err()
    {
        return reject(Reject::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "The verification service is unavailable.",
        ));
    }
    Json(issued).into_response()
}

async fn post_seeker_verify(
    State(state): State<Arc<Social>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> axum::response::Response {
    if !allow_ip(&state, peer, &headers) {
        return reject(Reject::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests.",
        ));
    }
    let Some(obj) = body.as_object() else {
        return reject(Reject::bad("The payload is not valid."));
    };
    if obj.len() != 4
        || !obj.contains_key("address")
        || !obj.contains_key("nonce")
        || !obj.contains_key("signature")
        || !obj.contains_key("signedMessage")
    {
        return reject(Reject::bad("The payload is not valid."));
    }
    let Some(address) = obj["address"].as_str() else {
        return reject(Reject::bad("Malformed address."));
    };
    let Some(nonce) = obj["nonce"].as_str() else {
        return reject(Reject::bad("Malformed nonce."));
    };
    let Some(sig_arr) = obj["signature"].as_array() else {
        return reject(Reject::bad("Malformed signature."));
    };
    let Some(msg_arr) = obj["signedMessage"].as_array() else {
        return reject(Reject::bad("Malformed signed message."));
    };
    if decode_len(address, 32).is_err() {
        return reject(Reject::bad("Malformed address."));
    }
    let signature: Option<Vec<u8>> = sig_arr
        .iter()
        .map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()))
        .collect();
    let signed_message: Option<Vec<u8>> = msg_arr
        .iter()
        .map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()))
        .collect();
    let (Some(signature), Some(signed_message)) = (signature, signed_message) else {
        return reject(Reject::bad("Malformed signature payload."));
    };

    // 1. Consume nonce atomically before verifying signature or touching RPC.
    let issued_raw = match state.store.consume_siws_nonce(nonce).await {
        Ok(Some(raw)) => raw,
        Ok(None) => return reject(Reject::bad("Invalid, reused, or expired nonce.")),
        Err(_) => {
            return reject(Reject::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "The verification service is unavailable.",
            ));
        }
    };
    let Ok(issued) = serde_json::from_str::<crate::seeker::SiwsPayload>(&issued_raw) else {
        return reject(Reject::bad("Invalid challenge."));
    };

    // 2. Verify Ed25519 signature bound strictly to `address` and server-issued payload.
    if let Err(msg) = crate::seeker::verify_siws_signature(
        &issued,
        address,
        &signature,
        &signed_message,
        state.clock(),
    ) {
        return reject(Reject::new(StatusCode::UNAUTHORIZED, msg));
    }

    // 3. Check on-chain Token-2022 Seeker Genesis Token for that verified address.
    let mints = match state.sgt.mints_of(address).await {
        Ok(mints) => mints,
        Err(crate::seeker::SgtError::RpcUnavailable) => {
            return reject(Reject::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "Could not verify Seeker Genesis Token right now.",
            ));
        }
    };
    if mints.is_empty() {
        return Json(json!({
            "address": address,
            "verified": false,
            "mintAddresses": [],
        }))
        .into_response();
    }
    let now_iso = snapshots::iso(state.clock());
    if state
        .store
        .save_seeker_verified(address, &mints[0], &now_iso)
        .await
        .is_err()
    {
        return reject(Reject::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "The verification service is unavailable.",
        ));
    }
    Json(json!({
        "address": address,
        "verified": true,
        "verifiedAt": now_iso,
        "mintAddresses": mints,
    }))
    .into_response()
}

async fn get_seeker_status(
    State(state): State<Arc<Social>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<SeekerStatusQuery>,
) -> axum::response::Response {
    if !allow_ip(&state, peer, &headers) {
        return reject(Reject::new(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many requests.",
        ));
    }
    let Some(address) = query.address.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return reject(Reject::bad("Missing address."));
    };
    if decode_len(address, 32).is_err() {
        return reject(Reject::bad("Invalid address."));
    }
    match state.store.seeker_verified_at(address).await {
        Ok(verified_at) => Json(json!({
            "address": address,
            "verified": verified_at.is_some(),
            "verifiedAt": verified_at,
        }))
        .into_response(),
        Err(_) => reject(Reject::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "The verification service is unavailable.",
        )),
    }
}

fn allow_ip(state: &Social, peer: SocketAddr, headers: &HeaderMap) -> bool {
    let ip = client_ip(peer, headers);
    state.allow(&format!("ip:{ip}"))
}

fn positive_number(text: &str) -> Value {
    serde_json::from_str::<Value>(text)
        .ok()
        .filter(|value| value.as_f64().is_some_and(|n| n.is_finite() && n > 0.0))
        .unwrap_or(Value::Null)
}

impl Social {
    async fn create(&self, body: &Value) -> Result<Call, Reject> {
        let (address, signature, payload) = split_call(body)?;
        let checked = check_payload(&payload, self.clock(), signature.is_none())?;
        if let Some(sig) = &signature {
            verify_wallet(&address, sig, &payload)?;
        }
        if !self.allow(&format!("addr:{address}")) {
            return Err(Reject::new(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many requests.",
            ));
        }
        let memo = if signature.is_some() {
            memo_for(&canon::hash_value(&checked.terms))
        } else {
            memo_v2_for(&canon::hash_value(&checked.terms))
        };
        let found = self
            .chain
            .lookup(&checked.tx)
            .await
            .map_err(|fail| match fail {
                ChainFail::NotFound => Reject::bad("The memo is missing."),
                ChainFail::Unavailable => Reject::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Devnet could not be reached.",
                ),
            })?;
        check_chain(&found, &address, &memo)?;
        let call = Call {
            id: new_id(),
            address,
            asset: checked.asset,
            side: checked.side,
            price: checked.price,
            at: checked.at,
            expires_at: checked.expires_at,
            tx: checked.tx,
            memo,
            kind: checked.kind,
            result: None,
            resolve_price: None,
            resolve_proxy: false,
            engine_side: checked.engine,
            engine_result: None,
            horizon: checked.horizon,
            band_pct: checked.band_pct,
        };
        self.store
            .insert(&call, &checked.nonce, checked.exp)
            .await
            .map_err(|err| match err {
                StoreError::Nonce => {
                    Reject::new(StatusCode::CONFLICT, "That nonce was already used.")
                }
                StoreError::Tx => {
                    Reject::new(StatusCode::CONFLICT, "That transaction is already a call.")
                }
                StoreError::Unavailable => Reject::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "The call service is unavailable.",
                ),
            })?;
        Ok(call)
    }

    async fn register_push(&self, body: &Value) -> Result<(), Reject> {
        let (address, signature, payload) = split(body)?;
        let cmd = check_push(&payload, self.clock(), address.clone())?;
        verify_wallet(&address, &signature, &payload)?;
        if !self.allow(&format!("addr:{address}")) {
            return Err(Reject::new(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many requests.",
            ));
        }
        self.store.apply_push(&cmd).await.map_err(|err| match err {
            StoreError::Nonce => Reject::new(StatusCode::CONFLICT, "That nonce was already used."),
            StoreError::Tx | StoreError::Unavailable => Reject::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "The call service is unavailable.",
            ),
        })
    }
}

struct Checked {
    terms: Value,
    asset: String,
    side: String,
    price: String,
    at: String,
    expires_at: String,
    tx: String,
    nonce: String,
    exp: i64,
    kind: String,
    engine: Option<String>,
    horizon: String,
    band_pct: Option<f64>,
}

fn split_call(body: &Value) -> Result<(String, Option<String>, Value), Reject> {
    let obj = body
        .as_object()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let has_sig = obj.contains_key("signature");
    let expected = if has_sig { 3 } else { 2 };
    if obj.len() != expected || !obj.contains_key("address") || !obj.contains_key("payload") {
        return Err(Reject::bad("The payload is not valid."));
    }
    let address = obj["address"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if decode_len(address, 32).is_err() {
        return Err(Reject::bad("The payload is not valid."));
    }
    let signature = if has_sig {
        let sig = obj["signature"]
            .as_str()
            .ok_or_else(|| Reject::bad("The payload is not valid."))?;
        if decode_len(sig, 64).is_err() {
            return Err(Reject::bad("The payload is not valid."));
        }
        Some(sig.to_string())
    } else {
        None
    };
    let payload = obj
        .get("payload")
        .cloned()
        .filter(|v| v.is_object())
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    Ok((address.to_string(), signature, payload))
}

fn split(body: &Value) -> Result<(String, String, Value), Reject> {
    let obj = body
        .as_object()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if obj.len() != 3
        || !obj.contains_key("address")
        || !obj.contains_key("signature")
        || !obj.contains_key("payload")
    {
        return Err(Reject::bad("The payload is not valid."));
    }
    let address = obj["address"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let signature = obj["signature"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let payload = obj
        .get("payload")
        .cloned()
        .filter(|v| v.is_object())
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if decode_len(address, 32).is_err() || decode_len(signature, 64).is_err() {
        return Err(Reject::bad("The payload is not valid."));
    }
    Ok((address.to_string(), signature.to_string(), payload))
}

pub fn horizon_secs(horizon: &str) -> Option<i64> {
    match horizon {
        "15m" => Some(900),
        "1h" => Some(3600),
        "4h" => Some(14_400),
        "24h" => Some(86_400),
        _ => None,
    }
}

fn check_payload(payload: &Value, now: Timestamp, memo_v2: bool) -> Result<Checked, Reject> {
    let obj = payload
        .as_object()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let has_kind = obj.contains_key("kind");
    let has_engine = obj.contains_key("engine");
    let has_horizon = obj.contains_key("horizon");
    let has_band = obj.contains_key("bandPct");
    let expected = PAYLOAD_KEYS.len()
        + usize::from(has_kind)
        + usize::from(has_engine)
        + usize::from(has_horizon)
        + usize::from(has_band);
    if obj.len() != expected || PAYLOAD_KEYS.iter().any(|key| !obj.contains_key(*key)) {
        return Err(Reject::bad("The payload is not valid."));
    }
    let want_version = if memo_v2 { 2 } else { 1 };
    if payload["v"].as_i64() != Some(want_version) {
        return Err(Reject::bad("The payload is not valid."));
    }
    let engine = if has_engine {
        match payload["engine"].as_str() {
            Some(side @ ("long" | "short" | "range" | "wait")) => Some(side.to_string()),
            _ => return Err(Reject::bad("The payload is not valid.")),
        }
    } else {
        None
    };
    let kind = if has_kind {
        match payload["kind"].as_str() {
            Some(kind @ ("crypto" | "rwa")) => kind.to_string(),
            _ => return Err(Reject::bad("The payload is not valid.")),
        }
    } else {
        "crypto".to_string()
    };
    let horizon = if has_horizon {
        let Some(h) = payload["horizon"].as_str() else {
            return Err(Reject::bad("The payload is not valid."));
        };
        if horizon_secs(h).is_none() {
            return Err(Reject::bad("The payload is not valid."));
        }
        h.to_string()
    } else {
        "1h".to_string()
    };
    let ttl_secs = horizon_secs(&horizon).ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let asset = payload["asset"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if !valid_asset(asset) {
        return Err(Reject::bad("The payload is not valid."));
    }
    let side = payload["side"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if !matches!(side, "long" | "short" | "range") {
        return Err(Reject::bad("The payload is not valid."));
    }
    let band_pct = if side == "range" {
        let band = payload
            .get("bandPct")
            .and_then(Value::as_f64)
            .ok_or_else(|| Reject::bad("Range calls require a valid bandPct."))?;
        if !band.is_finite() || !(MIN_BAND_PCT - 1e-12..=MAX_BAND_PCT).contains(&band) {
            return Err(Reject::bad("The range bandPct is out of bounds."));
        }
        Some(band)
    } else if has_band {
        return Err(Reject::bad("The payload is not valid."));
    } else {
        None
    };
    let nonce = payload["nonce"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if !(16..=64).contains(&nonce.len()) || !nonce.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(Reject::bad("The payload is not valid."));
    }
    let tx = payload["tx"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if decode_len(tx, 64).is_err() {
        return Err(Reject::bad("The payload is not valid."));
    }
    let exp = payload["exp"]
        .as_i64()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let now_sec = now.as_second();
    if exp <= now_sec {
        return Err(Reject::bad("The payload has expired."));
    }
    if exp > now_sec + AUTH_MAX_SECS {
        return Err(Reject::bad("The payload expiry is too far ahead."));
    }
    let price_value = &payload["price"];
    let price = price_text(price_value).ok_or_else(|| Reject::bad("The price is missing."))?;
    let at = payload["at"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let expires_at = payload["expiresAt"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let at_ts = parse_iso(at).ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let exp_ts = parse_iso(expires_at).ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if (at_ts.as_second() - now_sec).abs() > SKEW_SECS {
        return Err(Reject::bad("The call time is not current."));
    }
    let want = at_ts
        .checked_add(SignedDuration::from_secs(ttl_secs))
        .map_err(|_| Reject::bad("The payload is not valid."))?;
    if exp_ts != want || snapshots::iso(want) != expires_at {
        return Err(Reject::bad(
            "The call expiry does not match the selected horizon.",
        ));
    }
    let terms = if memo_v2 {
        let mut map = obj.clone();
        map.remove("tx");
        map.remove("v");
        Value::Object(map)
    } else {
        let mut map = serde_json::Map::new();
        map.insert("asset".into(), json!(asset));
        map.insert("at".into(), json!(at));
        if let Some(band_val) = obj.get("bandPct") {
            map.insert("bandPct".into(), band_val.clone());
        }
        map.insert("expiresAt".into(), json!(expires_at));
        map.insert("price".into(), price_value.clone());
        map.insert("side".into(), json!(side));
        Value::Object(map)
    };
    Ok(Checked {
        terms,
        asset: asset.to_string(),
        side: side.to_string(),
        price,
        at: at.to_string(),
        expires_at: expires_at.to_string(),
        tx: tx.to_string(),
        nonce: nonce.to_string(),
        exp,
        kind,
        engine,
        horizon,
        band_pct,
    })
}

fn check_push(payload: &Value, now: Timestamp, address: String) -> Result<PushCmd, Reject> {
    let obj = payload
        .as_object()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if obj.len() != PUSH_KEYS.len() || PUSH_KEYS.iter().any(|key| !obj.contains_key(*key)) {
        return Err(Reject::bad("The payload is not valid."));
    }
    if payload["v"].as_i64() != Some(1) {
        return Err(Reject::bad("The payload is not valid."));
    }
    let op = payload["op"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if !matches!(op, "register" | "follow" | "unfollow") {
        return Err(Reject::bad("The payload is not valid."));
    }
    let asset = payload["asset"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let token = payload["token"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    match op {
        "register" => {
            if !asset.is_empty() || !crate::track::valid_expo_token(token) {
                return Err(Reject::bad("The payload is not valid."));
            }
        }
        "follow" | "unfollow" => {
            if !token.is_empty() || !valid_asset(asset) {
                return Err(Reject::bad("The payload is not valid."));
            }
        }
        _ => return Err(Reject::bad("The payload is not valid.")),
    }
    let nonce = payload["nonce"]
        .as_str()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    if !(16..=64).contains(&nonce.len()) || !nonce.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(Reject::bad("The payload is not valid."));
    }
    let exp = payload["exp"]
        .as_i64()
        .ok_or_else(|| Reject::bad("The payload is not valid."))?;
    let now_sec = now.as_second();
    if exp <= now_sec {
        return Err(Reject::bad("The payload has expired."));
    }
    if exp > now_sec + AUTH_MAX_SECS {
        return Err(Reject::bad("The payload expiry is too far ahead."));
    }
    Ok(PushCmd {
        address,
        nonce: nonce.to_string(),
        exp,
        op: op.to_string(),
        asset: asset.to_string(),
        token: token.to_string(),
    })
}

fn verify_wallet(address: &str, signature: &str, payload: &Value) -> Result<(), Reject> {
    let pk = decode_len(address, 32).map_err(|_| Reject::bad("The payload is not valid."))?;
    let sig = decode_len(signature, 64).map_err(|_| Reject::bad("The payload is not valid."))?;
    let key = VerifyingKey::from_bytes(pk[..].try_into().expect("32")).map_err(|_| {
        Reject::new(
            StatusCode::UNAUTHORIZED,
            "The signature does not match this wallet.",
        )
    })?;
    let signature = Signature::from_bytes(sig[..].try_into().expect("64"));
    let message = canon::canonical_string(payload);
    key.verify(message.as_bytes(), &signature).map_err(|_| {
        Reject::new(
            StatusCode::UNAUTHORIZED,
            "The signature does not match this wallet.",
        )
    })
}

fn check_chain(tx: &ChainTx, address: &str, memo: &str) -> Result<(), Reject> {
    if tx.failed {
        return Err(Reject::bad("The memo transaction failed on devnet."));
    }
    if !tx.memo_only {
        return Err(Reject::bad(
            "The transaction moves funds. A paper call is a memo only.",
        ));
    }
    if tx.fee_payer.as_deref() != Some(address) {
        return Err(Reject::bad("The memo was signed by a different wallet."));
    }
    match tx.memo.as_deref() {
        None => Err(Reject::bad("The memo is missing.")),
        Some(found) if found == memo => Ok(()),
        Some(_) => Err(Reject::bad("The memo hash does not match this call.")),
    }
}

fn price_text(value: &Value) -> Option<String> {
    let number = value.as_f64()?;
    if !number.is_finite() || number <= 0.0 {
        return None;
    }
    let printed = canon::canonical_string(value);
    if printed.is_empty() || printed.contains(' ') {
        return None;
    }
    Some(printed)
}

fn parse_iso(value: &str) -> Option<Timestamp> {
    let ts: Timestamp = value.parse().ok()?;
    if snapshots::iso(ts) != value {
        return None;
    }
    Some(ts)
}

fn valid_asset(id: &str) -> bool {
    (1..=80).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn memo_for(hash: &str) -> String {
    format!("{MEMO_PREFIX}{hash}")
}

fn memo_v2_for(hash: &str) -> String {
    format!("{MEMO_V2_PREFIX}{hash}")
}

fn new_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("os entropy");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn decode_len(text: &str, len: usize) -> Result<Vec<u8>, ()> {
    let bytes = bs58::decode(text).into_vec().map_err(|_| ())?;
    if bytes.len() == len {
        Ok(bytes)
    } else {
        Err(())
    }
}

fn client_ip(peer: SocketAddr, headers: &HeaderMap) -> String {
    let ip = peer.ip();
    if is_proxy(ip) {
        if let Some(value) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
            let first = value.split(',').next().unwrap_or("").trim();
            if let Ok(parsed) = first.parse::<IpAddr>() {
                return parsed.to_string();
            }
        }
    }
    ip.to_string()
}

fn is_proxy(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
        IpAddr::V6(v6) => v6.is_loopback(),
    }
}

fn inspect(tx: &Value) -> ChainTx {
    let failed = tx
        .get("meta")
        .and_then(|m| m.get("err"))
        .is_some_and(|err| !err.is_null());
    let keys = tx["transaction"]["message"]["accountKeys"].as_array();
    let fee_payer = keys
        .and_then(|list| list.first())
        .and_then(|first| {
            first
                .get("pubkey")
                .and_then(Value::as_str)
                .or_else(|| first.as_str())
        })
        .map(str::to_string);
    let instructions = tx["transaction"]["message"]["instructions"].as_array();
    let memo_only = instructions.is_some_and(|list| {
        !list.is_empty()
            && list.iter().all(|ix| {
                let id = ix
                    .get("programId")
                    .and_then(Value::as_str)
                    .or_else(|| ix.get("program").and_then(Value::as_str))
                    .unwrap_or("");
                id == solana::MEMO_PROGRAM || id == "spl-memo" || id == COMPUTE_BUDGET
            })
    });
    ChainTx {
        failed,
        memo_only,
        memo: solana::memo_of(tx),
        fee_payer,
    }
}

pub struct DevnetChain {
    rpc: solana::Rpc,
}

impl DevnetChain {
    pub fn new(url: &str) -> Self {
        Self {
            rpc: solana::Rpc::new(url),
        }
    }
}

impl Chain for DevnetChain {
    fn lookup<'a>(&'a self, signature: &'a str) -> BoxFuture<'a, Result<ChainTx, ChainFail>> {
        Box::pin(async move {
            match self.rpc.transaction(signature).await {
                Ok(value) if value.is_null() => Err(ChainFail::NotFound),
                Ok(value) => Ok(inspect(&value)),
                Err(_) => Err(ChainFail::Unavailable),
            }
        })
    }
}

pub struct PgStore {
    client: tokio::sync::Mutex<tokio_postgres::Client>,
}

impl PgStore {
    pub async fn connect(url: &str) -> Result<Self, String> {
        let url = url.trim();
        if url.is_empty() {
            return Err("DATABASE_URL is not set".into());
        }
        let cleaned = strip_query(url);
        let client = if wants_tls(url) {
            let connector = tls_connector()?;
            let (client, connection) = tokio_postgres::connect(&cleaned, connector)
                .await
                .map_err(|err| db_error(&err))?;
            watch_connection(connection);
            client
        } else {
            let (client, connection) = tokio_postgres::connect(&cleaned, tokio_postgres::NoTls)
                .await
                .map_err(|err| db_error(&err))?;
            watch_connection(connection);
            client
        };
        client
            .batch_execute(SCHEMA)
            .await
            .map_err(|err| db_error(&err))?;
        Ok(Self {
            client: tokio::sync::Mutex::new(client),
        })
    }
}

fn watch_connection(
    connection: impl std::future::Future<Output = Result<(), tokio_postgres::Error>> + Send + 'static,
) {
    tokio::spawn(async move {
        if let Err(err) = connection.await {
            eprintln!("social: postgres connection closed ({})", db_error(&err));
        } else {
            eprintln!("social: postgres connection closed");
        }
        std::process::exit(1);
    });
}

impl CallStore for PgStore {
    fn insert<'a>(
        &'a self,
        call: &'a Call,
        nonce: &'a str,
        exp: i64,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut client = self.client.lock().await;
            let tx = client
                .transaction()
                .await
                .map_err(|_| StoreError::Unavailable)?;
            tx.execute(
                "INSERT INTO social_nonces (nonce, address, exp) VALUES ($1, $2, $3)",
                &[&nonce, &call.address, &exp],
            )
            .await
            .map_err(|err| {
                if is_unique(&err) {
                    StoreError::Nonce
                } else {
                    StoreError::Unavailable
                }
            })?;
            tx.execute(
                "INSERT INTO social_calls (id, address, asset, side, price, taken_at, expires_at, tx_signature, memo, kind, result, resolve_price, resolve_proxy, engine_side, engine_result, horizon, band_pct) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)",
                &[&call.id, &call.address, &call.asset, &call.side, &call.price, &call.at, &call.expires_at, &call.tx, &call.memo, &call.kind, &call.result, &call.resolve_price, &call.resolve_proxy, &call.engine_side, &call.engine_result, &call.horizon, &call.band_pct],
            )
            .await
            .map_err(|err| if is_unique(&err) { StoreError::Tx } else { StoreError::Unavailable })?;
            tx.commit().await.map_err(|_| StoreError::Unavailable)?;
            Ok(())
        })
    }

    fn get<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<Option<Call>, StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            let row = client
                .query_opt(
                    &format!("SELECT {CALL_COLUMNS} FROM social_calls WHERE id = $1"),
                    &[&id],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(row.as_ref().map(call_from_row))
        })
    }

    fn due<'a>(&'a self, now_iso: &'a str) -> BoxFuture<'a, Result<Vec<Call>, StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            let rows = client
                .query(
                    &format!(
                        "SELECT {CALL_COLUMNS} FROM social_calls WHERE result IS NULL AND expires_at <= $1 ORDER BY expires_at LIMIT 50"
                    ),
                    &[&now_iso],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(rows.iter().map(call_from_row).collect())
        })
    }

    fn close<'a>(
        &'a self,
        id: &'a str,
        result: &'a str,
        price: &'a str,
        proxy: bool,
        engine_result: Option<&'a str>,
    ) -> BoxFuture<'a, Result<bool, StoreError>> {
        Box::pin(async move {
            let engine = engine_result.map(str::to_string);
            let client = self.client.lock().await;
            let updated = client
                .execute(
                    "UPDATE social_calls SET result = $2, resolve_price = $3, resolve_proxy = $4, engine_result = $5 WHERE id = $1 AND result IS NULL",
                    &[&id, &result, &price, &proxy, &engine],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(updated == 1)
        })
    }

    fn resolved<'a>(&'a self) -> BoxFuture<'a, Result<Vec<Call>, StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            let rows = client
                .query(
                    &format!(
                        "SELECT {CALL_COLUMNS} FROM social_calls WHERE result IS NOT NULL ORDER BY expires_at DESC LIMIT 100"
                    ),
                    &[],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(rows.iter().map(call_from_row).collect())
        })
    }

    fn by_address<'a>(
        &'a self,
        address: &'a str,
        status: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<Call>, StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            let sql = match status {
                "open" => format!(
                    "SELECT {CALL_COLUMNS} FROM social_calls WHERE address = $1 AND result IS NULL ORDER BY taken_at DESC LIMIT $2"
                ),
                "resolved" => format!(
                    "SELECT {CALL_COLUMNS} FROM social_calls WHERE address = $1 AND result IS NOT NULL ORDER BY expires_at DESC LIMIT $2"
                ),
                _ => format!(
                    "SELECT {CALL_COLUMNS} FROM social_calls WHERE address = $1 ORDER BY taken_at DESC LIMIT $2"
                ),
            };
            let rows = client
                .query(&sql, &[&address, &limit])
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(rows.iter().map(call_from_row).collect())
        })
    }

    fn push_token_of<'a>(
        &'a self,
        address: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            let row = client
                .query_opt(
                    "SELECT token FROM social_push_tokens WHERE address = $1",
                    &[&address],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(row.map(|r| r.get(0)))
        })
    }

    fn apply_push<'a>(&'a self, cmd: &'a PushCmd) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let mut client = self.client.lock().await;
            let tx = client
                .transaction()
                .await
                .map_err(|_| StoreError::Unavailable)?;
            tx.execute(
                "INSERT INTO social_nonces (nonce, address, exp) VALUES ($1, $2, $3)",
                &[&cmd.nonce, &cmd.address, &cmd.exp],
            )
            .await
            .map_err(|err| {
                if is_unique(&err) {
                    StoreError::Nonce
                } else {
                    StoreError::Unavailable
                }
            })?;
            let stored = match cmd.op.as_str() {
                "register" => tx
                    .execute(
                        "INSERT INTO social_push_tokens (address, token) VALUES ($1, $2) ON CONFLICT (address) DO UPDATE SET token = EXCLUDED.token",
                        &[&cmd.address, &cmd.token],
                    )
                    .await,
                "follow" => tx
                    .execute(
                        "INSERT INTO social_follows (address, asset) VALUES ($1, $2) ON CONFLICT DO NOTHING",
                        &[&cmd.address, &cmd.asset],
                    )
                    .await,
                "unfollow" => tx
                    .execute(
                        "DELETE FROM social_follows WHERE address = $1 AND asset = $2",
                        &[&cmd.address, &cmd.asset],
                    )
                    .await,
                _ => return Err(StoreError::Unavailable),
            };
            stored.map_err(|_| StoreError::Unavailable)?;
            tx.commit().await.map_err(|_| StoreError::Unavailable)?;
            Ok(())
        })
    }

    fn follows<'a>(&'a self) -> BoxFuture<'a, Result<Vec<Watch>, StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            let rows = client
                .query(
                    "SELECT f.asset, t.token FROM social_follows f LEFT JOIN social_push_tokens t ON t.address = f.address",
                    &[],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(rows
                .iter()
                .map(|row| Watch {
                    asset: row.get(0),
                    token: row.get(1),
                })
                .collect())
        })
    }

    fn signal_of<'a>(&'a self, asset: &'a str) -> BoxFuture<'a, Result<Option<String>, StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            let row = client
                .query_opt("SELECT side FROM social_signals WHERE asset = $1", &[&asset])
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(row.map(|row| row.get(0)))
        })
    }

    fn remember_signal<'a>(
        &'a self,
        asset: &'a str,
        side: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            client
                .execute(
                    "INSERT INTO social_signals (asset, side) VALUES ($1, $2) ON CONFLICT (asset) DO UPDATE SET side = EXCLUDED.side",
                    &[&asset, &side],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(())
        })
    }

    fn store_siws_nonce<'a>(
        &'a self,
        nonce: &'a str,
        payload_json: &'a str,
        expires_at: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            client
                .execute(
                    "INSERT INTO social_siws_nonces (nonce, payload, expires_at) VALUES ($1, $2, $3)",
                    &[&nonce, &payload_json, &expires_at],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(())
        })
    }

    fn consume_siws_nonce<'a>(
        &'a self,
        nonce: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            let row = client
                .query_opt(
                    "DELETE FROM social_siws_nonces WHERE nonce = $1 RETURNING payload",
                    &[&nonce],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(row.map(|r| r.get(0)))
        })
    }

    fn save_seeker_verified<'a>(
        &'a self,
        address: &'a str,
        mint_address: &'a str,
        verified_at: &'a str,
    ) -> BoxFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            client
                .execute(
                    "INSERT INTO social_seeker_verified (address, mint_address, verified_at) VALUES ($1, $2, $3) ON CONFLICT (address) DO UPDATE SET mint_address = EXCLUDED.mint_address, verified_at = EXCLUDED.verified_at",
                    &[&address, &mint_address, &verified_at],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(())
        })
    }

    fn seeker_verified_at<'a>(
        &'a self,
        address: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, StoreError>> {
        Box::pin(async move {
            let client = self.client.lock().await;
            let row = client
                .query_opt(
                    "SELECT verified_at FROM social_seeker_verified WHERE address = $1",
                    &[&address],
                )
                .await
                .map_err(|_| StoreError::Unavailable)?;
            Ok(row.map(|r| r.get(0)))
        })
    }
}

fn call_from_row(row: &tokio_postgres::Row) -> Call {
    Call {
        id: row.get(0),
        address: row.get(1),
        asset: row.get(2),
        side: row.get(3),
        price: row.get(4),
        at: row.get(5),
        expires_at: row.get(6),
        tx: row.get(7),
        memo: row.get(8),
        kind: row.get(9),
        result: row.get(10),
        resolve_price: row.get(11),
        resolve_proxy: row.get(12),
        engine_side: row.get(13),
        engine_result: row.get(14),
        horizon: row.get(15),
        band_pct: row.get(16),
    }
}

struct ScreenerSignals {
    cg: Cg,
}

impl Signals for ScreenerSignals {
    fn sides<'a>(&'a self) -> BoxFuture<'a, Option<HashMap<String, String>>> {
        Box::pin(async move {
            let built = crate::screener::build_screener(&self.cg, crate::screener::Universe::All, crate::tape::Timeframe::Day)
                .await
                .ok()?;
            let mut map = HashMap::new();
            for row in built.rows {
                let side = row.side.unwrap_or("wait");
                if matches!(side, "long" | "short" | "wait") {
                    map.insert(row.id, side.to_string());
                }
            }
            Some(map)
        })
    }
}

struct ExpoPush;

impl Push for ExpoPush {
    fn send<'a>(&'a self, token: &'a str, title: &'a str, body: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(10))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new());
            match client
                .post("https://exp.host/--/api/v2/push/send")
                .json(&json!({ "to": token, "title": title, "body": body }))
                .send()
                .await
            {
                Ok(response) => response.status().is_success(),
                Err(_) => false,
            }
        })
    }
}

#[cfg(test)]
struct QuietSignals;

#[cfg(test)]
impl Signals for QuietSignals {
    fn sides<'a>(&'a self) -> BoxFuture<'a, Option<HashMap<String, String>>> {
        Box::pin(async { Some(HashMap::new()) })
    }
}

#[cfg(test)]
struct QuietPush;

#[cfg(test)]
impl Push for QuietPush {
    fn send<'a>(&'a self, _token: &'a str, _title: &'a str, _body: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async { false })
    }
}

#[cfg(test)]
struct NoSgt;

#[cfg(test)]
impl crate::seeker::SgtLookup for NoSgt {
    fn mints_of<'a>(
        &'a self,
        _address: &'a str,
    ) -> BoxFuture<'a, Result<Vec<String>, crate::seeker::SgtError>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

fn is_unique(err: &tokio_postgres::Error) -> bool {
    err.code() == Some(&tokio_postgres::error::SqlState::UNIQUE_VIOLATION)
}

fn wants_tls(url: &str) -> bool {
    let mode = query_param(url, "sslmode").unwrap_or("");
    if mode == "disable" {
        return false;
    }
    if mode.is_empty() {
        let host = db_host(url);
        return host != "localhost" && host != "127.0.0.1" && host != "::1";
    }
    true
}

fn strip_query(url: &str) -> String {
    url.split('?').next().unwrap_or(url).to_string()
}

fn query_param<'a>(url: &'a str, name: &str) -> Option<&'a str> {
    let query = url.split_once('?')?.1;
    query.split('&').find_map(|part| {
        let (key, value) = part.split_once('=')?;
        (key == name).then_some(value)
    })
}

fn db_host(url: &str) -> String {
    let rest = url.split("://").nth(1).unwrap_or(url);
    let after_at = rest.rsplit('@').next().unwrap_or(rest);
    let hostport = after_at.split('/').next().unwrap_or(after_at);
    if let Some(host) = hostport.strip_prefix('[') {
        return host.split(']').next().unwrap_or("").to_string();
    }
    hostport.split(':').next().unwrap_or("").to_string()
}

fn db_error(err: &impl std::fmt::Display) -> String {
    let text = err.to_string();
    if text.contains('@') || text.contains("://") || text.to_ascii_lowercase().contains("password")
    {
        "database error".into()
    } else {
        text
    }
}

fn tls_connector() -> Result<tokio_postgres_rustls::MakeRustlsConnect, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        rustls::crypto::ring::default_provider()
            .install_default()
            .map_err(|_| "tls provider is unavailable".to_string())?;
    }
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(tokio_postgres_rustls::MakeRustlsConnect::new(config))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    #[derive(Default)]
    struct MemoryStore {
        inner: Mutex<MemoryInner>,
    }

    #[derive(Default)]
    struct MemoryInner {
        nonces: HashSet<String>,
        txs: HashSet<String>,
        calls: HashMap<String, Call>,
        tokens: HashMap<String, String>,
        follows: HashSet<(String, String)>,
        signals: HashMap<String, String>,
        siws_nonces: HashMap<String, String>,
        seeker_verified: HashMap<String, String>,
    }

    impl CallStore for MemoryStore {
        fn insert<'a>(
            &'a self,
            call: &'a Call,
            nonce: &'a str,
            _exp: i64,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if !guard.nonces.insert(nonce.to_string()) {
                    return Err(StoreError::Nonce);
                }
                if !guard.txs.insert(call.tx.clone()) {
                    guard.nonces.remove(nonce);
                    return Err(StoreError::Tx);
                }
                guard.calls.insert(call.id.clone(), call.clone());
                Ok(())
            })
        }

        fn get<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<Option<Call>, StoreError>> {
            Box::pin(async move {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                Ok(guard.calls.get(id).cloned())
            })
        }

        fn due<'a>(&'a self, now_iso: &'a str) -> BoxFuture<'a, Result<Vec<Call>, StoreError>> {
            Box::pin(async move {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                let mut due: Vec<Call> = guard
                    .calls
                    .values()
                    .filter(|call| call.result.is_none() && call.expires_at.as_str() <= now_iso)
                    .cloned()
                    .collect();
                due.sort_by(|a, b| a.expires_at.cmp(&b.expires_at));
                due.truncate(50);
                Ok(due)
            })
        }

        fn close<'a>(
            &'a self,
            id: &'a str,
            result: &'a str,
            price: &'a str,
            proxy: bool,
            engine_result: Option<&'a str>,
        ) -> BoxFuture<'a, Result<bool, StoreError>> {
            Box::pin(async move {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                let Some(call) = guard.calls.get_mut(id) else {
                    return Ok(false);
                };
                if call.result.is_some() {
                    return Ok(false);
                }
                call.result = Some(result.to_string());
                call.resolve_price = Some(price.to_string());
                call.resolve_proxy = proxy;
                call.engine_result = engine_result.map(str::to_string);
                Ok(true)
            })
        }

        fn resolved<'a>(&'a self) -> BoxFuture<'a, Result<Vec<Call>, StoreError>> {
            Box::pin(async move {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                let mut rows: Vec<Call> = guard
                    .calls
                    .values()
                    .filter(|call| call.result.is_some())
                    .cloned()
                    .collect();
                rows.sort_by(|a, b| b.expires_at.cmp(&a.expires_at));
                rows.truncate(100);
                Ok(rows)
            })
        }

        fn by_address<'a>(
            &'a self,
            address: &'a str,
            status: &'a str,
            limit: i64,
        ) -> BoxFuture<'a, Result<Vec<Call>, StoreError>> {
            Box::pin(async move {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                let mut rows: Vec<Call> = guard
                    .calls
                    .values()
                    .filter(|call| {
                        call.address == address
                            && match status {
                                "open" => call.result.is_none(),
                                "resolved" => call.result.is_some(),
                                _ => true,
                            }
                    })
                    .cloned()
                    .collect();
                rows.sort_by(|a, b| match status {
                    "resolved" => b.expires_at.cmp(&a.expires_at),
                    _ => b.at.cmp(&a.at),
                });
                rows.truncate(limit.max(0) as usize);
                Ok(rows)
            })
        }

        fn push_token_of<'a>(
            &'a self,
            address: &'a str,
        ) -> BoxFuture<'a, Result<Option<String>, StoreError>> {
            Box::pin(async move {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                Ok(guard.tokens.get(address).cloned())
            })
        }

        fn apply_push<'a>(&'a self, cmd: &'a PushCmd) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if !guard.nonces.insert(cmd.nonce.clone()) {
                    return Err(StoreError::Nonce);
                }
                match cmd.op.as_str() {
                    "register" => {
                        guard.tokens.insert(cmd.address.clone(), cmd.token.clone());
                    }
                    "follow" => {
                        guard.follows.insert((cmd.address.clone(), cmd.asset.clone()));
                    }
                    "unfollow" => {
                        guard.follows.remove(&(cmd.address.clone(), cmd.asset.clone()));
                    }
                    _ => return Err(StoreError::Unavailable),
                }
                Ok(())
            })
        }

        fn follows<'a>(&'a self) -> BoxFuture<'a, Result<Vec<Watch>, StoreError>> {
            Box::pin(async move {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                Ok(guard
                    .follows
                    .iter()
                    .map(|(address, asset)| Watch {
                        asset: asset.clone(),
                        token: guard.tokens.get(address).cloned(),
                    })
                    .collect())
            })
        }

        fn signal_of<'a>(
            &'a self,
            asset: &'a str,
        ) -> BoxFuture<'a, Result<Option<String>, StoreError>> {
            Box::pin(async move {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                Ok(guard.signals.get(asset).cloned())
            })
        }

        fn remember_signal<'a>(
            &'a self,
            asset: &'a str,
            side: &'a str,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.signals.insert(asset.to_string(), side.to_string());
                Ok(())
            })
        }

        fn store_siws_nonce<'a>(
            &'a self,
            nonce: &'a str,
            payload_json: &'a str,
            _expires_at: &'a str,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard
                    .siws_nonces
                    .insert(nonce.to_string(), payload_json.to_string());
                Ok(())
            })
        }

        fn consume_siws_nonce<'a>(
            &'a self,
            nonce: &'a str,
        ) -> BoxFuture<'a, Result<Option<String>, StoreError>> {
            Box::pin(async move {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                Ok(guard.siws_nonces.remove(nonce))
            })
        }

        fn save_seeker_verified<'a>(
            &'a self,
            address: &'a str,
            _mint_address: &'a str,
            verified_at: &'a str,
        ) -> BoxFuture<'a, Result<(), StoreError>> {
            Box::pin(async move {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard
                    .seeker_verified
                    .insert(address.to_string(), verified_at.to_string());
                Ok(())
            })
        }

        fn seeker_verified_at<'a>(
            &'a self,
            address: &'a str,
        ) -> BoxFuture<'a, Result<Option<String>, StoreError>> {
            Box::pin(async move {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                Ok(guard.seeker_verified.get(address).cloned())
            })
        }
    }

    struct ScriptChain {
        inner: Mutex<Script>,
    }

    struct Script {
        found: bool,
        failed: bool,
        memo_only: bool,
        memo: Option<String>,
        fee_payer: String,
    }

    impl Chain for ScriptChain {
        fn lookup<'a>(&'a self, _signature: &'a str) -> BoxFuture<'a, Result<ChainTx, ChainFail>> {
            Box::pin(async move {
                let script = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if !script.found {
                    return Err(ChainFail::NotFound);
                }
                Ok(ChainTx {
                    failed: script.failed,
                    memo_only: script.memo_only,
                    memo: script.memo.clone(),
                    fee_payer: Some(script.fee_payer.clone()),
                })
            })
        }
    }

    struct NoQuotes;

    impl Quotes for NoQuotes {
        fn at<'a>(
            &'a self,
            _asset: &'a str,
            _kind: &'a str,
            _at_ms: i64,
        ) -> BoxFuture<'a, Option<resolve::Quote>> {
            Box::pin(async move { None })
        }
    }

    fn wallet() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    fn address_of(kp: &SigningKey) -> String {
        bs58::encode(kp.verifying_key().to_bytes()).into_string()
    }

    fn fixed_now() -> Timestamp {
        "2026-12-05T18:00:00Z".parse().unwrap()
    }

    fn social(max_hits: u32, script: Script) -> Arc<Social> {
        let now = fixed_now();
        Arc::new(Social {
            store: Arc::new(MemoryStore::default()),
            chain: Arc::new(ScriptChain {
                inner: Mutex::new(script),
            }),
            quotes: Arc::new(NoQuotes),
            signals: Arc::new(QuietSignals),
            pusher: Arc::new(QuietPush),
            sgt: Arc::new(NoSgt),
            limiter: Mutex::new(Limiter::new()),
            now: Arc::new(move || now),
            max_hits,
        })
    }

    struct Running {
        base: String,
        task: tokio::task::JoinHandle<()>,
    }

    impl Drop for Running {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn serve(state: Arc<Social>) -> Running {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                router(state).into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        Running {
            base: format!("http://{addr}"),
            task,
        }
    }

    fn good_script(payer: &str, memo: &str) -> Script {
        Script {
            found: true,
            failed: false,
            memo_only: true,
            memo: Some(memo.to_string()),
            fee_payer: payer.to_string(),
        }
    }

    fn payload(tx: &str, nonce: &str, exp: i64) -> Value {
        json!({
            "v": 1,
            "nonce": nonce,
            "exp": exp,
            "asset": "bitcoin",
            "side": "long",
            "price": 106.2,
            "at": "2026-12-05T18:00:00.000Z",
            "expiresAt": "2026-12-05T19:00:00.000Z",
            "tx": tx,
        })
    }

    fn signed(kp: &SigningKey, payload: &Value) -> Value {
        let message = canon::canonical_string(payload);
        let sig = kp.sign(message.as_bytes());
        json!({
            "address": address_of(kp),
            "signature": bs58::encode(sig.to_bytes()).into_string(),
            "payload": payload,
        })
    }

    fn tx_sig(seed: u8) -> String {
        bs58::encode([seed; 64]).into_string()
    }

    async fn post(base: &str, body: &Value) -> (StatusCode, Value) {
        let client = reqwest::Client::new();
        let response = client
            .post(format!("{base}/calls"))
            .json(body)
            .send()
            .await
            .unwrap();
        let status = response.status();
        let json = response.json().await.unwrap_or(Value::Null);
        (status, json)
    }

    #[test]
    fn call_terms_hash_matches_the_mobile_vector() {
        let terms = json!({
            "asset": "bitcoin",
            "side": "long",
            "price": 106.2,
            "at": "2026-12-05T18:00:00.000Z",
            "expiresAt": "2026-12-05T19:00:00.000Z"
        });
        let canonical = r#"{"asset":"bitcoin","at":"2026-12-05T18:00:00.000Z","expiresAt":"2026-12-05T19:00:00.000Z","price":106.2,"side":"long"}"#;
        assert_eq!(canon::canonical_string(&terms), canonical);
        let hash = "9c80662957cbbfad11ee5e41c82e284a5941e78806a365f1aeab9d3ffc2573e0";
        assert_eq!(canon::hash_value(&terms), hash);
        assert_eq!(memo_for(hash), format!("247macro:v1:{hash}"));
        let push = json!({
            "asset": "",
            "exp": 1764950700_i64,
            "nonce": "0123456789abcdef0123456789abcdef",
            "op": "register",
            "token": "ExponentPushToken[abcdefgh]",
            "v": 1
        });
        assert_eq!(
            canon::canonical_string(&push),
            r#"{"asset":"","exp":1764950700,"nonce":"0123456789abcdef0123456789abcdef","op":"register","token":"ExponentPushToken[abcdefgh]","v":1}"#
        );
        let payload = json!({
            "v": 1,
            "nonce": "0123456789abcdef0123456789abcdef",
            "exp": 1764950700_i64,
            "asset": "bitcoin",
            "side": "wait",
            "price": 1.5,
            "at": "2026-12-05T18:00:00.000Z",
            "expiresAt": "2026-12-05T19:00:00.000Z",
            "tx": "sig",
        });
        assert_eq!(
            canon::canonical_string(&payload),
            r#"{"asset":"bitcoin","at":"2026-12-05T18:00:00.000Z","exp":1764950700,"expiresAt":"2026-12-05T19:00:00.000Z","nonce":"0123456789abcdef0123456789abcdef","price":1.5,"side":"wait","tx":"sig","v":1}"#
        );
    }

    #[test]
    fn devnet_rpc_rejects_mainnet_and_plain_http() {
        assert!(assert_devnet_rpc("https://api.devnet.solana.com").is_ok());
        assert!(assert_devnet_rpc("http://127.0.0.1:8899").is_ok());
        assert!(assert_devnet_rpc("https://api.mainnet-beta.solana.com").is_err());
        assert!(assert_devnet_rpc("https://api.devnet.solana.com/mainnet").is_err());
        assert!(assert_devnet_rpc("http://example.com").is_err());
        assert!(assert_devnet_rpc("https://rpc.example.com").is_err());
    }

    #[test]
    fn database_url_tls_follows_sslmode_and_host() {
        assert!(!wants_tls("postgres://localhost/longtail"));
        assert!(!wants_tls(
            "postgres://user:secret@127.0.0.1:5432/longtail?sslmode=disable"
        ));
        assert!(wants_tls(
            "postgres://db.example:5432/longtail?sslmode=require"
        ));
        assert_eq!(
            strip_query("postgres://db.example/longtail?sslmode=require"),
            "postgres://db.example/longtail"
        );
        assert_eq!(
            db_host("postgres://user:secret@db.example:5432/longtail"),
            "db.example"
        );
        assert_eq!(
            db_error(&"postgres://user:secret@host/db"),
            "database error"
        );
    }

    #[test]
    fn rate_limit_is_per_key_and_the_window_expires() {
        let mut lim = Limiter::new();
        let t0 = Instant::now();
        let window = Duration::from_secs(60);
        assert!(lim.allow("addr:a", t0, 2, window));
        assert!(lim.allow("addr:a", t0 + Duration::from_secs(1), 2, window));
        assert!(!lim.allow("addr:a", t0 + Duration::from_secs(2), 2, window));
        assert!(lim.allow("addr:b", t0, 2, window));
        assert!(lim.allow("ip:1", t0, 2, window));
        assert!(lim.allow("ip:1", t0, 2, window));
        assert!(!lim.allow("ip:1", t0, 2, window));
        assert!(lim.allow("addr:a", t0 + Duration::from_secs(61), 2, window));
    }

    #[test]
    fn inspect_reads_a_memo_and_rejects_a_transfer() {
        let memo = json!({
            "meta": { "err": null },
            "transaction": {
                "message": {
                    "accountKeys": [{ "pubkey": "Wallet", "signer": true, "writable": true }],
                    "instructions": [{ "programId": solana::MEMO_PROGRAM, "parsed": "247macro:v1:abc" }]
                }
            }
        });
        let got = inspect(&memo);
        assert_eq!(got.memo.as_deref(), Some("247macro:v1:abc"));
        assert!(got.memo_only);
        assert!(!got.failed);
        assert_eq!(got.fee_payer.as_deref(), Some("Wallet"));

        let transfer = json!({
            "meta": { "err": null },
            "transaction": {
                "message": {
                    "accountKeys": [{ "pubkey": "Wallet", "signer": true }],
                    "instructions": [
                        { "programId": "11111111111111111111111111111111", "parsed": { "type": "transfer" } },
                        { "programId": solana::MEMO_PROGRAM, "parsed": "247macro:v1:abc" }
                    ]
                }
            }
        });
        assert!(!inspect(&transfer).memo_only);

        let failed = json!({
            "meta": { "err": { "InstructionError": [0, "Custom"] } },
            "transaction": memo["transaction"].clone()
        });
        assert!(inspect(&failed).failed);
    }

    #[tokio::test]
    async fn a_valid_signature_is_stored_and_get_returns_it() {
        let kp = wallet();
        let tx = tx_sig(9);
        let body_payload = payload(&tx, "nonce0123456789abcd", fixed_now().as_second() + 300);
        let memo = memo_for(&canon::hash_value(
            &check_payload(&body_payload, fixed_now(), false).unwrap().terms,
        ));
        let running = serve(social(10, good_script(&address_of(&kp), &memo))).await;
        let (status, created) = post(&running.base, &signed(&kp, &body_payload)).await;
        assert_eq!(status, StatusCode::CREATED, "{created}");
        assert_eq!(created["call"]["asset"], "bitcoin");
        assert_eq!(created["call"]["side"], "long");
        assert_eq!(created["call"]["price"], json!(106.2));
        assert_eq!(created["call"]["at"], "2026-12-05T18:00:00.000Z");
        assert_eq!(created["call"]["expiresAt"], "2026-12-05T19:00:00.000Z");
        assert_eq!(created["call"]["cluster"], "devnet");
        assert_eq!(created["call"]["paper"], json!(true));
        assert!(created["call"]["result"].is_null());
        assert!(created["call"]["resolvePrice"].is_null());
        assert_eq!(created["call"]["resolveProxy"], json!(false));
        assert_eq!(created["call"]["kind"], "crypto");
        assert_eq!(created["call"]["memo"], memo);
        let id = created["call"]["id"].as_str().unwrap();
        let client = reqwest::Client::new();
        let fetched = client
            .get(format!("{}/calls/{id}", running.base))
            .send()
            .await
            .unwrap();
        assert_eq!(fetched.status(), 200);
        let fetched: Value = fetched.json().await.unwrap();
        assert_eq!(fetched["price"], json!(106.2));
        assert_eq!(fetched["expiresAt"], "2026-12-05T19:00:00.000Z");
        assert_eq!(fetched["tx"], tx);
    }

    #[tokio::test]
    async fn an_invalid_signature_is_rejected() {
        let kp = wallet();
        let tx = tx_sig(3);
        let body_payload = payload(&tx, "nonce0123456789abcd", fixed_now().as_second() + 300);
        let mut body = signed(&kp, &body_payload);
        let other = SigningKey::from_bytes(&[8u8; 32]);
        body["signature"] = json!(bs58::encode(other.sign(b"nope").to_bytes()).into_string());
        let running = serve(social(
            10,
            good_script(&address_of(&kp), "247macro:v1:unused"),
        ))
        .await;
        let (status, json) = post(&running.base, &body).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(json["message"], "The signature does not match this wallet.");
    }

    #[tokio::test]
    async fn a_reused_nonce_is_rejected() {
        let kp = wallet();
        let exp = fixed_now().as_second() + 300;
        let first = payload(&tx_sig(4), "sameNonce0123456789", exp);
        let second = payload(&tx_sig(5), "sameNonce0123456789", exp);
        let memo = memo_for(&canon::hash_value(
            &check_payload(&first, fixed_now(), false).unwrap().terms,
        ));
        let running = serve(social(10, good_script(&address_of(&kp), &memo))).await;
        let (status, _) = post(&running.base, &signed(&kp, &first)).await;
        assert_eq!(status, StatusCode::CREATED);
        let (status, json) = post(&running.base, &signed(&kp, &second)).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(json["message"], "That nonce was already used.");
    }

    #[tokio::test]
    async fn an_expired_payload_is_rejected() {
        let kp = wallet();
        let body_payload = payload(
            &tx_sig(6),
            "nonce0123456789abcd",
            fixed_now().as_second() - 1,
        );
        let running = serve(social(
            10,
            good_script(&address_of(&kp), "247macro:v1:unused"),
        ))
        .await;
        let (status, json) = post(&running.base, &signed(&kp, &body_payload)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["message"], "The payload has expired.");
    }

    #[tokio::test]
    async fn a_missing_memo_is_rejected() {
        let kp = wallet();
        let body_payload = payload(
            &tx_sig(7),
            "nonce0123456789abcd",
            fixed_now().as_second() + 300,
        );
        let mut script = good_script(&address_of(&kp), "247macro:v1:unused");
        script.memo = None;
        let running = serve(social(10, script)).await;
        let (status, json) = post(&running.base, &signed(&kp, &body_payload)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["message"], "The memo is missing.");
    }

    #[tokio::test]
    async fn a_memo_with_a_different_hash_is_rejected() {
        let kp = wallet();
        let body_payload = payload(
            &tx_sig(8),
            "nonce0123456789abcd",
            fixed_now().as_second() + 300,
        );
        let running = serve(social(
            10,
            good_script(&address_of(&kp), "247macro:v1:not-the-hash"),
        ))
        .await;
        let (status, json) = post(&running.base, &signed(&kp, &body_payload)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(json["message"], "The memo hash does not match this call.");
    }

    #[tokio::test]
    async fn a_transaction_that_moves_funds_is_rejected() {
        let kp = wallet();
        let body_payload = payload(
            &tx_sig(2),
            "nonce0123456789abcd",
            fixed_now().as_second() + 300,
        );
        let memo = memo_for(&canon::hash_value(
            &check_payload(&body_payload, fixed_now(), false).unwrap().terms,
        ));
        let mut script = good_script(&address_of(&kp), &memo);
        script.memo_only = false;
        let running = serve(social(10, script)).await;
        let (status, json) = post(&running.base, &signed(&kp, &body_payload)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            json["message"],
            "The transaction moves funds. A paper call is a memo only."
        );
    }

    #[tokio::test]
    async fn the_rate_limit_rejects_the_third_call() {
        let kp = wallet();
        let exp = fixed_now().as_second() + 300;
        let first = payload(&tx_sig(11), "nonce0123456789aaa1", exp);
        let memo = memo_for(&canon::hash_value(
            &check_payload(&first, fixed_now(), false).unwrap().terms,
        ));
        let running = serve(social(2, good_script(&address_of(&kp), &memo))).await;
        assert_eq!(
            post(&running.base, &signed(&kp, &first)).await.0,
            StatusCode::CREATED
        );
        let second = payload(&tx_sig(12), "nonce0123456789aaa2", exp);
        assert_eq!(
            post(&running.base, &signed(&kp, &second)).await.0,
            StatusCode::CREATED
        );
        let third = payload(&tx_sig(13), "nonce0123456789aaa3", exp);
        let (status, json) = post(&running.base, &signed(&kp, &third)).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(json["message"], "Too many requests.");
    }

    #[tokio::test]
    async fn the_wrong_method_and_an_oversized_body_are_rejected() {
        let running = serve(social(10, good_script("nobody", "247macro:v1:unused"))).await;
        let client = reqwest::Client::new();
        let put_calls = client
            .put(format!("{}/calls", running.base))
            .send()
            .await
            .unwrap();
        assert_eq!(put_calls.status(), 405);
        let get_calls_no_addr = client
            .get(format!("{}/calls", running.base))
            .send()
            .await
            .unwrap();
        assert_eq!(get_calls_no_addr.status(), 400);
        let post_id = client
            .post(format!("{}/calls/{}", running.base, "ab".repeat(16)))
            .send()
            .await
            .unwrap();
        assert_eq!(post_id.status(), 405);
        let big = format!("{{\"pad\":\"{}\"}}", "x".repeat(BODY_LIMIT));
        let oversized = client
            .post(format!("{}/calls", running.base))
            .header("content-type", "application/json")
            .body(big)
            .send()
            .await
            .unwrap();
        assert_eq!(oversized.status(), 413);
    }

    #[test]
    fn kind_is_crypto_or_rwa_and_stays_out_of_the_memo() {
        let now = fixed_now();
        let mut body = payload(&tx_sig(1), "0123456789abcdef", now.as_second() + 60);
        let checked = check_payload(&body, now, false).unwrap();
        assert_eq!(checked.kind, "crypto");
        let hash = canon::hash_value(&checked.terms);
        body["kind"] = json!("rwa");
        let rwa = check_payload(&body, now, false).unwrap();
        assert_eq!(rwa.kind, "rwa");
        assert_eq!(canon::hash_value(&rwa.terms), hash);
        body["engine"] = json!("short");
        let with_engine = check_payload(&body, now, false).unwrap();
        assert_eq!(with_engine.engine.as_deref(), Some("short"));
        assert_eq!(canon::hash_value(&with_engine.terms), hash);
        body["kind"] = json!("stock");
        assert!(check_payload(&body, now, false).is_err());
    }

    fn paper(id: &str, asset: &str, kind: &str, side: &str, price: &str, expires_at: &str) -> Call {
        Call {
            id: id.into(),
            address: "addr".into(),
            asset: asset.into(),
            side: side.into(),
            price: price.into(),
            at: "2026-12-05T18:00:00.000Z".into(),
            expires_at: expires_at.into(),
            tx: id.into(),
            memo: "247macro:v1:abc".into(),
            kind: kind.into(),
            result: None,
            resolve_price: None,
            resolve_proxy: false,
            engine_side: None,
            engine_result: None,
            horizon: "1h".into(),
            band_pct: None,
        }
    }

    #[tokio::test]
    async fn expired_calls_close_from_coingecko_fixtures() {
        use crate::cg::CgError;

        let expiry = "2026-12-05T19:00:00.000Z";
        let at_ms = expiry.parse::<Timestamp>().unwrap().as_millisecond();
        let now = "2026-12-05T19:30:00Z".parse::<Timestamp>().unwrap();
        let mut responses: HashMap<String, Result<Arc<Value>, CgError>> = HashMap::new();
        for (asset, price) in [
            ("btc", 110.0),
            ("eth", 110.0),
            ("eq", 100.0),
            ("hold", 40.0),
            ("zero", 0.0),
        ] {
            let path = resolve::chart_path(asset, "crypto").unwrap();
            responses.insert(path, Ok(Arc::new(json!({ "prices": [[at_ms, price]] }))));
        }
        let nvda = resolve::chart_path("nvda", "rwa").unwrap();
        responses.insert(
            nvda,
            Ok(Arc::new(json!({
                "prices": [[at_ms, 999.0]],
                "tokenized_prices": [[at_ms, 106.2]],
            }))),
        );
        let state = Arc::new(Social {
            store: Arc::new(MemoryStore::default()),
            chain: Arc::new(ScriptChain {
                inner: Mutex::new(Script {
                    found: false,
                    failed: false,
                    memo_only: true,
                    memo: None,
                    fee_payer: String::new(),
                }),
            }),
            quotes: Arc::new(CgQuotes {
                cg: Cg::replay(responses, at_ms, "https://pro-api.coingecko.com/api/v3"),
            }),
            signals: Arc::new(QuietSignals),
            pusher: Arc::new(QuietPush),
            sgt: Arc::new(NoSgt),
            limiter: Mutex::new(Limiter::new()),
            now: Arc::new(move || now),
            max_hits: 30,
        });
        let later = "2026-12-05T20:30:00.000Z";
        let mut btc_call = paper("btc", "btc", "crypto", "long", "100", expiry);
        btc_call.engine_side = Some("short".into());
        let rows = [
            btc_call,
            paper("eth", "eth", "crypto", "short", "100", expiry),
            paper("eq", "eq", "crypto", "long", "100", expiry),
            paper("hold", "hold", "crypto", "wait", "50", expiry),
            paper("nvda", "nvda", "rwa", "long", "100", expiry),
            paper("later", "later", "crypto", "long", "100", later),
            paper("gone", "gone", "crypto", "long", "100", expiry),
            paper("zero", "zero", "crypto", "long", "100", expiry),
        ];
        for call in &rows {
            state
                .store
                .insert(call, &format!("n{}", call.id), 0)
                .await
                .unwrap();
        }
        assert_eq!(state.resolve_due().await.unwrap(), 5);

        let btc = state.store.get("btc").await.unwrap().unwrap();
        assert_eq!(btc.result.as_deref(), Some("win"));
        assert_eq!(btc.resolve_price.as_deref(), Some("110"));
        assert_eq!(btc.engine_result.as_deref(), Some("loss"));
        assert!(!btc.resolve_proxy);
        let eth = state.store.get("eth").await.unwrap().unwrap();
        assert_eq!(eth.result.as_deref(), Some("loss"));
        assert_eq!(eth.resolve_price.as_deref(), Some("110"));
        let eq = state.store.get("eq").await.unwrap().unwrap();
        assert_eq!(eq.result.as_deref(), Some("flat"));
        assert_eq!(eq.resolve_price.as_deref(), Some("100"));
        let hold = state.store.get("hold").await.unwrap().unwrap();
        assert_eq!(hold.result.as_deref(), Some("flat"));
        assert_eq!(hold.resolve_price.as_deref(), Some("40"));
        let nvda = state.store.get("nvda").await.unwrap().unwrap();
        assert_eq!(nvda.result.as_deref(), Some("win"));
        assert_eq!(nvda.resolve_price.as_deref(), Some("106.2"));
        assert!(nvda.resolve_proxy);
        for id in ["later", "gone", "zero"] {
            let call = state.store.get(id).await.unwrap().unwrap();
            assert_eq!(call.result, None, "{id}");
            assert_eq!(call.resolve_price, None, "{id}");
        }
        assert_eq!(state.resolve_due().await.unwrap(), 0);
    }

    #[tokio::test]
    async fn feed_and_leaderboard_publish_only_resolved_calls() {
        let state = social(10, good_script("nobody", "247macro:v1:unused"));
        let open = paper(
            "cccccccccccccccccccccccccccccccc",
            "bitcoin",
            "crypto",
            "long",
            "1",
            "2026-12-05T19:00:00.000Z",
        );
        let mut won = paper(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "bitcoin",
            "crypto",
            "long",
            "1",
            "2026-12-05T19:00:00.000Z",
        );
        won.address = "auditor".into();
        won.result = Some("win".into());
        won.engine_result = Some("win".into());
        let mut missed = paper(
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "ethereum",
            "crypto",
            "short",
            "1",
            "2026-12-05T18:00:00.000Z",
        );
        missed.address = "auditor".into();
        missed.result = Some("loss".into());
        state.store.insert(&open, "nonceopenopenopen1", 1).await.unwrap();
        state.store.insert(&won, "noncewonwonwonwon1", 1).await.unwrap();
        state
            .store
            .insert(&missed, "noncemissedmissed1", 1)
            .await
            .unwrap();
        let running = serve(state).await;
        let client = reqwest::Client::new();
        let feed: Value = client
            .get(format!("{}/feed", running.base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let calls = feed["calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(calls.iter().all(|call| !call["result"].is_null()));
        assert!(calls.iter().all(|call| call["id"] != "cccccccccccccccccccccccccccccccc"));
        let board: Value = client
            .get(format!("{}/leaderboard", running.base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(board["engine"]["n"], 1);
        assert_eq!(board["engine"]["hitRate"], json!(1.0));
        assert_eq!(board["auditors"].as_array().unwrap().len(), 1);
        assert_eq!(board["auditors"][0]["address"], "auditor");
        assert_eq!(board["auditors"][0]["n"], 2);
        assert_eq!(board["auditors"][0]["hitRate"], json!(0.5));
        let post_feed = client
            .post(format!("{}/feed", running.base))
            .send()
            .await
            .unwrap();
        assert_eq!(post_feed.status(), 405);
    }

    struct ScriptSignals {
        sides: Mutex<HashMap<String, String>>,
    }

    impl Signals for ScriptSignals {
        fn sides<'a>(&'a self) -> BoxFuture<'a, Option<HashMap<String, String>>> {
            Box::pin(async move {
                let guard = self.sides.lock().unwrap_or_else(|err| err.into_inner());
                Some(guard.clone())
            })
        }
    }

    struct RecordingPush {
        sent: Mutex<Vec<(String, String)>>,
    }

    impl Push for RecordingPush {
        fn send<'a>(
            &'a self,
            _token: &'a str,
            title: &'a str,
            body: &'a str,
        ) -> BoxFuture<'a, bool> {
            Box::pin(async move {
                let mut guard = self.sent.lock().unwrap_or_else(|err| err.into_inner());
                guard.push((title.to_string(), body.to_string()));
                true
            })
        }
    }

    fn push_body(op: &str, asset: &str, token: &str, nonce: &str, exp: i64) -> Value {
        json!({
            "v": 1,
            "op": op,
            "nonce": nonce,
            "exp": exp,
            "asset": asset,
            "token": token,
        })
    }

    #[tokio::test]
    async fn push_token_uses_the_wallet_signature_and_only_leaves_wait() {
        let kp = wallet();
        let exp = fixed_now().as_second() + 300;
        let signals = Arc::new(ScriptSignals {
            sides: Mutex::new(HashMap::from([("bitcoin".into(), "wait".into())])),
        });
        let pushes = Arc::new(RecordingPush {
            sent: Mutex::new(Vec::new()),
        });
        let now = fixed_now();
        let state = Arc::new(Social {
            store: Arc::new(MemoryStore::default()),
            chain: Arc::new(ScriptChain {
                inner: Mutex::new(good_script(&address_of(&kp), "247macro:v1:unused")),
            }),
            quotes: Arc::new(NoQuotes),
            signals: signals.clone(),
            pusher: pushes.clone(),
            sgt: Arc::new(NoSgt),
            limiter: Mutex::new(Limiter::new()),
            now: Arc::new(move || now),
            max_hits: 10,
        });
        let running = serve(state.clone()).await;
        let client = reqwest::Client::new();
        let token = "ExponentPushToken[abcdefgh]";
        let register = push_body("register", "", token, "noncepushregister01", exp);
        let (status, _) = {
            let response = client
                .post(format!("{}/push-token", running.base))
                .json(&signed(&kp, &register))
                .send()
                .await
                .unwrap();
            (response.status(), ())
        };
        assert_eq!(status, StatusCode::CREATED);
        let follow = push_body("follow", "bitcoin", "", "noncepushfollow0001", exp);
        let followed = client
            .post(format!("{}/push-token", running.base))
            .json(&signed(&kp, &follow))
            .send()
            .await
            .unwrap();
        assert_eq!(followed.status(), StatusCode::CREATED);

        let mut bad = signed(&kp, &push_body("follow", "bitcoin", "", "noncepushfollow0002", exp));
        bad["signature"] = json!(bs58::encode([3u8; 64]).into_string());
        let rejected = client
            .post(format!("{}/push-token", running.base))
            .json(&bad)
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED);

        let expired = signed(
            &kp,
            &push_body("follow", "ethereum", "", "noncepushexpired001", now.as_second() - 1),
        );
        let expired = client
            .post(format!("{}/push-token", running.base))
            .json(&expired)
            .send()
            .await
            .unwrap();
        assert_eq!(expired.status(), StatusCode::BAD_REQUEST);

        let again = client
            .post(format!("{}/push-token", running.base))
            .json(&signed(&kp, &register))
            .send()
            .await
            .unwrap();
        assert_eq!(again.status(), StatusCode::CONFLICT);

        assert_eq!(state.notify_shifts().await.unwrap(), 0);
        assert!(pushes.sent.lock().unwrap().is_empty());
        signals
            .sides
            .lock()
            .unwrap()
            .insert("bitcoin".into(), "long".into());
        assert_eq!(state.notify_shifts().await.unwrap(), 1);
        let sent = pushes.sent.lock().unwrap().clone();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].0.contains("bitcoin"));
        assert!(sent[0].1.contains("bitcoin"));
        assert!(sent[0].1.contains("LONG"));
        assert!(!sent[0].1.contains('$'));
        assert!(!sent[0].1.contains('%'));
        assert_eq!(state.notify_shifts().await.unwrap(), 0);

        signals
            .sides
            .lock()
            .unwrap()
            .insert("bitcoin".into(), "wait".into());
        assert_eq!(state.notify_shifts().await.unwrap(), 0);
        let unfollow = push_body("unfollow", "bitcoin", "", "noncepushunfollow01", exp);
        let unfollowed = client
            .post(format!("{}/push-token", running.base))
            .json(&signed(&kp, &unfollow))
            .send()
            .await
            .unwrap();
        assert_eq!(unfollowed.status(), StatusCode::CREATED);
        signals
            .sides
            .lock()
            .unwrap()
            .insert("bitcoin".into(), "short".into());
        assert_eq!(state.notify_shifts().await.unwrap(), 0);

        let get_push = client
            .get(format!("{}/push-token", running.base))
            .send()
            .await
            .unwrap();
        assert_eq!(get_push.status(), 405);
    }

    #[test]
    fn horizons_validate_exact_expiry_and_reject_mismatches() {
        let now = fixed_now();
        let exp = now.as_second() + 300;
        for (horizon, expires_at) in [
            ("15m", "2026-12-05T18:15:00.000Z"),
            ("1h", "2026-12-05T19:00:00.000Z"),
            ("4h", "2026-12-05T22:00:00.000Z"),
            ("24h", "2026-12-06T18:00:00.000Z"),
        ] {
            let body = json!({
                "v": 1,
                "nonce": "0123456789abcdef0123456789abcdef",
                "exp": exp,
                "asset": "bitcoin",
                "side": "long",
                "horizon": horizon,
                "price": 100.0,
                "at": "2026-12-05T18:00:00.000Z",
                "expiresAt": expires_at,
                "tx": tx_sig(1),
            });
            let checked = check_payload(&body, now, false).unwrap();
            assert_eq!(checked.horizon, horizon);
        }
        let wrong_delta = json!({
            "v": 1,
            "nonce": "0123456789abcdef0123456789abcdef",
            "exp": exp,
            "asset": "bitcoin",
            "side": "long",
            "horizon": "15m",
            "price": 100.0,
            "at": "2026-12-05T18:00:00.000Z",
            "expiresAt": "2026-12-05T18:10:00.000Z",
            "tx": tx_sig(1),
        });
        assert!(check_payload(&wrong_delta, now, false).is_err());
        let bad_horizon = json!({
            "v": 1,
            "nonce": "0123456789abcdef0123456789abcdef",
            "exp": exp,
            "asset": "bitcoin",
            "side": "long",
            "horizon": "30m",
            "price": 100.0,
            "at": "2026-12-05T18:00:00.000Z",
            "expiresAt": "2026-12-05T18:30:00.000Z",
            "tx": tx_sig(1),
        });
        assert!(check_payload(&bad_horizon, now, false).is_err());
    }

    #[tokio::test]
    async fn range_calls_hash_band_pct_and_resolve_inside_or_outside_band() {
        use crate::cg::CgError;

        let kp = wallet();
        let now = fixed_now();
        let exp = now.as_second() + 300;

        // "wait" is rejected on new POST /calls.
        let mut wait_payload = payload(&tx_sig(21), "noncewait0123456789", exp);
        wait_payload["side"] = json!("wait");
        assert!(check_payload(&wait_payload, now, false).is_err());

        // "range" without bandPct or below 0.35% is rejected.
        let mut no_band = payload(&tx_sig(22), "noncenoband01234567", exp);
        no_band["side"] = json!("range");
        assert!(check_payload(&no_band, now, false).is_err());
        no_band["bandPct"] = json!(0.002);
        assert!(check_payload(&no_band, now, false).is_err());

        // Valid 15m range call with bandPct = 0.008 (0.8%).
        let range_payload = json!({
            "v": 1,
            "nonce": "noncerange0123456789",
            "exp": exp,
            "asset": "bitcoin",
            "side": "range",
            "bandPct": 0.008,
            "horizon": "15m",
            "price": 100.0,
            "at": "2026-12-05T18:00:00.000Z",
            "expiresAt": "2026-12-05T18:15:00.000Z",
            "tx": tx_sig(23),
        });
        let checked = check_payload(&range_payload, now, false).unwrap();
        assert_eq!(checked.band_pct, Some(0.008));
        assert_eq!(checked.horizon, "15m");
        assert_eq!(checked.terms["bandPct"], json!(0.008));
        let memo = memo_for(&canon::hash_value(&checked.terms));

        let expiry = "2026-12-05T18:15:00.000Z";
        let at_ms = expiry.parse::<Timestamp>().unwrap().as_millisecond();
        let resolve_now = "2026-12-05T18:20:00Z".parse::<Timestamp>().unwrap();
        let mut responses: HashMap<String, Result<Arc<Value>, CgError>> = HashMap::new();
        responses.insert(
            resolve::chart_path("bitcoin", "crypto").unwrap(),
            Ok(Arc::new(json!({ "prices": [[at_ms, 100.5]] }))),
        );
        responses.insert(
            resolve::chart_path("solana", "crypto").unwrap(),
            Ok(Arc::new(json!({ "prices": [[at_ms, 102.0]] }))),
        );
        let state = Arc::new(Social {
            store: Arc::new(MemoryStore::default()),
            chain: Arc::new(ScriptChain {
                inner: Mutex::new(good_script(&address_of(&kp), &memo)),
            }),
            quotes: Arc::new(CgQuotes {
                cg: Cg::replay(responses, at_ms, "https://pro-api.coingecko.com/api/v3"),
            }),
            signals: Arc::new(QuietSignals),
            pusher: Arc::new(QuietPush),
            sgt: Arc::new(NoSgt),
            limiter: Mutex::new(Limiter::new()),
            now: Arc::new(move || now),
            max_hits: 10,
        });
        let running = serve(state.clone()).await;
        let (status, created) = post(&running.base, &signed(&kp, &range_payload)).await;
        assert_eq!(status, StatusCode::CREATED, "{created}");
        assert_eq!(created["call"]["horizon"], "15m");
        assert_eq!(created["call"]["bandPct"], json!(0.008));

        let mut sol_range = paper("solrange000000000000000000000001", "solana", "crypto", "range", "100", expiry);
        sol_range.horizon = "15m".into();
        sol_range.band_pct = Some(0.008);
        state.store.insert(&sol_range, "noncesolrange00001", 1).await.unwrap();

        // Advance clock by recreating social or resolving directly against store with resolve_now:
        let resolver = Social {
            store: state.store.clone(),
            chain: state.chain.clone(),
            quotes: state.quotes.clone(),
            signals: state.signals.clone(),
            pusher: state.pusher.clone(),
            sgt: state.sgt.clone(),
            limiter: Mutex::new(Limiter::new()),
            now: Arc::new(move || resolve_now),
            max_hits: 10,
        };
        assert_eq!(resolver.resolve_due().await.unwrap(), 2);
        let btc_id = created["call"]["id"].as_str().unwrap();
        assert_eq!(state.store.get(btc_id).await.unwrap().unwrap().result.as_deref(), Some("win"));
        assert_eq!(state.store.get("solrange000000000000000000000001").await.unwrap().unwrap().result.as_deref(), Some("loss"));
    }

    #[tokio::test]
    async fn memo_v2_accepts_one_signature_and_rejects_tampered_fields() {
        let kp = wallet();
        let now = fixed_now();
        let exp = now.as_second() + 300;
        let payload_v2 = json!({
            "v": 2,
            "nonce": "noncev2memoonly01234",
            "exp": exp,
            "asset": "bitcoin",
            "side": "range",
            "bandPct": 0.01,
            "horizon": "15m",
            "kind": "crypto",
            "engine": "wait",
            "price": 100.0,
            "at": "2026-12-05T18:00:00.000Z",
            "expiresAt": "2026-12-05T18:15:00.000Z",
            "tx": tx_sig(31),
        });
        let checked = check_payload(&payload_v2, now, true).unwrap();
        let memo = memo_v2_for(&canon::hash_value(&checked.terms));
        let running = serve(social(10, good_script(&address_of(&kp), &memo))).await;
        let body = json!({
            "address": address_of(&kp),
            "payload": payload_v2,
        });
        let (status, created) = post(&running.base, &body).await;
        assert_eq!(status, StatusCode::CREATED, "{created}");
        assert_eq!(created["call"]["memo"], memo);
        assert_eq!(created["call"]["horizon"], "15m");
        assert_eq!(created["call"]["bandPct"], json!(0.01));

        // Tampering with kind after Memo hash fails verification.
        let mut tampered = body.clone();
        tampered["payload"]["kind"] = json!("rwa");
        tampered["payload"]["nonce"] = json!("noncev2memotampered1");
        tampered["payload"]["tx"] = json!(tx_sig(32));
        let (status, err) = post(&running.base, &tampered).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(err["message"], "The memo hash does not match this call.");
    }

    #[tokio::test]
    async fn get_calls_by_address_filters_and_validates_base58() {
        let kp = wallet();
        let other = SigningKey::from_bytes(&[9u8; 32]);
        let state = social(20, good_script("nobody", "247macro:v1:unused"));
        let mut open_call = paper("11111111111111111111111111111111", "bitcoin", "crypto", "long", "100", "2026-12-05T19:00:00.000Z");
        open_call.address = address_of(&kp);
        let mut closed_call = paper("22222222222222222222222222222222", "solana", "crypto", "short", "200", "2026-12-05T18:15:00.000Z");
        closed_call.address = address_of(&kp);
        closed_call.result = Some("win".into());
        let mut other_call = paper("33333333333333333333333333333333", "bitcoin", "crypto", "long", "100", "2026-12-05T19:00:00.000Z");
        other_call.address = address_of(&other);

        state.store.insert(&open_call, "noncebyaddr00000001", 1).await.unwrap();
        state.store.insert(&closed_call, "noncebyaddr00000002", 1).await.unwrap();
        state.store.insert(&other_call, "noncebyaddr00000003", 1).await.unwrap();

        let running = serve(state).await;
        let client = reqwest::Client::new();

        let bad = client.get(format!("{}/calls?address=not-base58!", running.base)).send().await.unwrap();
        assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
        let bad_status = client.get(format!("{}/calls?address={}&status=bogus", running.base, address_of(&kp))).send().await.unwrap();
        assert_eq!(bad_status.status(), StatusCode::BAD_REQUEST);

        let all: Value = client.get(format!("{}/calls?address={}", running.base, address_of(&kp))).send().await.unwrap().json().await.unwrap();
        assert_eq!(all["calls"].as_array().unwrap().len(), 2);

        let open: Value = client.get(format!("{}/calls?address={}&status=open", running.base, address_of(&kp))).send().await.unwrap().json().await.unwrap();
        assert_eq!(open["calls"].as_array().unwrap().len(), 1);
        assert_eq!(open["calls"][0]["id"], "11111111111111111111111111111111");

        let resolved: Value = client.get(format!("{}/calls?address={}&status=resolved", running.base, address_of(&kp))).send().await.unwrap().json().await.unwrap();
        assert_eq!(resolved["calls"].as_array().unwrap().len(), 1);
        assert_eq!(resolved["calls"][0]["id"], "22222222222222222222222222222222");
    }

    #[tokio::test]
    async fn resolve_due_pushes_notification_on_win_and_loss() {
        use crate::cg::CgError;

        let kp = wallet();
        let addr = address_of(&kp);
        let exp = fixed_now().as_second() + 300;
        let expiry = "2026-12-05T18:15:00.000Z";
        let at_ms = expiry.parse::<Timestamp>().unwrap().as_millisecond();
        let resolve_now = "2026-12-05T18:20:00Z".parse::<Timestamp>().unwrap();

        let mut responses: HashMap<String, Result<Arc<Value>, CgError>> = HashMap::new();
        responses.insert(
            resolve::fine_chart_path("nvidia-2", "rwa").unwrap(),
            Ok(Arc::new(json!({ "tokenized_prices": [[at_ms, 110.0]] }))),
        );
        let pushes = Arc::new(RecordingPush {
            sent: Mutex::new(Vec::new()),
        });
        let store = Arc::new(MemoryStore::default());
        store
            .apply_push(&PushCmd {
                address: addr.clone(),
                nonce: "nonceregtoken000001".into(),
                exp,
                op: "register".into(),
                asset: String::new(),
                token: "ExponentPushToken[abcdefgh]".into(),
            })
            .await
            .unwrap();
        let mut rwa_call = paper("44444444444444444444444444444444", "nvidia-2", "rwa", "long", "100", expiry);
        rwa_call.address = addr;
        rwa_call.horizon = "15m".into();
        store.insert(&rwa_call, "noncerwapush0000001", 1).await.unwrap();

        let state = Social {
            store,
            chain: Arc::new(ScriptChain {
                inner: Mutex::new(good_script("unused", "247macro:v1:unused")),
            }),
            quotes: Arc::new(CgQuotes {
                cg: Cg::replay(responses, at_ms, "https://pro-api.coingecko.com/api/v3"),
            }),
            signals: Arc::new(QuietSignals),
            pusher: pushes.clone(),
            sgt: Arc::new(NoSgt),
            limiter: Mutex::new(Limiter::new()),
            now: Arc::new(move || resolve_now),
            max_hits: 10,
        };
        assert_eq!(state.resolve_due().await.unwrap(), 1);
        let sent = pushes.sent.lock().unwrap().clone();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].1.contains("nvidia-2"));
        assert!(sent[0].1.contains("15m"));
        assert!(sent[0].1.contains("CONFIRMED"));
        assert!(sent[0].1.contains("Tap to reveal stamp"));
    }

    struct FixedSgt(Result<Vec<String>, crate::seeker::SgtError>);

    impl crate::seeker::SgtLookup for FixedSgt {
        fn mints_of<'a>(
            &'a self,
            _address: &'a str,
        ) -> BoxFuture<'a, Result<Vec<String>, crate::seeker::SgtError>> {
            let res = self.0.clone();
            Box::pin(async move { res })
        }
    }

    #[tokio::test]
    async fn seeker_siws_and_sgt_verification_persists_status_and_consumes_nonce() {
        let kp = wallet();
        let addr = address_of(&kp);
        let now = fixed_now();
        let state = Arc::new(Social {
            store: Arc::new(MemoryStore::default()),
            chain: Arc::new(ScriptChain {
                inner: Mutex::new(good_script(&addr, "247macro:v1:unused")),
            }),
            quotes: Arc::new(NoQuotes),
            signals: Arc::new(QuietSignals),
            pusher: Arc::new(QuietPush),
            sgt: Arc::new(FixedSgt(Ok(vec!["SgtMint111111111111111111111111111111111111".into()]))),
            limiter: Mutex::new(Limiter::new()),
            now: Arc::new(move || now),
            max_hits: 20,
        });
        let running = serve(state).await;
        let client = reqwest::Client::new();

        let before: Value = client
            .get(format!("{}/seeker/status?address={addr}", running.base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(before["verified"], false);

        let nonce_res = client
            .post(format!("{}/seeker/nonce", running.base))
            .send()
            .await
            .unwrap();
        assert_eq!(nonce_res.status(), StatusCode::OK);
        let issued: crate::seeker::SiwsPayload = nonce_res.json().await.unwrap();
        assert_eq!(issued.chain_id, "solana:mainnet");

        let msg = format!(
            "{} wants you to sign in with your Solana account:\n{}\n\n{}\n\nURI: {}\nVersion: {}\nChain ID: {}\nNonce: {}\nIssued At: {}\nExpiration Time: {}",
            issued.domain,
            addr,
            issued.statement,
            issued.uri,
            issued.version,
            issued.chain_id,
            issued.nonce,
            issued.issued_at,
            issued.expiration_time
        );
        let sig = kp.sign(msg.as_bytes()).to_bytes();
        let verify_body = json!({
            "address": addr,
            "nonce": issued.nonce,
            "signature": sig.to_vec(),
            "signedMessage": msg.as_bytes().to_vec(),
        });

        let verify_res = client
            .post(format!("{}/seeker/verify", running.base))
            .json(&verify_body)
            .send()
            .await
            .unwrap();
        assert_eq!(verify_res.status(), StatusCode::OK);
        let verified_json: Value = verify_res.json().await.unwrap();
        assert_eq!(verified_json["verified"], true);

        // Replaying the same nonce must fail with 400
        let replay = client
            .post(format!("{}/seeker/verify", running.base))
            .json(&verify_body)
            .send()
            .await
            .unwrap();
        assert_eq!(replay.status(), StatusCode::BAD_REQUEST);

        let after: Value = client
            .get(format!("{}/seeker/status?address={addr}", running.base))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(after["verified"], true);
    }
}
