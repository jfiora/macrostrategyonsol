//! HTTP surface: `/health`, `/desk`, `/snapshots`, `/status`, `/backfill`, `/oracle`, and the MacroStrategy
//! routes `/catalog`, `/news`, `/community`, `/tape`, `/weekend` ported from the former Node API.
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use axum::{
    extract::{Path as UrlPath, Query, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use futures::future::{BoxFuture, FutureExt, Shared};
use serde_json::{json, Value};

use crate::{
    anchors,
    bulletin,
    cg::{Cg, CgError},
    desk::{build_desk, Desk},
    screener::{self, ScreenerResponse, Universe},
    snapshots::{data_dir, iso, list_snapshots},
    status,
};

type DeskResult = Result<Arc<Desk>, Arc<CgError>>;

struct Pending {
    id: u64,
    fut: Shared<BoxFuture<'static, DeskResult>>,
    expires: Option<Instant>,
}

/// `/weekend` is served stale-while-revalidate: fresh for `WEEKEND_FRESH`, then the last good body is served
/// while one background refresh runs, up to `WEEKEND_STALE`; past that the request waits for a rebuild.
const WEEKEND_FRESH: Duration = Duration::from_secs(60);
const WEEKEND_STALE: Duration = Duration::from_secs(30 * 60);
/// Bounded: `ids` comes from the client, so at most this many id sets are kept (oldest evicted).
const WEEKEND_KEYS: usize = 32;
/// Keeper (live server only): every `WEEKEND_KEEPER_TICK` it rebuilds, one at a time, the default body and each
/// id set a client asked for within `WEEKEND_KEEP_WARM`, once the body is `WEEKEND_REFRESH_AFTER` old. The cache
/// is warm at boot and never reaches `WEEKEND_STALE`, so no request waits for a cold CoinGecko fan-out.
const WEEKEND_KEEPER_TICK: Duration = Duration::from_secs(30);
const WEEKEND_REFRESH_AFTER: Duration = Duration::from_secs(15 * 60);
const WEEKEND_KEEP_WARM: Duration = WEEKEND_STALE;
/// `/screener` is cached 120 s (fresh) and served stale-while-revalidate up to 15 min.
const SCREENER_FRESH: Duration = Duration::from_secs(120);
const SCREENER_STALE: Duration = Duration::from_secs(15 * 60);
/// Keeper (live server only): warms `Universe::All` at boot and refreshes before `SCREENER_STALE` expires.
const SCREENER_KEEPER_TICK: Duration = Duration::from_secs(30);
const SCREENER_REFRESH_AFTER: Duration = Duration::from_secs(5 * 60);

struct WeekendEntry {
    built: Instant,
    hit: Instant,
    body: Value,
}

pub struct AppState {
    cg: Arc<Cg>,
    pending: Mutex<Option<Pending>>,
    next_id: AtomicU64,
    weekend_cache: Mutex<HashMap<String, WeekendEntry>>,
    weekend_refreshing: Mutex<HashSet<String>>,
    screener_cache: Mutex<HashMap<&'static str, (Instant, ScreenerResponse)>>,
    /// Intraday screener builds (`tf` != 1d), keyed `universe:tf`. Short TTL, no stale serving.
    screener_tf_cache: Mutex<HashMap<String, (Instant, ScreenerResponse)>>,
    screener_refreshing: Mutex<HashSet<&'static str>>,
    screener_build_lock: tokio::sync::Mutex<()>,
}

impl AppState {
    pub fn new(cg: Arc<Cg>) -> Self {
        Self {
            cg,
            pending: Mutex::new(None),
            next_id: AtomicU64::new(1),
            weekend_cache: Mutex::new(HashMap::new()),
            weekend_refreshing: Mutex::new(HashSet::new()),
            screener_cache: Mutex::new(HashMap::new()),
            screener_tf_cache: Mutex::new(HashMap::new()),
            screener_refreshing: Mutex::new(HashSet::new()),
            screener_build_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// One desk build at a time; a successful desk is reused for 60 s, a failure is not kept.
    pub async fn load_desk(&self) -> DeskResult {
        let (id, fut) = {
            let mut guard = self.pending.lock().unwrap();
            let fresh = guard.as_ref().is_some_and(|p| p.expires.is_none_or(|e| Instant::now() < e));
            if fresh {
                let p = guard.as_ref().unwrap();
                (p.id, p.fut.clone())
            } else {
                let id = self.next_id.fetch_add(1, Ordering::Relaxed);
                let cg = self.cg.clone();
                let fut: Shared<BoxFuture<'static, DeskResult>> =
                    async move { build_desk(&cg).await.map(Arc::new).map_err(Arc::new) }.boxed().shared();
                *guard = Some(Pending { id, fut: fut.clone(), expires: None });
                (id, fut)
            }
        };
        let result = fut.await;
        let mut guard = self.pending.lock().unwrap();
        if guard.as_ref().is_some_and(|p| p.id == id) {
            if result.is_ok() {
                if let Some(p) = guard.as_mut() {
                    p.expires.get_or_insert_with(|| Instant::now() + Duration::from_secs(60));
                }
            } else {
                *guard = None;
            }
        }
        result
    }
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true }))
}

async fn snapshots() -> Json<serde_json::Value> {
    Json(json!({ "snapshots": list_snapshots() }))
}

async fn desk(State(state): State<Arc<AppState>>) -> Response {
    match state.load_desk().await {
        Ok(desk) => Json(&*desk).into_response(),
        Err(error) => {
            let status = if error.missing_key { 503 } else { error.status.unwrap_or(502) };
            (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), Json(json!({ "message": error.message }))).into_response()
        }
    }
}

