//! The MacroStrategy session desk, ported from the former Node API (`api/src/desk.ts`, `gap.ts`,
//! `onchain.ts`, `book.ts`, `paths.ts`). It is the shape the MacroStrategy web reads: nested
//! `pool`, `trades` and `api` per asset, plus `session`, `closeAt` and `nextOpenAt`.
//! `/weekend` serves a signed saved weekend when one exists, otherwise this live desk.
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use futures::FutureExt;
use jiff::Timestamp;
use serde::Serialize;
use serde_json::Value;

use crate::{
    analytics::{MIN_CLOSED_CANDLES, PoolCard, TapeContext, closed_candle_note, fmt_price, score_tape},
    cg::{Cg, CgError},
    desk::{map_pool, pairs},
    session::{Side, et_instant, et_parts, nearest, next_session_open},
    snapshots::{data_dir, iso},
    tape::{candles_from_market_chart, closed_candles, is_base58_address, read_ohlcv_list},
};

const TABLE_LIMIT: usize = 12;
const FLAGSHIP_RWAS: &[&str] = &["microstrategy", "nvidia", "tesla", "spdr-s-p-500-etf-trust", "gold"];
const FLAGSHIP_SYMBOLS: &[&str] = &["MSTR", "NVDA", "TSLA", "SPY", "SPYX", "XAU"];
/// Parallel `/rwas/{id}?tokens=true` requests while picking the Solana names.
const DETAIL_PARALLEL: usize = 8;
/// RWA detail (token list per chain) barely changes, so it is cached for an hour.
const DETAIL_TTL_MINUTES: u64 = 60;
const TRADE_PAGE_CAP: usize = 10;

// NYSE early close, confirmed 3 Dec 2026 against the 2026 holiday calendar: 13:00 ET.
// From the former Node API (`api/src/session.ts`).
const EARLY_CLOSE: &[&str] = &["2026-11-27"];

#[derive(Debug)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

impl From<CgError> for ApiError {
    fn from(e: CgError) -> Self {
        let status = if e.missing_key { 503 } else { e.status.filter(|s| (400..600).contains(s)).unwrap_or(502) };
        ApiError { status, message: e.message }
    }
}

fn pool_shape_error() -> ApiError {
    ApiError { status: 502, message: "La respuesta de pools no trae attributes.reserve_in_usd y attributes.address.".into() }
}

fn mins(n: u64) -> Duration {
    Duration::from_secs(n * 60)
}

/// `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub fn https(value: Option<&str>) -> Option<String> {
    value.filter(|v| v.starts_with("https://")).map(str::to_string)
}

fn num(v: Option<&Value>) -> Option<f64> {
    // JavaScript `Number(x)` on strings and numbers; null is 0 in JS but absent here.
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

// ---------- session calendar (Node `session.ts`, with the early close) ----------

fn day_key(time: i64) -> String {
    let p = et_parts(time);
    format!("{:04}-{:02}-{:02}", p.year, p.month, p.day)
}

fn is_weekend_day(time: i64) -> bool {
    let w = et_parts(time).weekday;
    w == jiff::civil::Weekday::Saturday || w == jiff::civil::Weekday::Sunday
}

fn close_hour(time: i64) -> i64 {
    if EARLY_CLOSE.contains(&day_key(time).as_str()) { 13 } else { 16 }
}

// Same NYSE holidays as `session.rs` (private there).
const HOLIDAYS: &[&str] = &[
    "2025-01-01", "2025-01-20", "2025-02-17", "2025-04-18", "2025-05-26", "2025-06-19", "2025-07-04", "2025-09-01",
    "2025-11-27", "2025-12-25", "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19",
    "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
];

fn day_closed(time: i64) -> bool {
    is_weekend_day(time) || HOLIDAYS.contains(&day_key(time).as_str())
}

pub fn last_session_close(now: i64) -> i64 {
    let mut p = et_parts(now);
    for _ in 0..12 {
        let noon = et_instant(p.year, p.month, p.day, 12, 0);
        let close = et_instant(p.year, p.month, p.day, close_hour(noon), 0);
        if !day_closed(noon) && close <= now {
            return close;
        }
        p = et_parts(et_instant(p.year, p.month, p.day, 12, 0) - 20 * 3_600_000);
    }
    now
}

pub fn session_open(close_at: i64) -> i64 {
    let p = et_parts(close_at);
    et_instant(p.year, p.month, p.day, 9, 30)
}

pub fn in_regular_session(time: i64) -> bool {
    if day_closed(time) {
        return false;
    }
    let p = et_parts(time);
    let minutes = i64::from(p.hour) * 60 + i64::from(p.minute);
    minutes >= 9 * 60 + 30 && minutes < close_hour(time) * 60
}

pub fn desk_session(now: i64) -> &'static str {
    if is_weekend_day(now) {
        return "weekend";
    }
    if in_regular_session(now) { "open" } else { "closed" }
}

// ---------- pools and trades (Node `onchain.ts`) ----------