async fn treasury(State(state): State<Arc<AppState>>, UrlPath(id): UrlPath<String>) -> Response {
    match crate::desk::build_timeline(&state.cg, &id).await {
        Some(value) => Json(value).into_response(),
        None => not_found().await,
    }
}

async fn mints(State(state): State<Arc<AppState>>) -> Response {
    match crate::desk::build_mints(&state.cg).await {
        Ok(list) => Json(json!({ "network": "solana", "mints": list })).into_response(),
        Err(error) => {
            let status = if error.missing_key { 503 } else { error.status.unwrap_or(502) };
            (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), Json(json!({ "message": error.message }))).into_response()
        }
    }
}

/// Anchors with the server-side recomputation of each hash. The browser repeats the same check.
async fn anchors_list() -> Json<serde_json::Value> {
    let list: Vec<_> = anchors::load()
        .into_iter()
        .map(|a| {
            let verification = anchors::verify(&a);
            let mut v = serde_json::to_value(&a).unwrap_or_default();
            v["verification"] = serde_json::to_value(verification).unwrap_or_default();
            v
        })
        .collect();
    Json(json!({ "cluster": "devnet", "anchors": list }))
}

/// Latest bulletin per kind, built from recorded snapshots. `null` until the data exists.
async fn bulletins(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let now = state.cg.now_ms();
    let out = tokio::task::spawn_blocking(move || {
        let mut map = serde_json::Map::new();
        for kind in ["open", "close", "weekend", "live"] {
            let value = bulletin::select(kind, now).map_or(serde_json::Value::Null, |(cur, prev)| bulletin::generate(kind, &cur, prev.as_ref()));
            map.insert(kind.to_string(), value);
        }
        serde_json::Value::Object(map)
    })
    .await
    .unwrap_or_default();
    Json(json!({ "generatedAt": iso(state.cg.now_ts()), "bulletins": out }))
}

/// Raw snapshot file, so anyone can recompute its sha256. Names are validated: no path tricks.
async fn snapshot_file(UrlPath((day, name)): UrlPath<(String, String)>) -> Response {
    let ok_day = day == "sample" || (day.len() == 10 && day.bytes().all(|b| b.is_ascii_digit() || b == b'-'));
    let ok_name = name.ends_with(".json") && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'));
    if !ok_day || !ok_name {
        return not_found().await;
    }
    match std::fs::read(data_dir().join(&day).join(&name)) {
        Ok(bytes) => ([(header::CONTENT_TYPE, "application/json; charset=utf-8")], bytes).into_response(),
        Err(_) => not_found().await,
    }
}

/// The recorder's `data/status.json` (documented fields only). 404 until the recorder has written it.
async fn recorder_status() -> Response {
    match tokio::task::spawn_blocking(|| status::read_public(&data_dir())).await {
        Ok(Some(value)) => Json(value).into_response(),
        _ => (StatusCode::NOT_FOUND, Json(json!({ "message": "Todavía no hay estado del recorder." }))).into_response(),
    }
}

/// Generated weekend backfill (`data/backfill/weekends.json`, written by the `backfill` tool), served as is.
async fn backfill() -> Response {
    match std::fs::read(data_dir().join("backfill").join("weekends.json")) {
        Ok(bytes) => ([(header::CONTENT_TYPE, "application/json; charset=utf-8")], bytes).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, Json(json!({ "message": "Todavía no se generó el backfill. Correr: docker compose run --rm backfill" }))).into_response(),
    }
}

/// The Weekend Oracle state (`data/oracle.json`, written atomically by the `oracle` service), served as is.
async fn oracle_state() -> Response {
    match std::fs::read(data_dir().join(crate::oracle::FILE_NAME)) {
        Ok(bytes) => ([(header::CONTENT_TYPE, "application/json; charset=utf-8")], bytes).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, Json(json!({ "message": "Todavía no hay estado del oráculo." }))).into_response(),
    }
}


// ---------- MacroStrategy routes, ported from the former Node API (`api/src/index.ts`) ----------

type Params = std::collections::HashMap<String, String>;

fn param<'a>(params: &'a Params, key: &str) -> &'a str {
    params.get(key).map_or("", String::as_str)
}

fn api_error(error: crate::sessiondesk::ApiError) -> Response {
    (StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_GATEWAY), Json(json!({ "message": error.message }))).into_response()
}

async fn catalog(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    if let Some(raw_q) = params.get("q") {
        return match crate::catalog::search_catalog(&state.cg, raw_q).await {
            Ok(body) => Json(body).into_response(),
            Err(error) => api_error(error),
        };
    }
    match crate::catalog::load_catalog(&state.cg).await {
        Ok(body) => Json(body).into_response(),
        Err(error) => api_error(error),
    }
}

async fn insights_route(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let coin = params.get("coin").map(String::as_str);
    match crate::insights::load_insights(&state.cg, coin).await {
        Ok(body) => Json(body).into_response(),
        Err(error) => api_error(error),
    }
}

async fn token_check_route(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    if let Some(mint) = params.get("mint") {
        return match crate::token_check::load_token_check(&state.cg, mint).await {
            Ok(body) => Json(body).into_response(),
            Err(error) => api_error(error),
        };
    }
    if let Some(raw_q) = params.get("q") {
        return match crate::catalog::search_catalog(&state.cg, raw_q).await {
            Ok(body) => Json(body).into_response(),
            Err(error) => api_error(error),
        };
    }
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "message": "Provide mint=<solana-address> or q=<query>." })),
    )
        .into_response()
}

async fn refresh_screener(state: &Arc<AppState>, universe: Universe) {
    let key = universe.as_str();
    if !state.screener_refreshing.lock().unwrap().insert(key) {
        return;
    }
    {
        let _guard = state.screener_build_lock.lock().await;
        let already_fresh = state
            .screener_cache
            .lock()
            .unwrap()
            .get(key)
            .is_some_and(|(at, _)| at.elapsed() < SCREENER_FRESH);
        if !already_fresh
            && let Ok(fresh) = screener::build_screener(&state.cg, universe, crate::tape::Timeframe::Day).await
        {
            state.screener_cache.lock().unwrap().insert(key, (Instant::now(), fresh));
        }
    }
    state.screener_refreshing.lock().unwrap().remove(key);
}

fn spawn_screener_keeper(state: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(SCREENER_KEEPER_TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let due = state
                .screener_cache
                .lock()
                .unwrap()
                .get("all")
                .is_none_or(|(built, _)| built.elapsed() >= SCREENER_REFRESH_AFTER);
            if due {
                refresh_screener(&state, Universe::All).await;
            }
        }
    })
}

async fn load_screener_cached(state: &Arc<AppState>, universe: Universe) -> Result<ScreenerResponse, crate::sessiondesk::ApiError> {
    let key = universe.as_str();
    if !state.cg.is_replay() {
        let (all_hit, cached) = {
            let cache = state.screener_cache.lock().unwrap();
            let all_hit = if universe != Universe::All {
                cache.get("all").map(|(at, all)| (at.elapsed(), all.clone()))
            } else {
                None
            };
            let key_hit = cache.get(key).map(|(at, body)| (at.elapsed(), body.clone()));
            (all_hit, key_hit)
        };
        if let Some((age, all)) = all_hit {
            if age < SCREENER_FRESH {
                return Ok(screener::filter_response(&all, universe));
            }
            if age < SCREENER_STALE {
                let st = state.clone();
                tokio::spawn(async move { refresh_screener(&st, Universe::All).await });
                return Ok(screener::filter_response(&all, universe));
            }
        }
        if let Some((age, body)) = cached {
            if age < SCREENER_FRESH {
                return Ok(body);
            }
            if age < SCREENER_STALE {
                let st = state.clone();
                tokio::spawn(async move { refresh_screener(&st, universe).await });
                return Ok(body);
            }
        }
    }

    let _guard = state.screener_build_lock.lock().await;
    if !state.cg.is_replay() {
        let cache = state.screener_cache.lock().unwrap();
        if universe != Universe::All
            && let Some((at, all)) = cache.get("all")
            && at.elapsed() < SCREENER_FRESH
        {
            return Ok(screener::filter_response(all, universe));
        }
        if let Some((at, body)) = cache.get(key)
            && at.elapsed() < SCREENER_FRESH
        {
            return Ok(body.clone());
        }
    }
    let built = screener::build_screener(&state.cg, universe, crate::tape::Timeframe::Day).await?;
    if !state.cg.is_replay() {
        state.screener_cache.lock().unwrap().insert(key, (Instant::now(), built.clone()));
    }
    Ok(built)
}

/// Intraday screener: `tf` = 15m, 1h or 4h. Cached 60 s per `universe:tf`.
async fn load_screener_tf(state: &Arc<AppState>, universe: Universe, tf: crate::tape::Timeframe) -> Result<ScreenerResponse, crate::sessiondesk::ApiError> {
    const TTL: Duration = Duration::from_secs(60);
    let key = format!("{}:{}", universe.as_str(), tf.label());
    let fresh = |state: &Arc<AppState>| {
        state.screener_tf_cache.lock().unwrap().get(&key).filter(|(at, _)| at.elapsed() < TTL).map(|(_, body)| body.clone())
    };
    if !state.cg.is_replay() && let Some(hit) = fresh(state) {
        return Ok(hit);
    }
    let _guard = state.screener_build_lock.lock().await;
    if !state.cg.is_replay() && let Some(hit) = fresh(state) {
        return Ok(hit);
    }
    let built = screener::build_screener(&state.cg, universe, tf).await?;
    if !state.cg.is_replay() {
        state.screener_tf_cache.lock().unwrap().insert(key, (Instant::now(), built.clone()));
    }
    Ok(built)
}