#[derive(Debug, Clone, PartialEq)]
pub struct PoolHit {
    pub address: Option<String>,
    pub reserve_usd: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PoolShapeError;

/// `Err(PoolShapeError)` is the Node `{ stop: true }`: the body is not a pool list.
pub fn read_pool(body: Option<&Value>) -> Result<PoolHit, PoolShapeError> {
    let none = PoolHit { address: None, reserve_usd: None };
    let Some(body) = body.filter(|b| !b.is_null()) else { return Ok(none) };
    let Some(data) = body.get("data").and_then(Value::as_array) else { return Err(PoolShapeError) };
    if data.is_empty() {
        return Ok(none);
    }
    let mut best: Option<(String, f64)> = None;
    let mut saw = false;
    for row in data {
        let Some(attrs) = row.get("attributes").filter(|a| a.is_object()) else { continue };
        if attrs.get("reserve_in_usd").is_none() || attrs.get("address").is_none() {
            continue;
        }
        saw = true;
        let reserve = num(attrs.get("reserve_in_usd"));
        let address = attrs.get("address").and_then(Value::as_str).filter(|s| !s.is_empty());
        let (Some(address), Some(reserve)) = (address, reserve) else { continue };
        if !reserve.is_finite() {
            continue;
        }
        if best.as_ref().is_none_or(|b| reserve > b.1) {
            best = Some((address.to_string(), reserve));
        }
    }
    if !saw {
        return Err(PoolShapeError);
    }
    Ok(best.map_or(none, |(address, reserve)| PoolHit { address: Some(address), reserve_usd: Some(reserve) }))
}

pub fn liquidity_ratio(reserve: Option<f64>, at_close: Option<f64>) -> Option<f64> {
    match (reserve, at_close) {
        (Some(r), Some(c)) if r > 0.0 && c > 0.0 => Some(r / c),
        _ => None,
    }
}

fn parse_js_date(s: &str) -> Option<i64> {
    s.parse::<Timestamp>().ok().map(|t| t.as_millisecond())
}

fn trade_time(row: &Value) -> Option<i64> {
    let attrs = row.get("attributes").filter(|a| a.is_object());
    fn pick<'a>(o: Option<&'a Value>, k: &str) -> Option<&'a Value> {
        o.and_then(|v| v.get(k)).filter(|v| !v.is_null())
    }
    let raw = pick(attrs, "block_timestamp")
        .or_else(|| pick(Some(row), "block_timestamp"))
        .or_else(|| pick(attrs, "timestamp"))
        .or_else(|| pick(Some(row), "timestamp"))?;
    let s = raw.as_str()?;
    if s.is_empty() {
        return None;
    }
    parse_js_date(s)
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Trades {
    pub off_hours: Option<u64>,
    pub session: Option<u64>,
    pub partial: bool,
}

const PARTIAL: Trades = Trades { off_hours: None, session: None, partial: true };

pub fn read_trades(body: Option<&Value>, close_at: i64, complete: bool) -> Trades {
    if !complete {
        return PARTIAL;
    }
    let times: Vec<i64> = body
        .and_then(|b| b.get("data"))
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter_map(trade_time).collect())
        .unwrap_or_default();
    let has_before = times.iter().any(|&t| t <= close_at);
    let has_after = times.iter().any(|&t| t > close_at);
    if !has_before || !has_after {
        return PARTIAL;
    }
    let open = session_open(close_at);
    let next = next_session_open(close_at);
    let (mut session, mut off_hours) = (0u64, 0u64);
    for t in times {
        if t >= open && t < close_at && in_regular_session(t) {
            session += 1;
        } else if t >= close_at && t < next {
            off_hours += 1;
        }
    }
    Trades { off_hours: Some(off_hours), session: Some(session), partial: false }
}

fn next_cursor(body: &Value) -> Option<String> {
    body.pointer("/meta/next_cursor").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

struct TradePages {
    saved: Value,
    complete: bool,
}

async fn fetch_trades(cg: &Cg, mint: &str) -> TradePages {
    let mut rows: Vec<Value> = Vec::new();
    let mut sample: Option<Arc<Value>> = None;
    let mut cursor: Option<String> = None;
    for _ in 0..TRADE_PAGE_CAP {
        let mut query = "trading_period=7d&per_page=300".to_string();
        if let Some(c) = &cursor {
            query.push_str(&format!("&cursor={}", encode_uri_component(c)));
        }
        let path = format!("/onchain/networks/solana/tokens/{}/trades?{query}", encode_uri_component(mint));
        // Node `cg` default ttl is 90 s.
        let Ok(body) = cg.get(&path, Duration::from_secs(90)).await else {
            // Node `.catch(() => ({ saved: { data: [] }, sample: ... }))`.
            return TradePages { saved: serde_json::json!({ "data": [] }), complete: true };
        };
        if sample.is_none() {
            sample = Some(body.clone());
        }
        if let Some(data) = body.get("data").and_then(Value::as_array) {
            rows.extend(data.iter().cloned());
        }
        let next = next_cursor(&body);
        if next.is_none() || next == cursor {
            return TradePages { saved: serde_json::json!({ "data": rows }), complete: true };
        }
        cursor = next;
    }
    // 10 pages. A longer book stays partial instead of publishing a short count.
    TradePages { saved: sample.map(|s| (*s).clone()).unwrap_or(Value::Null), complete: false }
}

async fn fetch_pools(cg: &Cg, mint: &str) -> Option<Arc<Value>> {
    cg.get(&format!("/onchain/networks/solana/tokens/{}/pools", encode_uri_component(mint)), Duration::from_secs(90)).await.ok()
}

/// Reserve of the Friday close capture (`data/captures/<ET date of the last close>.json`), if it was saved.
fn reserve_at_close(close_at: i64, id: &str) -> Option<f64> {
    let snap = read_json(data_dir().join("captures").join(format!("{}.json", day_key(close_at))))?;
    let pools = snap.get("assets")?.get(id)?.get("pools");
    read_pool(pools).ok()?.reserve_usd
}

// ---------- saved weekends, ledger and book (Node `paths.ts`, `open.ts`, `book.ts`) ----------

fn weekends_dir() -> PathBuf {
    data_dir().join("weekends")
}

fn is_day(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10 && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() })
}

pub fn weekend_days() -> Vec<String> {
    let Ok(entries) = fs::read_dir(weekends_dir()) else { return Vec::new() };
    let mut days: Vec<String> = entries
        .filter_map(|e| {
            let name = e.ok()?.file_name().into_string().ok()?;
            let day = name.strip_suffix(".json")?;
            is_day(day).then(|| day.to_string())
        })
        .collect();
    days.sort();
    days
}

fn read_json(path: PathBuf) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn weekend_file(day: &str) -> PathBuf {
    weekends_dir().join(format!("{day}.json"))
}

fn memo_file(day: &str) -> PathBuf {
    weekends_dir().join(format!("{day}.memo.json"))
}