async fn screener_route(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let Some(universe) = Universe::parse(param(&params, "universe")) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "message": "Universe must be all, rwa, solana, or majors." }))).into_response();
    };
    let tf = match param(&params, "tf") {
        "" => crate::tape::Timeframe::Day,
        raw => match crate::tape::Timeframe::parse(raw) {
            Some(tf @ (crate::tape::Timeframe::Min15 | crate::tape::Timeframe::Hour1 | crate::tape::Timeframe::Hour4 | crate::tape::Timeframe::Day)) => tf,
            _ => return (StatusCode::BAD_REQUEST, Json(json!({ "message": "tf must be 15m, 1h, 4h, or 1d." }))).into_response(),
        },
    };
    let loaded = if tf == crate::tape::Timeframe::Day {
        load_screener_cached(&state, universe).await
    } else {
        load_screener_tf(&state, universe, tf).await
    };
    match loaded {
        Ok(body) => Json(body).into_response(),
        Err(error) => api_error(error),
    }
}

async fn feed_json(State(state): State<Arc<AppState>>) -> Response {
    let now_ms = state.cg.now_ms();
    let screener = load_screener_cached(&state, Universe::All).await.ok();
    let body = tokio::task::spawn_blocking(move || screener::build_feed(now_ms, screener.as_ref()))
        .await
        .unwrap_or_else(|_| json!({ "version": "1", "setups": [], "bulletins": {} }));
    Json(body).into_response()
}

async fn news(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    Json(crate::news::load_news(&state.cg, param(&params, "coin")).await).into_response()
}

async fn community(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let crypto = param(&params, "kind") == "crypto";
    Json(crate::community::load_community(&state.cg, param(&params, "symbol"), crypto).await).into_response()
}

async fn tape(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let bad = |message: &str| (StatusCode::BAD_REQUEST, Json(json!({ "message": message }))).into_response();
    let Some(tf) = crate::tape::Timeframe::parse(param(&params, "tf")) else {
        return bad("Timeframe is 15m, 1h, 4h, 1d, 1w, or 1M.");
    };
    let coin = param(&params, "coin");
    let pool = param(&params, "pool");
    let rwa = param(&params, "rwa");
    if !coin.is_empty() && !crate::news::valid_coin_id(coin) {
        return bad("That coin id is not valid.");
    }
    if !rwa.is_empty() && !crate::news::valid_coin_id(rwa) {
        return bad("That rwa id is not valid.");
    }
    if coin.is_empty() && rwa.is_empty() && !crate::tape::is_base58_address(pool) {
        return bad("No Solana pool on this name.");
    }
    let engine = param(&params, "engine");
    if !matches!(engine, "" | "v1" | "v2") {
        return bad("Engine must be v1 or v2.");
    }
    match crate::tape::load_tape_with_rwa(&state.cg, pool, coin, rwa, tf, param(&params, "label")).await {
        Ok(mut body) => {
            if engine == "v2" {
                body.promote_v2();
            }
            Json(body).into_response()
        }
        Err(error) => api_error(error),
    }
}

/// `ids=a,b`: unique, trimmed, valid coin ids, at most 16 (Node `/desk?ids=`).
fn parse_ids(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in raw.split(',').map(str::trim) {
        if crate::news::valid_coin_id(id) && !out.iter().any(|x| x == id) {
            out.push(id.to_string());
        }
    }
    out.truncate(16);
    out
}

fn store_weekend(state: &AppState, key: &str, body: &Value) {
    let now = Instant::now();
    let mut cache = state.weekend_cache.lock().unwrap();
    if let Some(entry) = cache.get_mut(key) {
        entry.built = now;
        entry.body = body.clone();
        return;
    }
    if cache.len() >= WEEKEND_KEYS
        && let Some(oldest) = cache.iter().min_by_key(|(_, e)| e.hit).map(|(k, _)| k.clone())
    {
        cache.remove(&oldest);
    }
    cache.insert(key.to_string(), WeekendEntry { built: now, hit: now, body: body.clone() });
}

/// Rebuilds one id set unless a rebuild of it is already running. A failed build keeps the last good body.
async fn refresh_weekend(state: &Arc<AppState>, key: &str) {
    if !state.weekend_refreshing.lock().unwrap().insert(key.to_string()) {
        return;
    }
    let ids = parse_ids(key);
    if let Ok(fresh) = crate::sessiondesk::weekend(&state.cg, &ids).await {
        store_weekend(state, key, &fresh);
    }
    state.weekend_refreshing.lock().unwrap().remove(key);
}