/// The latest saved weekend that has a Memo with a signature.
pub fn signed_friday() -> Option<String> {
    weekend_days().into_iter().rev().find(|day| {
        read_json(memo_file(day)).and_then(|m| m.get("signature").and_then(Value::as_str).map(|s| !s.is_empty())).unwrap_or(false)
    })
}

pub fn read_ledger() -> Vec<Value> {
    match read_json(data_dir().join("ledger.json")) {
        Some(Value::Array(rows)) => rows,
        _ => Vec::new(),
    }
}

pub fn median(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mid = sorted.len() / 2;
    if sorted.len() % 2 == 1 { Some(sorted[mid]) } else { Some((sorted[mid - 1] + sorted[mid]) / 2.0) }
}

pub fn read_book() -> Value {
    let mut gaps: Vec<(String, Vec<f64>)> = Vec::new();
    let mut days: HashSet<String> = HashSet::new();
    for day in weekend_days() {
        let file = read_json(weekend_file(&day));
        let mut counted = false;
        for asset in file.as_ref().and_then(|f| f.get("assets")).and_then(Value::as_array).into_iter().flatten() {
            let (Some(id), Some(gap)) = (asset.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()), asset.get("gap").and_then(Value::as_f64))
            else {
                continue;
            };
            if !gap.is_finite() {
                continue;
            }
            match gaps.iter_mut().find(|(k, _)| k == id) {
                Some((_, list)) => list.push(gap),
                None => gaps.push((id.to_string(), vec![gap])),
            }
            counted = true;
        }
        if counted {
            days.insert(day);
        }
    }
    let mut checks: HashMap<String, Vec<f64>> = HashMap::new();
    let mut all_checks: Vec<f64> = Vec::new();
    for row in read_ledger() {
        let (Some(id), Some(check)) = (row.get("id").and_then(Value::as_str), row.get("check").and_then(Value::as_f64)) else { continue };
        if !check.is_finite() {
            continue;
        }
        checks.entry(id.to_string()).or_default().push(check);
        all_checks.push(check);
    }
    let mut names = serde_json::Map::new();
    for (id, list) in gaps {
        let Some(median_gap) = median(&list) else { continue };
        names.insert(
            id.clone(),
            serde_json::json!({
                "weeks": list.len(),
                "medianGap": median_gap,
                "medianCheck": median(checks.get(&id).map_or(&[], Vec::as_slice)),
            }),
        );
    }
    serde_json::json!({ "weeks": days.len(), "medianCheck": median(&all_checks), "names": names })
}

/// `GET /weekend`: the latest signed weekend with its Memo, the ledger and the book.
/// Without a signed weekend, the live session desk (same asset shape) with `memo: null`.
pub async fn weekend(cg: &Cg, ids: &[String]) -> Result<Value, ApiError> {
    let ledger = read_ledger();
    let book = read_book();
    if let Some(friday) = signed_friday()
        && let Some(Value::Object(mut w)) = read_json(weekend_file(&friday))
    {
        w.insert("memo".into(), read_json(memo_file(&friday)).unwrap_or(Value::Null));
        w.insert("ledger".into(), Value::Array(ledger));
        w.insert("book".into(), book);
        return Ok(Value::Object(w));
    }
    let mut desk = build_session_desk(cg, ids).await?;
    if let Value::Object(map) = &mut desk {
        map.insert("memo".into(), Value::Null);
        map.insert("ledger".into(), Value::Array(ledger));
        map.insert("book".into(), book);
    }
    Ok(desk)
}

// ---------- live session desk (Node `desk.ts`) ----------

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Pool {
    pub address: Option<String>,
    pub reserve_usd: Option<f64>,
    pub reserve_at_close: Option<f64>,
    pub liquidity_ratio: Option<f64>,
}

#[derive(Serialize, Debug, Clone)]
pub struct SessionIssuer {
    pub name: String,
    pub price: f64,
    pub parity: f64,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ApiLinks {
    pub chart: String,
    pub pools: Option<String>,
    pub trades: Option<String>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionAsset {
    pub id: String,
    pub ticker: String,
    pub name: String,
    pub kind: &'static str,
    pub solana_mint: Option<String>,
    pub session_close: Option<f64>,
    pub close_at: Option<String>,
    pub price_now: Option<f64>,
    pub gap: Option<f64>,
    pub pool: Pool,
    pub trades: Trades,
    pub issuers: Vec<SessionIssuer>,
    pub parity_span: Option<f64>,
    pub spark: Vec<f64>,
    pub image: Option<String>,
    pub coin_id: Option<String>,
    pub tape: Option<PoolCard>,
    pub api: ApiLinks,
}

fn kind_of(asset_type: Option<&str>) -> Option<&'static str> {
    match asset_type {
        Some("stock") => Some("Stock"),
        Some("etf") => Some("ETF"),
        Some("commodity") => Some("Commodity"),
        _ => None,
    }
}

fn tokens_of(detail: &Value) -> &[Value] {
    detail.get("tokens").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn solana_token(detail: &Value) -> Option<&Value> {
    tokens_of(detail).iter().find(|t| t.pointer("/platforms/solana").and_then(Value::as_str).is_some_and(|s| !s.is_empty()))
}

fn same_unit(price: f64, reference: f64) -> bool {
    if !price.is_finite() || price <= 0.0 || !reference.is_finite() || reference <= 0.0 {
        return false;
    }
    let ratio = price / reference;
    ratio > 0.4 && ratio < 2.5
}

/// Node `readIssuers`.
pub fn read_issuers(tokens: &[Value], coins: &[Value], price_now: Option<f64>) -> (Vec<SessionIssuer>, Option<f64>) {
    let Some(price_now) = price_now.filter(|p| *p > 0.0) else { return (Vec::new(), None) };
    let mut by_name: Vec<(String, f64)> = Vec::new();
    for token in tokens {
        let Some(price) = token.get("id").and_then(Value::as_str).and_then(|id| {
            coins.iter().find(|c| c.get("id").and_then(Value::as_str) == Some(id)).and_then(|c| c.get("current_price").and_then(Value::as_f64))
        }) else {
            continue;
        };
        if !price.is_finite() || !same_unit(price, price_now) {
            continue;
        }
        let name = token
            .pointer("/issuer_details/name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| token.get("name").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        match by_name.iter_mut().find(|(n, _)| *n == name) {
            Some(prev) => {
                if (price - price_now).abs() < (prev.1 - price_now).abs() {
                    prev.1 = price;
                }
            }
            None => by_name.push((name, price)),
        }
    }
    // `localeCompare` on ASCII issuer names: case-insensitive first, then byte order.
    by_name.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()).then_with(|| a.0.cmp(&b.0)).then_with(|| a.1.total_cmp(&b.1)));
    let Some(mid) = median(&by_name.iter().map(|(_, p)| *p).collect::<Vec<_>>()) else { return (Vec::new(), None) };
    let issuers: Vec<SessionIssuer> = by_name
        .into_iter()
        .map(|(name, price)| SessionIssuer { name, price, parity: if mid == 0.0 { 0.0 } else { (100.0 * (price - mid)) / mid } })
        .collect();
    let span = issuers.iter().fold(0.0f64, |max, i| max.max(i.parity.abs()));
    (issuers, Some(span))
}

fn price_of(market: &Value) -> Option<f64> {
    market.pointer("/tokenized_market_data/current_price").and_then(Value::as_f64).filter(|p| p.is_finite())
}

fn chart_prices(chart: &Value) -> Vec<(f64, f64)> {
    pairs(chart.get("tokenized_prices"))
}

fn is_flagship_rwa(market: &Value) -> bool {
    let id = market.get("id").and_then(Value::as_str).unwrap_or("");
    let sym = market.get("symbol").and_then(Value::as_str).unwrap_or("").to_uppercase();
    FLAGSHIP_RWAS.contains(&id) || FLAGSHIP_SYMBOLS.contains(&sym.as_str())
}

struct Raw {
    market: Value,
    detail: Value,
    chart: Value,
    proxy_chart: Option<Value>,
    pools: Option<Arc<Value>>,
    ohlcv: Option<Arc<Value>>,
    trades: TradePages,
    coins: Vec<Value>,
}

async fn coins_for(cg: &Cg, tokens: &[Value]) -> Vec<Value> {
    let ids: Vec<&str> = tokens.iter().filter_map(|t| t.get("id").and_then(Value::as_str)).filter(|s| !s.is_empty()).collect();
    if ids.is_empty() {
        return Vec::new();
    }
    let path = format!("/coins/markets?vs_currency=usd&ids={}&per_page=250&precision=full", encode_uri_component(&ids.join(",")));
    cg.get(&path, Duration::from_secs(90)).await.ok().and_then(|v| v.as_array().cloned()).unwrap_or_default()
}