/// Id sets the keeper should rebuild now: the default one (always kept, built if missing) and any other set
/// hit within `WEEKEND_KEEP_WARM`, when older than `WEEKEND_REFRESH_AFTER`. The default comes first.
fn weekend_due(state: &AppState) -> Vec<String> {
    let cache = state.weekend_cache.lock().unwrap();
    let mut due = Vec::new();
    if cache.get("").is_none_or(|e| e.built.elapsed() >= WEEKEND_REFRESH_AFTER) {
        due.push(String::new());
    }
    let mut others: Vec<(&String, &WeekendEntry)> = cache
        .iter()
        .filter(|(k, e)| !k.is_empty() && e.hit.elapsed() < WEEKEND_KEEP_WARM && e.built.elapsed() >= WEEKEND_REFRESH_AFTER)
        .collect();
    others.sort_by_key(|(_, e)| e.built);
    due.extend(others.into_iter().map(|(k, _)| k.clone()));
    due
}

/// One keeper pass: rebuilds every due id set, sequentially, so the keeper never fans out in parallel.
async fn keep_weekend_warm(state: &Arc<AppState>) {
    for key in weekend_due(state) {
        refresh_weekend(state, &key).await;
    }
}

fn spawn_weekend_keeper(state: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(WEEKEND_KEEPER_TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            keep_weekend_warm(&state).await;
        }
    })
}

async fn weekend(State(state): State<Arc<AppState>>, Query(params): Query<Params>) -> Response {
    let ids = parse_ids(param(&params, "ids"));
    let key = ids.join(",");
    let cached = state.weekend_cache.lock().unwrap().get_mut(&key).map(|e| {
        e.hit = Instant::now();
        (e.built.elapsed(), e.body.clone())
    });
    if let Some((age, body)) = cached {
        if age < WEEKEND_FRESH {
            return Json(body).into_response();
        }
        if age < WEEKEND_STALE {
            let state = state.clone();
            tokio::spawn(async move { refresh_weekend(&state, &key).await });
            return Json(body).into_response();
        }
    }
    match crate::sessiondesk::weekend(&state.cg, &ids).await {
        Ok(body) => {
            store_weekend(&state, &key, &body);
            Json(body).into_response()
        }
        Err(error) => api_error(error),
    }
}

async fn not_found() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "message": "No existe esa ruta." }))).into_response()
}

async fn cors(response: Response) -> Response {
    let mut response = response;
    response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    response
}

async fn only_get_head(request: Request, next: Next) -> Response {
    match *request.method() {
        Method::GET | Method::HEAD => next.run(request).await,
        _ => {
            let mut response = (StatusCode::METHOD_NOT_ALLOWED, Json(json!({ "message": "Solo GET o HEAD." }))).into_response();
            response.headers_mut().insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
            response
        }
    }
}

pub fn router(cg: Arc<Cg>) -> Router {
    routes(Arc::new(AppState::new(cg)))
}

/// Live server: same routes, plus `/weekend` and `/screener` keepers. Their first pass runs at boot,
/// so the first visitor after a restart does not wait for cold CoinGecko fan-outs, and later passes refresh before expiry.
pub fn live_router(cg: Arc<Cg>) -> Router {
    let state = Arc::new(AppState::new(cg));
    spawn_weekend_keeper(state.clone());
    spawn_screener_keeper(state.clone());
    routes(state)
}

fn routes(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/snapshots", get(snapshots))
        .route("/status", get(recorder_status))
        .route("/backfill", get(backfill))
        .route("/oracle", get(oracle_state))
        .route("/desk", get(desk))
        .route("/mints", get(mints))
        .route("/treasury/{id}", get(treasury))
        .route("/anchors", get(anchors_list))
        .route("/bulletins", get(bulletins))
        .route("/snapshot/{day}/{name}", get(snapshot_file))
        .route("/catalog", get(catalog))
        .route("/insights", get(insights_route))
        .route("/screener", get(screener_route))
        .route("/feed.json", get(feed_json))
        .route("/news", get(news))
        .route("/community", get(community))
        .route("/tape", get(tape))
        .route("/token-check", get(token_check_route))
        .route("/weekend", get(weekend))
        .fallback(not_found)
        .layer(middleware::from_fn(only_get_head))
        .layer(middleware::map_response(cors))
        .with_state(state)
}

pub async fn shutdown_signal<F: Future<Output = ()>>(extra: F) {
    extra.await
}

#[cfg(test)]
mod phase2_http_tests {
    use super::*;
    use crate::session::et_instant;
    use serde_json::json;

    const ORIGIN: &str = "https://pro-api.coingecko.com/api/v3";

    fn ok(v: Value) -> Result<Arc<Value>, CgError> {
        Ok(Arc::new(v))
    }