/// Live session desk assets in the MacroStrategy shape. `ids` narrows it to those RWAs (at most 16).
pub async fn build_session_desk_assets(cg: &Cg, ids: &[String]) -> Result<(i64, i64, Vec<SessionAsset>), ApiError> {
    let now = cg.now_ms();
    let close_at = last_session_close(now);
    let wanted: Vec<&str> = ids.iter().map(String::as_str).filter(|s| !s.is_empty()).take(16).collect();
    let per_page = 50;
    let pages: &[u32] = if wanted.is_empty() { &[1] } else { &[1, 2] };
    let mut markets: Vec<Value> = Vec::new();
    for page in pages {
        let batch = cg
            .get(&format!("/rwas/markets?order=volume_desc&per_page={per_page}&page={page}&sparkline=false"), mins(1))
            .await?;
        let rows = batch.as_array().cloned().unwrap_or_default();
        let len = rows.len();
        markets.extend(rows);
        if len < per_page {
            break;
        }
    }
    if wanted.is_empty() {
        let missing: Vec<&str> = FLAGSHIP_RWAS
            .iter()
            .copied()
            .filter(|fid| !markets.iter().any(|m| m.get("id").and_then(Value::as_str) == Some(*fid)))
            .collect();
        if !missing.is_empty()
            && let Ok(extra) = cg
                .get(&format!("/rwas/markets?ids={}&sparkline=false", encode_uri_component(&missing.join(","))), mins(1))
                .await
            && let Some(rows) = extra.as_array()
        {
            for row in rows {
                if let Some(id) = row.get("id").and_then(Value::as_str)
                    && !markets.iter().any(|m| m.get("id").and_then(Value::as_str) == Some(id))
                {
                    markets.push(row.clone());
                }
            }
        }
    }
    let queue: Vec<Value> = if wanted.is_empty() {
        markets
            .into_iter()
            .enumerate()
            .filter(|(idx, m)| *idx < 24 || is_flagship_rwa(m))
            .map(|(_, m)| m)
            .collect()
    } else {
        markets.into_iter().filter(|m| m.get("id").and_then(Value::as_str).is_some_and(|id| wanted.contains(&id))).collect()
    };
    // Details are fetched in parallel (they only say which chains a token lives on, so they keep for an hour);
    // flagship RWAs are guaranteed slots alongside the top-volume Solana names up to TABLE_LIMIT.
    let queue_ref = &queue;
    let details: Vec<Value> = map_pool(queue.len(), DETAIL_PARALLEL, |i| {
        async move {
            match queue_ref[i].get("id").and_then(Value::as_str) {
                Some(id) => cg
                    .get(&format!("/rwas/{id}?tokens=true"), mins(DETAIL_TTL_MINUTES))
                    .await
                    .map(|d| (*d).clone())
                    .unwrap_or(serde_json::json!({ "tokens": [] })),
                None => serde_json::json!({ "tokens": [] }),
            }
        }
        .boxed()
    })
    .await;
    let mut flagship_picked: Vec<(Value, Value)> = Vec::new();
    let mut other_picked: Vec<(Value, Value)> = Vec::new();
    for (market, detail) in queue.into_iter().zip(details) {
        if market.get("id").and_then(Value::as_str).is_none() || solana_token(&detail).is_none() {
            continue;
        }
        if wanted.is_empty() && is_flagship_rwa(&market) {
            flagship_picked.push((market, detail));
        } else {
            other_picked.push((market, detail));
        }
    }
    let mut picked: Vec<(Value, Value)> = if wanted.is_empty() {
        let mut combined = flagship_picked;
        combined.extend(other_picked);
        combined.truncate(TABLE_LIMIT);
        combined
    } else {
        other_picked
    };
    if picked.len() > TABLE_LIMIT && wanted.is_empty() {
        picked.truncate(TABLE_LIMIT);
    }
    let picked_ref = &picked;
    let raws: Vec<Raw> = map_pool(picked.len(), 4, |i| {
        async move {
            let (market, detail) = &picked_ref[i];
            let id = market.get("id").and_then(Value::as_str).unwrap_or("");
            let mint = solana_token(detail).and_then(|t| t.pointer("/platforms/solana")).and_then(Value::as_str).unwrap_or("").to_string();
            let chart_path = format!("/rwas/{id}/market_chart?days=8&interval=hourly");
            let (chart, pools, trades, coins) = tokio::join!(
                cg.get(&chart_path, mins(5)),
                fetch_pools(cg, &mint),
                fetch_trades(cg, &mint),
                coins_for(cg, tokens_of(detail)),
            );
            let pool_addr = read_pool(pools.as_deref()).ok().and_then(|hit| hit.address).filter(|a| is_base58_address(a));
            let ohlcv = match pool_addr {
                Some(addr) => cg
                    .get(&format!("/onchain/networks/solana/pools/{addr}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base"), Duration::from_secs(60))
                    .await
                    .ok(),
                None => None,
            };
            let onchain_daily_count = ohlcv
                .as_deref()
                .and_then(|b| read_ohlcv_list(b).ok())
                .map_or(0, |parsed| closed_candles(parsed, now, 86_400).len());
            let proxy_chart = if onchain_daily_count < MIN_CLOSED_CANDLES {
                cg.get(&format!("/rwas/{id}/market_chart?days=35&interval=hourly"), mins(5))
                    .await
                    .ok()
                    .map(|c| (*c).clone())
            } else {
                None
            };
            Raw {
                market: market.clone(),
                detail: detail.clone(),
                chart: chart.map(|c| (*c).clone()).unwrap_or(Value::Null),
                proxy_chart,
                pools,
                ohlcv,
                trades,
                coins,
            }
        }
        .boxed()
    })
    .await;

    let mut assets: Vec<SessionAsset> = Vec::new();
    for raw in &raws {
        let Some(kind) = kind_of(raw.market.get("asset_type").and_then(Value::as_str)) else { continue };
        let Some(token) = solana_token(&raw.detail) else { continue };
        let mint = token.pointer("/platforms/solana").and_then(Value::as_str).unwrap_or("").to_string();
        let pool = read_pool(raw.pools.as_deref()).map_err(|_| pool_shape_error())?;
        let price_now = price_of(&raw.market);
        let session_close = nearest(&chart_prices(&raw.chart), close_at as f64, Side::Before).filter(|v| *v > 0.0);
        let gap = match (price_now, session_close) {
            (Some(p), Some(c)) if c > 0.0 && p.is_finite() => Some((100.0 * (p - c)) / c),
            _ => None,
        };
        let (issuers, parity_span) = read_issuers(tokens_of(&raw.detail), &raw.coins, price_now);
        let prices: Vec<f64> = chart_prices(&raw.chart).into_iter().map(|p| p.1).filter(|v| v.is_finite()).collect();
        let spark = prices[prices.len().saturating_sub(36)..].to_vec();
        let origin = cg.origin();
        let m = encode_uri_component(&mint);
        let id = raw.market.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let ticker = raw.market.get("symbol").and_then(Value::as_str).unwrap_or("").to_uppercase();
        let onchain_daily = match (pool.address.as_ref(), raw.ohlcv.as_deref()) {
            (Some(_), Some(ohlcv_body)) => read_ohlcv_list(ohlcv_body)
                .map(|parsed| closed_candles(parsed, now, 86_400))
                .unwrap_or_default(),
            _ => Vec::new(),
        };
        let proxy_daily = raw
            .proxy_chart
            .as_ref()
            .map(|c| candles_from_market_chart(c, 86_400, now))
            .unwrap_or_default();

        let ctx = TapeContext {
            reserve_usd: pool.reserve_usd,
            gap_pct: gap,
            off_hours: !in_regular_session(now),
            parity_span,
            volume_unreliable: false,
        };
        let tape = if onchain_daily.len() >= MIN_CLOSED_CANDLES {
            let addr = pool.address.as_ref().expect("onchain_daily requires pool address");
            let reading = score_tape(&onchain_daily, ctx);
            let prev_close = onchain_daily.len().checked_sub(2).map(|idx| fmt_price(onchain_daily[idx].c));
            let previous = match (prev_close, reading.range_low, reading.range_high) {
                (Some(pc), Some(lo), Some(hi)) => format!("Prev close {pc} · 20d {}–{}", fmt_price(lo), fmt_price(hi)),
                (Some(pc), _, _) => format!("Prev close {pc}"),
                _ => String::new(),
            };
            let note = "Solana DEX pool (on-chain). Not the NYSE tape.".to_string();
            let ohlcv_url = format!("{origin}/onchain/networks/solana/pools/{addr}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base");
            Some(reading.into_pool_card(addr.clone(), format!("{ticker} pool"), previous, ohlcv_url, Some("coingecko-onchain"), Some(note)))
        } else if !proxy_daily.is_empty() && proxy_daily.len() >= onchain_daily.len() {
            let reading = score_tape(&proxy_daily, ctx);
            let prev_close = proxy_daily.len().checked_sub(2).map(|idx| fmt_price(proxy_daily[idx].c));
            let previous = match (prev_close, reading.range_low, reading.range_high) {
                (Some(pc), Some(lo), Some(hi)) => format!("Prev close {pc} · 20d {}–{}", fmt_price(lo), fmt_price(hi)),
                (Some(pc), _, _) => format!("Prev close {pc}"),
                _ => String::new(),
            };
            let note = if proxy_daily.len() < MIN_CLOSED_CANDLES {
                closed_candle_note(proxy_daily.len())
            } else {
                "CoinGecko RWA tokenized market_chart (proxy, <20d on-chain pool history).".to_string()
            };
            let ohlcv_url = format!("{origin}/rwas/{id}/market_chart?days=35&interval=hourly");
            Some(reading.into_pool_card(
                pool.address.clone().unwrap_or_default(),
                format!("{ticker} tokenized proxy"),
                previous,
                ohlcv_url,
                Some("coingecko-rwa-proxy"),
                Some(note),
            ))
        } else if !onchain_daily.is_empty() {
            let addr = pool.address.as_ref().expect("onchain_daily requires pool address");
            let reading = score_tape(&onchain_daily, ctx);
            let prev_close = onchain_daily.len().checked_sub(2).map(|idx| fmt_price(onchain_daily[idx].c));
            let previous = prev_close.map_or_else(String::new, |pc| format!("Prev close {pc}"));
            let note = closed_candle_note(onchain_daily.len());
            let ohlcv_url = format!("{origin}/onchain/networks/solana/pools/{addr}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base");
            Some(reading.into_pool_card(addr.clone(), format!("{ticker} pool"), previous, ohlcv_url, Some("coingecko-onchain"), Some(note)))
        } else {
            None
        };
        assets.push(SessionAsset {
            id: id.clone(),
            ticker,
            name: raw.market.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            kind,
            solana_mint: Some(mint.clone()),
            session_close,
            close_at: Some(iso_ms(close_at)),
            price_now,
            gap,
            pool: {
                let at_close = reserve_at_close(close_at, &id);
                Pool { address: pool.address, reserve_usd: pool.reserve_usd, reserve_at_close: at_close, liquidity_ratio: liquidity_ratio(pool.reserve_usd, at_close) }
            },
            trades: read_trades(Some(&raw.trades.saved), close_at, raw.trades.complete),
            issuers,
            parity_span,
            spark,
            image: https(raw.market.get("image").and_then(Value::as_str)),
            coin_id: token.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
            tape,
            api: ApiLinks {
                chart: format!("{origin}/rwas/{id}/market_chart?days=8&interval=hourly"),
                pools: Some(format!("{origin}/onchain/networks/solana/tokens/{m}/pools")),
                trades: Some(format!("{origin}/onchain/networks/solana/tokens/{m}/trades?trading_period=7d&per_page=300")),
            },
        });
    }
    assets.sort_by(|a, b| a.id.cmp(&b.id));
    Ok((now, close_at, assets))
}

/// Live session desk in the MacroStrategy shape. `ids` narrows it to those RWAs (at most 16).
pub async fn build_session_desk(cg: &Cg, ids: &[String]) -> Result<Value, ApiError> {
    let (now, close_at, assets) = build_session_desk_assets(cg, ids).await?;
    Ok(serde_json::json!({
        "source": "coingecko",
        "fetchedAt": iso_ms(now),
        "session": desk_session(now),
        "closeAt": iso_ms(close_at),
        "nextOpenAt": iso_ms(next_session_open(now)),
        "assets": assets,
    }))
}

pub fn iso_ms(ms: i64) -> String {
    iso(Timestamp::from_millisecond(ms).unwrap_or(Timestamp::UNIX_EPOCH))
}

#[cfg(test)]
mod ported_tests {
    use super::*;
    use crate::session::et_instant;
    use serde_json::json;

    #[test]
    fn median_uses_the_middle_of_an_odd_list_and_the_mean_of_the_two_middle_values() {
        assert_eq!(median(&[3.0, 1.0, 2.0]), Some(2.0));
        assert_eq!(median(&[1.0, 3.0]), Some(2.0));
        assert_eq!(median(&[]), None);
    }

    #[test]
    fn pool_pick_uses_the_largest_numeric_reserve_in_usd() {
        let body = json!({"data": [
            {"attributes": {"address": "small", "reserve_in_usd": "10"}},
            {"attributes": {"address": "big", "reserve_in_usd": "40.5"}},
        ]});
        assert_eq!(read_pool(Some(&body)), Ok(PoolHit { address: Some("big".into()), reserve_usd: Some(40.5) }));
    }

    #[test]
    fn an_empty_pool_list_is_not_a_reserve() {
        let body = json!({"data": []});
        assert_eq!(read_pool(Some(&body)), Ok(PoolHit { address: None, reserve_usd: None }));
        assert_eq!(read_pool(None), Ok(PoolHit { address: None, reserve_usd: None }));
    }

    #[test]
    fn a_pool_body_without_the_reserve_keys_stops() {
        assert_eq!(read_pool(Some(&json!({"data": [{"attributes": {"liquidity": 1}}]}))), Err(PoolShapeError));
        assert_eq!(read_pool(Some(&json!({"pools": []}))), Err(PoolShapeError));
    }

    #[test]
    fn liquidity_ratio_needs_two_positive_reserves() {
        assert_eq!(liquidity_ratio(Some(50.0), Some(25.0)), Some(2.0));
        assert_eq!(liquidity_ratio(Some(50.0), None), None);
        assert_eq!(liquidity_ratio(Some(0.0), Some(25.0)), None);
    }

    #[test]
    fn trades_stay_null_unless_the_sample_crosses_the_close() {
        let close = et_instant(2026, 12, 4, 16, 0);
        let at = |t: i64| iso_ms(t);
        let only_after = json!({"data": [{"attributes": {"block_timestamp": at(et_instant(2026, 12, 5, 12, 0))}}]});
        assert_eq!(read_trades(Some(&only_after), close, true), PARTIAL);
        let crossed = json!({"data": [
            {"attributes": {"block_timestamp": at(et_instant(2026, 12, 4, 10, 0))}},
            {"attributes": {"block_timestamp": at(et_instant(2026, 12, 4, 18, 0))}},
            {"attributes": {"block_timestamp": at(et_instant(2026, 12, 5, 12, 0))}},
            {"attributes": {"block_timestamp": at(et_instant(2026, 12, 7, 10, 0))}},
        ]});
        assert_eq!(read_trades(Some(&crossed), close, true), Trades { off_hours: Some(2), session: Some(1), partial: false });
        assert_eq!(read_trades(Some(&crossed), close, false), PARTIAL);
    }