    #[tokio::test]
    async fn phase2_routes_enforce_get_only_sanitization_and_screener_contract() {
        let now_ms = et_instant(2026, 12, 5, 12, 0);
        let start_sec = now_ms / 1000 - 25 * 86_400;
        let mut r = HashMap::new();
        r.insert(
            "/search?query=chainlink".into(),
            ok(json!({"coins": [{"id": "chainlink", "symbol": "link", "name": "Chainlink"}]})),
        );
        r.insert(
            "/insights?coin_id=solana&per_page=10".into(),
            ok(json!([{"title": "SOL growth", "description": "desc", "related_coin_ids": ["solana"], "posted_at": "2026-12-03T12:00:00Z"}])),
        );
        r.insert(
            "/rwas/markets?order=volume_desc&per_page=50&page=1&sparkline=false".into(),
            ok(json!([])),
        );
        r.insert(
            "/coins/markets?vs_currency=usd&category=solana-ecosystem&order=volume_desc&per_page=80&sparkline=false".into(),
            ok(json!([])),
        );
        r.insert(
            "/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=60&sparkline=false".into(),
            ok(json!([{"id": "bitcoin", "symbol": "btc", "name": "Bitcoin", "current_price": 106.2, "market_cap": 1.8e12, "total_volume": 40e9, "price_change_percentage_24h": 2.0}])),
        );
        r.insert(
            "/coins/bitcoin?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "bitcoin", "platforms": {}})),
        );
        let day = 86_400;
        let mut ohlc = Vec::with_capacity(20);
        let mut vols = Vec::with_capacity(20);
        for i in 0..14 {
            let b = 100.0 + (i as f64) * 0.25;
            ohlc.push(json!([(start_sec + i as i64 * day) * 1000, b, b + 1.1, b - 0.8, b + 0.2]));
            vols.push(json!([(start_sec + i as i64 * day) * 1000, 1_000.0]));
        }
        ohlc.push(json!([(start_sec + 14 * day) * 1000, 103.5, 104.5, 103.0, 104.2]));
        ohlc.push(json!([(start_sec + 15 * day) * 1000, 104.3, 111.0, 104.0, 110.5]));
        ohlc.push(json!([(start_sec + 16 * day) * 1000, 110.5, 116.0, 107.5, 115.0]));
        ohlc.push(json!([(start_sec + 17 * day) * 1000, 115.0, 117.0, 112.0, 113.0]));
        ohlc.push(json!([(start_sec + 18 * day) * 1000, 113.0, 113.5, 108.0, 108.5]));
        ohlc.push(json!([(start_sec + 19 * day) * 1000, 107.5, 108.0, 99.5, 106.2]));
        for i in 14..19 {
            vols.push(json!([(start_sec + i as i64 * day) * 1000, 1_000.0]));
        }
        vols.push(json!([(start_sec + 19 * day) * 1000, 2_800.0]));
        r.insert("/coins/bitcoin/ohlc?vs_currency=usd&days=180&interval=daily".into(), ok(Value::Array(ohlc)));
        r.insert("/coins/bitcoin/market_chart?vs_currency=usd&days=90&interval=daily".into(), ok(json!({"total_volumes": vols})));

        let cg = Arc::new(Cg::replay(r, now_ms, ORIGIN));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router(cg)).await.unwrap() });
        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        assert_eq!(client.get(format!("{base}/catalog?q=../etc")).send().await.unwrap().status(), 400);
        let search_res = client.get(format!("{base}/catalog?q=chainlink")).send().await.unwrap();
        assert_eq!(search_res.status(), 200);
        let search_json: Value = search_res.json().await.unwrap();
        assert_eq!(search_json["cryptos"][0]["id"], "chainlink");

        assert_eq!(client.get(format!("{base}/insights?coin=../bad")).send().await.unwrap().status(), 400);
        let ins_res = client.get(format!("{base}/insights?coin=solana")).send().await.unwrap();
        assert_eq!(ins_res.status(), 200);
        let ins_json: Value = ins_res.json().await.unwrap();
        assert_eq!(ins_json["insights"][0]["title"], "SOL growth");

        assert_eq!(client.get(format!("{base}/screener?universe=invalid")).send().await.unwrap().status(), 400);
        assert_eq!(client.get(format!("{base}/screener?universe=all&tf=2h")).send().await.unwrap().status(), 400);
        assert_eq!(client.get(format!("{base}/screener?universe=all&tf=1w")).send().await.unwrap().status(), 400);
        let scr_res = client.get(format!("{base}/screener?universe=all")).send().await.unwrap();
        assert_eq!(scr_res.status(), 200);
        let scr_json: Value = scr_res.json().await.unwrap();
        assert_eq!(scr_json["rows"][0]["id"], "bitcoin");
        assert!(scr_json["rows"][0]["convictionScore"].as_u64().unwrap() >= 70);

        let feed_res = client.get(format!("{base}/feed.json")).send().await.unwrap();
        assert_eq!(feed_res.status(), 200);
        let feed_json: Value = feed_res.json().await.unwrap();
        assert_eq!(feed_json["setups"][0]["id"], "bitcoin");

        for path in ["/screener", "/insights", "/feed.json", "/catalog", "/token-check"] {
            let post = client.post(format!("{base}{path}")).send().await.unwrap();
            assert_eq!(post.status(), 405, "POST {path} must be 405");
        }

        assert_eq!(client.get(format!("{base}/token-check")).send().await.unwrap().status(), 400);
        assert_eq!(client.get(format!("{base}/token-check?mint=not-base58")).send().await.unwrap().status(), 400);
        let tc_search = client.get(format!("{base}/token-check?q=chainlink")).send().await.unwrap();
        assert_eq!(tc_search.status(), 200);
        let tc_search_json: Value = tc_search.json().await.unwrap();
        assert_eq!(tc_search_json["cryptos"][0]["id"], "chainlink");

        let empty_mint = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
        let tc_res = client.get(format!("{base}/token-check?mint={empty_mint}")).send().await.unwrap();
        assert_eq!(tc_res.status(), 200);
        let tc_json: Value = tc_res.json().await.unwrap();
        assert_eq!(tc_json["grade"], "F");
        assert!(tc_json["liquidityUsd"].is_null());

        server.abort();
    }
}

#[cfg(test)]
mod weekend_keeper_tests {
    use super::*;
    use crate::session::et_instant;

    const ORIGIN: &str = "https://pro-api.coingecko.com/api/v3";

    /// Replay with empty RWA markets: the desk builds (no assets) for the default and for any id set.
    fn state() -> Arc<AppState> {
        let mut r = HashMap::new();
        for per_page in [20, 50] {
            r.insert(
                format!("/rwas/markets?order=volume_desc&per_page={per_page}&page=1&sparkline=false"),
                Ok(Arc::new(json!([]))),
            );
        }
        Arc::new(AppState::new(Arc::new(Cg::replay(r, et_instant(2026, 12, 5, 12, 0), ORIGIN))))
    }

    fn put(state: &AppState, key: &str, built_ago: Duration, hit_ago: Duration) {
        let now = Instant::now();
        state.weekend_cache.lock().unwrap().insert(
            key.to_string(),
            WeekendEntry { built: now - built_ago, hit: now - hit_ago, body: json!({ "old": true }) },
        );
    }

    fn built_age(state: &AppState, key: &str) -> Option<Duration> {
        state.weekend_cache.lock().unwrap().get(key).map(|e| e.built.elapsed())
    }

    #[tokio::test]
    async fn keeper_warms_the_default_weekend_at_boot_without_any_client() {
        let state = state();
        let keeper = spawn_weekend_keeper(state.clone());
        let deadline = Instant::now() + Duration::from_secs(10);
        while built_age(&state, "").is_none() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        keeper.abort();
        assert!(built_age(&state, "").is_some(), "the default /weekend body must be built by the keeper alone");

        // A request right after boot is served from the warm entry, and only records the hit.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let built_before = state.weekend_cache.lock().unwrap()[""].built;
        let server = tokio::spawn(axum::serve(listener, routes(state.clone())).into_future());
        let res = reqwest::get(format!("http://{addr}/weekend")).await.unwrap();
        assert_eq!(res.status(), 200);
        server.abort();
        assert_eq!(state.weekend_cache.lock().unwrap()[""].built, built_before, "served from the warm entry, no rebuild");
    }

    #[test]
    fn due_list_has_the_missing_default_first_then_stale_keys_that_clients_still_ask_for() {
        let state = state();
        let fresh = Duration::from_secs(10);
        let stale = WEEKEND_REFRESH_AFTER + Duration::from_secs(1);
        put(&state, "apple", stale, fresh);
        put(&state, "nvidia", stale + Duration::from_secs(60), fresh);
        put(&state, "tesla", fresh, fresh);
        put(&state, "abandoned", stale, WEEKEND_KEEP_WARM + Duration::from_secs(1));
        assert_eq!(weekend_due(&state), vec!["".to_string(), "nvidia".into(), "apple".into()]);

        put(&state, "", fresh, fresh);
        assert_eq!(weekend_due(&state), vec!["nvidia".to_string(), "apple".into()]);
    }