    #[test]
    fn early_close_on_27_nov_2026_is_13_et() {
        assert_eq!(last_session_close(et_instant(2026, 11, 27, 12, 0)), et_instant(2026, 11, 25, 16, 0));
        assert_eq!(last_session_close(et_instant(2026, 11, 27, 13, 0)), et_instant(2026, 11, 27, 13, 0));
        assert_eq!(last_session_close(et_instant(2026, 11, 27, 14, 0)), et_instant(2026, 11, 27, 13, 0));
        assert!(in_regular_session(et_instant(2026, 11, 27, 12, 0)));
        assert!(!in_regular_session(et_instant(2026, 11, 27, 13, 0)));
    }

    #[test]
    fn desk_session_is_weekend_on_saturday_and_sunday() {
        assert_eq!(desk_session(et_instant(2026, 12, 5, 12, 0)), "weekend");
        assert_eq!(desk_session(et_instant(2026, 12, 6, 12, 0)), "weekend");
        assert_eq!(desk_session(et_instant(2026, 12, 4, 13, 0)), "open");
        assert_eq!(desk_session(et_instant(2026, 12, 4, 16, 0)), "closed");
    }

    #[test]
    fn issuers_stay_empty_when_nobody_passes_the_unit_filter() {
        let tokens = vec![json!({"id": "a", "name": "Gram", "issuer_details": {"name": "Gram"}})];
        let coins = vec![json!({"id": "a", "current_price": 100.0})];
        let (issuers, span) = read_issuers(&tokens, &coins, Some(10.0));
        assert!(issuers.is_empty());
        assert_eq!(span, None);
    }
}

#[cfg(test)]
mod phase1_tests {
    use super::*;
    use crate::cg::CgError;
    use serde_json::json;

    const ORIGIN: &str = "https://pro-api.coingecko.com/api/v3";

    fn ok(v: Value) -> Result<Arc<Value>, CgError> {
        Ok(Arc::new(v))
    }

    fn bullish_ohlcv_rows(start_sec: i64) -> Vec<Value> {
        let day = 86_400;
        let mut rows = Vec::with_capacity(20);
        for i in 0..14 {
            let b = 100.0 + (i as f64) * 0.25;
            rows.push(json!([start_sec + i as i64 * day, b, b + 1.1, b - 0.8, b + 0.2, 1_000.0]));
        }
        rows.push(json!([start_sec + 14 * day, 103.5, 104.5, 103.0, 104.2, 1_100.0]));
        rows.push(json!([start_sec + 15 * day, 104.3, 111.0, 104.0, 110.5, 2_100.0]));
        rows.push(json!([start_sec + 16 * day, 110.5, 116.0, 107.5, 115.0, 2_300.0]));
        rows.push(json!([start_sec + 17 * day, 115.0, 117.0, 112.0, 113.0, 1_300.0]));
        rows.push(json!([start_sec + 18 * day, 113.0, 113.5, 108.0, 108.5, 1_200.0]));
        rows.push(json!([start_sec + 19 * day, 107.5, 108.0, 99.5, 106.2, 2_800.0]));
        rows
    }