    #[tokio::test]
    async fn a_keeper_pass_rebuilds_due_keys_and_leaves_fresh_or_abandoned_ones() {
        let state = state();
        let fresh = Duration::from_secs(10);
        let stale = WEEKEND_REFRESH_AFTER + Duration::from_secs(1);
        let abandoned = WEEKEND_KEEP_WARM + Duration::from_secs(1);
        put(&state, "", stale, abandoned);
        put(&state, "nvidia", stale, fresh);
        put(&state, "tesla", fresh, fresh);
        put(&state, "apple", stale, abandoned);

        keep_weekend_warm(&state).await;

        assert!(built_age(&state, "").unwrap() < fresh, "the default is kept warm even with no recent hit");
        assert!(built_age(&state, "nvidia").unwrap() < fresh);
        assert!(built_age(&state, "tesla").unwrap() >= fresh);
        assert!(built_age(&state, "apple").unwrap() >= stale);
        assert!(weekend_due(&state).is_empty());
        assert!(state.weekend_refreshing.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_failed_rebuild_keeps_the_last_good_body() {
        let state = Arc::new(AppState::new(Arc::new(Cg::replay(HashMap::new(), et_instant(2026, 12, 5, 12, 0), ORIGIN))));
        let stale = WEEKEND_REFRESH_AFTER + Duration::from_secs(1);
        put(&state, "nvidia", stale, Duration::ZERO);
        refresh_weekend(&state, "nvidia").await;
        let cache = state.weekend_cache.lock().unwrap();
        assert_eq!(cache["nvidia"].body, json!({ "old": true }));
        assert!(cache["nvidia"].built.elapsed() >= stale);
    }

    #[test]
    fn store_evicts_the_least_recently_hit_key_when_full() {
        let state = state();
        for i in 0..WEEKEND_KEYS {
            put(&state, &format!("k{i}"), Duration::ZERO, Duration::from_secs(1000 - i as u64));
        }
        store_weekend(&state, "new", &json!({}));
        let cache = state.weekend_cache.lock().unwrap();
        assert_eq!(cache.len(), WEEKEND_KEYS);
        assert!(!cache.contains_key("k0"));
        assert!(cache.contains_key("new"));
    }
}

#[cfg(test)]
mod screener_keeper_tests {
    use super::*;
    use crate::session::et_instant;
    use std::collections::HashMap;

    const ORIGIN: &str = "https://pro-api.coingecko.com/api/v3";

    fn screener_state() -> Arc<AppState> {
        let mut r = HashMap::new();
        r.insert("/insights?per_page=20".into(), Ok(Arc::new(json!([]))));
        r.insert("/rwas/markets?order=volume_desc&per_page=50&page=1&sparkline=false".into(), Ok(Arc::new(json!([]))));
        r.insert(
            "/coins/markets?vs_currency=usd&category=solana-ecosystem&order=volume_desc&per_page=80&sparkline=false".into(),
            Ok(Arc::new(json!([]))),
        );
        r.insert(
            "/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=60&sparkline=false".into(),
            Ok(Arc::new(json!([]))),
        );
        Arc::new(AppState::new(Arc::new(Cg::replay(r, et_instant(2026, 12, 5, 12, 0), ORIGIN))))
    }

    #[tokio::test]
    async fn screener_keeper_warms_all_universe_at_boot_without_any_client() {
        let state = screener_state();
        let keeper = spawn_screener_keeper(state.clone());
        let deadline = Instant::now() + Duration::from_secs(10);
        while !state.screener_cache.lock().unwrap().contains_key("all") && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        keeper.abort();
        assert!(state.screener_cache.lock().unwrap().contains_key("all"), "screener keeper must warm Universe::All at boot");
    }

    #[tokio::test]
    async fn screener_refresh_keeps_last_good_body_on_failure_and_clears_lock() {
        let state = Arc::new(AppState::new(Arc::new(Cg::replay(HashMap::new(), et_instant(2026, 12, 5, 12, 0), ORIGIN))));
        let dummy = ScreenerResponse {
            source: "coingecko",
            universe: "all",
            tf: "1d",
            fetched_at: "2026-12-05T12:00:00Z".into(),
            partial: false,
            summary: screener::ScreenerSummary { top_setup: None, largest_rwa_dislocation: None, top_solana_mover: None },
            rows: Vec::new(),
        };
        state.screener_cache.lock().unwrap().insert("all", (Instant::now() - SCREENER_REFRESH_AFTER - Duration::from_secs(1), dummy));

        refresh_screener(&state, Universe::All).await;
        assert!(state.screener_cache.lock().unwrap().contains_key("all"));
        assert!(state.screener_refreshing.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn http_tape_supports_15m_1h_4h_and_rejects_invalid_tf() {
        let now_ms = et_instant(2026, 12, 5, 12, 0);
        let pool = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
        let make_rows = |step: i64| -> Vec<Value> {
            (0..24)
                .map(|i| {
                    let t = now_ms / 1000 - (24 - i) * step;
                    let b = 100.0 + i as f64 * 0.2;
                    json!([t, b, b + 0.5, b - 0.5, b + 0.1, 1500.0])
                })
                .collect()
        };
        let mut r = HashMap::new();
        r.insert(
            format!("/onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=15&limit=240&currency=usd&token=base"),
            Ok(Arc::new(json!({"data": {"attributes": {"ohlcv_list": make_rows(900)}}}))),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=240&currency=usd&token=base"),
            Ok(Arc::new(json!({"data": {"attributes": {"ohlcv_list": make_rows(3600)}}}))),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=4&limit=240&currency=usd&token=base"),
            Ok(Arc::new(json!({"data": {"attributes": {"ohlcv_list": make_rows(14_400)}}}))),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool}"),
            Ok(Arc::new(json!({"data": {"attributes": {"address": pool, "reserve_in_usd": "100000"}}}))),
        );
        let cg = Arc::new(Cg::replay(r, now_ms, ORIGIN));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router(cg)).await.unwrap() });

        for tf in ["15m", "1h", "4h"] {
            let res = reqwest::get(format!("http://{addr}/tape?pool={pool}&tf={tf}")).await.unwrap();
            assert_eq!(res.status(), 200, "tf={tf}");
            let body: Value = res.json().await.unwrap();
            assert_eq!(body["tf"], tf);
            assert!(body["reading"]["atr"].as_f64().is_some());
        }
        let bad = reqwest::get(format!("http://{addr}/tape?pool={pool}&tf=5m")).await.unwrap();
        assert_eq!(bad.status(), 400);

        server.abort();
    }
}