    #[tokio::test]
    async fn build_session_desk_populates_asset_tape_and_enforces_thin_pool_guardrail() {
        let now_ms = et_instant(2026, 12, 5, 12, 0); // Saturday
        let start_sec = now_ms / 1000 - 25 * 86_400;
        let close_ms = last_session_close(now_ms);
        let mint_ok = "So11111111111111111111111111111111111111112";
        let mint_thin = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
        let pool_ok = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
        let pool_thin = "2yfN16vb3Fmmj7uFYPbfzyvYNAvSxEtNyd1dtXzzPvEx";

        let mut r = HashMap::new();
        r.insert(
            "/rwas/markets?order=volume_desc&per_page=50&page=1&sparkline=false".into(),
            ok(json!([
                {"id": "nvidia", "symbol": "nvda", "name": "Nvidia", "asset_type": "stock", "tokenized_market_data": {"current_price": 106.2}},
                {"id": "apple", "symbol": "aapl", "name": "Apple", "asset_type": "stock", "tokenized_market_data": {"current_price": 106.2}},
            ])),
        );
        r.insert(
            "/rwas/nvidia?tokens=true".into(),
            ok(json!({"tokens": [{"id": "nvdax", "name": "Backed NVDA", "platforms": {"solana": mint_ok}}]})),
        );
        r.insert(
            "/rwas/apple?tokens=true".into(),
            ok(json!({"tokens": [{"id": "aaplx", "name": "Backed AAPL", "platforms": {"solana": mint_thin}}]})),
        );
        r.insert(
            "/rwas/nvidia/market_chart?days=8&interval=hourly".into(),
            ok(json!({"tokenized_prices": [[close_ms - 60_000, 108.0], [now_ms - 60_000, 106.2]]})),
        );
        r.insert(
            "/rwas/apple/market_chart?days=8&interval=hourly".into(),
            ok(json!({"tokenized_prices": [[close_ms - 60_000, 108.0], [now_ms - 60_000, 106.2]]})),
        );
        r.insert(
            format!("/onchain/networks/solana/tokens/{mint_ok}/pools"),
            ok(json!({"data": [{"attributes": {"address": pool_ok, "reserve_in_usd": "250000"}}]})),
        );
        r.insert(
            format!("/onchain/networks/solana/tokens/{mint_thin}/pools"),
            ok(json!({"data": [{"attributes": {"address": pool_thin, "reserve_in_usd": "4000"}}]})),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool_ok}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base"),
            ok(json!({"data": {"attributes": {"ohlcv_list": bullish_ohlcv_rows(start_sec)}}})),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool_thin}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base"),
            ok(json!({"data": {"attributes": {"ohlcv_list": bullish_ohlcv_rows(start_sec)}}})),
        );

        let cg = Cg::replay(r, now_ms, ORIGIN);
        let desk = build_session_desk(&cg, &[]).await.expect("session desk builds");
        let assets = desk["assets"].as_array().unwrap();
        assert_eq!(assets.len(), 2);

        let aapl = assets.iter().find(|a| a["id"] == "apple").unwrap();
        assert!(aapl["tape"].is_object());
        assert!(aapl["tape"]["side"].is_null());
        assert_eq!(aapl["tape"]["risk"], "Thin pool liquidity (<$10k USD).");

        let nvda = assets.iter().find(|a| a["id"] == "nvidia").unwrap();
        assert_eq!(nvda["tape"]["side"], "long");
        assert!(nvda["tape"]["score"].as_u64().unwrap() >= 70);
        assert!(nvda["tape"]["level"].as_f64().unwrap() < nvda["tape"]["entry"].as_f64().unwrap());
        assert!(nvda["tape"]["factors"]["manipulation"].as_u64().unwrap() > 0);
    }

    #[tokio::test]
    async fn rwa_with_fewer_than_twenty_onchain_candles_falls_back_to_rwa_market_chart_and_includes_flagships() {
        let now_ms = et_instant(2026, 12, 5, 12, 0);
        let day = 86_400;
        let base_day = (now_ms / 1000) - ((now_ms / 1000).rem_euclid(day)) - 25 * day;
        let close_ms = last_session_close(now_ms);
        let mint_ok = "So11111111111111111111111111111111111111112";
        let mint_short = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
        let pool_short = "2yfN16vb3Fmmj7uFYPbfzyvYNAvSxEtNyd1dtXzzPvEx";

        // Build 15 non-flagship RWAs ahead of MSTR so TABLE_LIMIT=12 would drop MSTR without flagship priority.
        let mut markets: Vec<Value> = (0..14)
            .map(|i| {
                json!({
                    "id": if i == 0 { "anthropic".to_string() } else { format!("other-{i}") },
                    "symbol": if i == 0 { "ant".to_string() } else { format!("oth{i}") },
                    "name": format!("Other {i}"),
                    "asset_type": "stock",
                    "tokenized_market_data": {"current_price": 115.6}
                })
            })
            .collect();
        markets.push(json!({
            "id": "microstrategy",
            "symbol": "mstr",
            "name": "Strategy",
            "asset_type": "stock",
            "tokenized_market_data": {"current_price": 350.0}
        }));

        let mut r = HashMap::new();
        r.insert("/rwas/markets?order=volume_desc&per_page=50&page=1&sparkline=false".into(), ok(Value::Array(markets)));

        let mut hourly_prices = Vec::new();
        let mut hourly_vols = Vec::new();
        for d in 0..26 {
            for h in [2, 12, 22] {
                let ts_ms = (base_day + d * day + h * 3_600) as f64 * 1000.0;
                let p = 100.0 + d as f64 * 0.4 + (h as f64 - 12.0) * 0.05;
                hourly_prices.push(json!([ts_ms, p]));
                hourly_vols.push(json!([ts_ms, 120_000.0]));
            }
        }
        let proxy_chart = json!({ "tokenized_prices": hourly_prices, "tokenized_total_volumes": hourly_vols });

        for i in 0..14 {
            let id = if i == 0 { "anthropic".to_string() } else { format!("other-{i}") };
            let mint = if i == 0 { mint_short } else { mint_ok };
            r.insert(format!("/rwas/{id}?tokens=true"), ok(json!({"tokens": [{"id": format!("{id}-sol"), "platforms": {"solana": mint}}]})));
            r.insert(
                format!("/rwas/{id}/market_chart?days=8&interval=hourly"),
                ok(json!({"tokenized_prices": [[close_ms - 60_000, 115.0], [now_ms - 60_000, 115.6]]})),
            );
            r.insert(format!("/rwas/{id}/market_chart?days=35&interval=hourly"), ok(proxy_chart.clone()));
        }
        r.insert("/rwas/microstrategy?tokens=true".into(), ok(json!({"tokens": [{"id": "mstrx", "platforms": {"solana": mint_ok}}]})));
        r.insert(
            "/rwas/microstrategy/market_chart?days=8&interval=hourly".into(),
            ok(json!({"tokenized_prices": [[close_ms - 60_000, 340.0], [now_ms - 60_000, 350.0]]})),
        );
        r.insert("/rwas/microstrategy/market_chart?days=35&interval=hourly".into(), ok(proxy_chart.clone()));

        // ANT has a pool with only 19 daily candles on-chain.
        r.insert(
            format!("/onchain/networks/solana/tokens/{mint_short}/pools"),
            ok(json!({"data": [{"attributes": {"address": pool_short, "reserve_in_usd": "80000"}}]})),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool_short}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base"),
            ok(json!({"data": {"attributes": {"ohlcv_list": bullish_ohlcv_rows(base_day).into_iter().take(19).collect::<Vec<_>>()}}})),
        );
        // Other mint has no pool at all -> falls back to coingecko-rwa-proxy too.
        r.insert(format!("/onchain/networks/solana/tokens/{mint_ok}/pools"), ok(json!({"data": []})));

        let cg = Cg::replay(r, now_ms, ORIGIN);
        let desk = build_session_desk(&cg, &[]).await.expect("session desk builds");
        let assets = desk["assets"].as_array().unwrap();
        assert_eq!(assets.len(), TABLE_LIMIT);
        assert!(assets.iter().any(|a| a["id"] == "microstrategy"), "flagship MSTR must be included");
        let ant = assets.iter().find(|a| a["id"] == "anthropic").expect("ANT included");
        assert_eq!(ant["tape"]["source"], "coingecko-rwa-proxy");
        assert!(ant["tape"]["score"].as_u64().unwrap() > 0);
        assert!(ant["tape"]["atr"].as_f64().is_some());
    }
}
