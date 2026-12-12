//! `GET /tape?tf=15m|1h|4h|1d|1w|1M&pool=|coin=|rwa=&label=`: closed candles of a Solana pool
//! from CoinGecko onchain OHLCV (with automatic CoinGecko global spot OHLC fallback for coins
//! without a qualifying Solana pool, and optional RWA tokenized chart fallback), scored via
//! `analytics::score_tape`.
use std::{
    collections::BTreeMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use jiff::{Timestamp, civil::Date, tz::TimeZone};
use serde::Serialize;
use serde_json::Value;

use crate::{
    analytics::{self, Factors, Paint, TapeContext, TapeReading, closed_candle_note},
    cg::Cg,
    desk::pairs,
    sessiondesk::{ApiError, encode_uri_component},
};

const DAY: i64 = 86_400;
const HOUR: i64 = 3_600;
const MIN15: i64 = 15 * 60;

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct Candle {
    pub t: i64,
    pub o: f64,
    pub h: f64,
    pub l: f64,
    pub c: f64,
    pub v: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Timeframe {
    Min15,
    Hour1,
    Hour4,
    Day,
    Week,
    Month,
}

impl Timeframe {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "15m" => Some(Self::Min15),
            "1h" => Some(Self::Hour1),
            "4h" => Some(Self::Hour4),
            "1d" => Some(Self::Day),
            "1w" => Some(Self::Week),
            "1M" => Some(Self::Month),
            _ => None,
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Min15 => "15m",
            Self::Hour1 => "1h",
            Self::Hour4 => "4h",
            Self::Day => "1d",
            Self::Week => "1w",
            Self::Month => "1M",
        }
    }
    pub fn step(self) -> i64 {
        match self {
            Self::Min15 => MIN15,
            Self::Hour1 => HOUR,
            Self::Hour4 => 4 * HOUR,
            Self::Day => DAY,
            Self::Week => 7 * DAY,
            Self::Month => 30 * DAY,
        }
    }
    pub fn is_intraday(self) -> bool {
        matches!(self, Self::Min15 | Self::Hour1 | Self::Hour4)
    }
    fn onchain_path(self, pool: &str) -> String {
        match self {
            Self::Min15 => format!("/onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=15&limit=240&currency=usd&token=base"),
            Self::Hour1 => format!("/onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=240&currency=usd&token=base"),
            Self::Hour4 => format!("/onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=4&limit=240&currency=usd&token=base"),
            Self::Day => format!("/onchain/networks/solana/pools/{pool}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base"),
            Self::Week | Self::Month => format!("/onchain/networks/solana/pools/{pool}/ohlcv/day?aggregate=1&limit=1000&currency=usd&token=base"),
        }
    }
}

fn utc_date(t: i64) -> Date {
    Timestamp::from_second(t).unwrap_or(Timestamp::UNIX_EPOCH).to_zoned(TimeZone::UTC).date()
}

fn day_start(d: Date) -> i64 {
    d.to_zoned(TimeZone::UTC).map(|z| z.timestamp().as_second()).unwrap_or(0)
}

fn bucket(candles: &[Candle], key_of: impl Fn(i64) -> i64) -> Vec<Candle> {
    let mut groups: BTreeMap<i64, Candle> = BTreeMap::new();
    for candle in candles {
        let key = key_of(candle.t);
        match groups.get_mut(&key) {
            None => {
                groups.insert(key, Candle { t: key, ..*candle });
            }
            Some(prev) => {
                prev.h = prev.h.max(candle.h);
                prev.l = prev.l.min(candle.l);
                prev.c = candle.c;
                prev.v += candle.v;
            }
        }
    }
    groups.into_values().collect()
}

fn week_open(t: i64) -> i64 {
    let d = utc_date(t);
    day_start(d) - i64::from(d.weekday().to_monday_zero_offset()) * DAY
}

fn month_open(t: i64) -> i64 {
    let d = utc_date(t);
    Date::new(d.year(), d.month(), 1).map(day_start).unwrap_or(t)
}

pub fn closed_weeks(candles: &[Candle], now_ms: i64) -> Vec<Candle> {
    let now = now_ms.div_euclid(1000);
    bucket(candles, week_open).into_iter().filter(|c| c.t + 7 * DAY <= now).collect()
}

pub fn closed_months(candles: &[Candle], now_ms: i64) -> Vec<Candle> {
    let now = now_ms.div_euclid(1000);
    bucket(candles, month_open)
        .into_iter()
        .filter(|c| {
            let d = utc_date(c.t);
            let (y, m) = if d.month() == 12 { (d.year() + 1, 1) } else { (d.year(), d.month() + 1) };
            Date::new(y, m, 1).map(|n| day_start(n) <= now).unwrap_or(false)
        })
        .collect()
}

pub fn read_ohlcv_list(body: &Value) -> Result<Vec<Candle>, String> {
    let data = body.get("data").ok_or("OHLCV sin data.")?;
    let attributes = data.get("attributes").ok_or("OHLCV sin attributes.")?;
    let list = attributes.get("ohlcv_list").and_then(Value::as_array).ok_or("OHLCV sin ohlcv_list.")?;
    let mut candles = Vec::new();
    for row in list {
        let Some(row) = row.as_array().filter(|r| r.len() >= 6) else { continue };
        let n = |i: usize| row[i].as_f64().or_else(|| row[i].as_str().and_then(|s| s.trim().parse().ok()));
        let (Some(t), Some(o), Some(h), Some(l), Some(c), Some(v)) = (n(0), n(1), n(2), n(3), n(4), n(5)) else { continue };
        if ![t, o, h, l, c, v].iter().all(|x| x.is_finite()) {
            continue;
        }
        if h < o.max(c).max(l) || l > o.min(c).min(h) {
            continue;
        }
        candles.push(Candle { t: t as i64, o, h, l, c, v });
    }
    if candles.is_empty() {
        return Err("OHLCV vacío.".into());
    }
    Ok(candles)
}

pub fn closed_candles(mut candles: Vec<Candle>, now_ms: i64, step_sec: i64) -> Vec<Candle> {
    let now_sec = now_ms.div_euclid(1000);
    candles.retain(|c| c.t + step_sec <= now_sec);
    candles.sort_by_key(|c| c.t);
    candles
}

pub fn is_base58_address(s: &str) -> bool {
    (32..=44).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() && !matches!(b, b'0' | b'O' | b'I' | b'l'))
}

type PoolCache = Mutex<Vec<(String, Instant, String, String, f64)>>;
static POOLS: PoolCache = Mutex::new(Vec::new());

fn cg_error(e: crate::cg::CgError) -> ApiError {
    ApiError::from(e)
}

fn fail(message: &str) -> ApiError {
    ApiError { status: 502, message: message.into() }
}

fn parse_reserve(row: &Value) -> Option<f64> {
    row.pointer("/attributes/reserve_in_usd")
        .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
        .filter(|r| r.is_finite() && *r >= 0.0)
}

struct CoinPool {
    address: String,
    label: String,
    reserve_usd: f64,
    prefetched: Option<Vec<Candle>>,
}

async fn pool_for_coin(cg: &Cg, coin_id: &str, tf: Timeframe) -> Result<Option<CoinPool>, ApiError> {
    let cache_key = format!("{coin_id}:{}", if tf.is_intraday() { "intra" } else { "day" });
    if !cg.is_replay() {
        let cache = POOLS.lock().unwrap();
        if let Some((_, at, address, label, reserve_usd)) = cache.iter().find(|(id, ..)| id == &cache_key)
            && at.elapsed() < Duration::from_secs(5 * 60)
        {
            return Ok(Some(CoinPool {
                address: address.clone(),
                label: label.clone(),
                reserve_usd: *reserve_usd,
                prefetched: None,
            }));
        }
    }
    let coin = cg
        .get(
            &format!("/coins/{}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false", encode_uri_component(coin_id)),
            Duration::from_secs(5 * 60),
        )
        .await
        .map_err(cg_error)?;
    let listed = coin.pointer("/platforms/solana").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let mint = listed.unwrap_or_else(|| if coin_id == "solana" { "So11111111111111111111111111111111111111112".into() } else { String::new() });
    if mint.is_empty() {
        return Ok(None);
    }
    let Ok(body) = cg
        .get(&format!("/onchain/networks/solana/tokens/{}/pools?page=1", encode_uri_component(&mint)), Duration::from_secs(5 * 60))
        .await
    else {
        return Ok(None);
    };
    let wanted = format!("solana_{mint}");
    let mut ranked: Vec<(String, String, f64)> = body
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let address = row.pointer("/attributes/address").and_then(Value::as_str).unwrap_or("").to_string();
            let label = row.pointer("/attributes/name").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(coin_id).to_string();
            let reserve = parse_reserve(row).unwrap_or(f64::NAN);
            let base = row.pointer("/relationships/base_token/data/id").and_then(Value::as_str) == Some(wanted.as_str());
            (base && !address.is_empty() && reserve >= analytics::MIN_POOL_RESERVE_USD).then_some((address, label, reserve))
        })
        .collect();
    ranked.sort_by(|a, b| b.2.total_cmp(&a.2));
    ranked.truncate(4);
    let probe_step = if tf.is_intraday() { tf.step() } else { DAY };
    let probe_ttl = if tf.is_intraday() { Duration::from_secs(30) } else { Duration::from_secs(60) };
    for (address, label, reserve_usd) in ranked {
        let path = if tf.is_intraday() {
            tf.onchain_path(&address)
        } else {
            Timeframe::Day.onchain_path(&address)
        };
        let candles = match cg.get(&path, probe_ttl).await {
            Ok(payload) => read_ohlcv_list(&payload).map(|l| closed_candles(l, cg.now_ms(), probe_step)).unwrap_or_default(),
            Err(_) => Vec::new(),
        };
        if candles.len() < analytics::MIN_CLOSED_CANDLES {
            continue;
        }
        if !cg.is_replay() {
            let mut cache = POOLS.lock().unwrap();
            cache.retain(|(id, ..)| id != &cache_key);
            cache.push((cache_key, Instant::now(), address.clone(), label.clone(), reserve_usd));
        }
        let prefetched = (tf == Timeframe::Day || tf.is_intraday()).then_some(candles);
        return Ok(Some(CoinPool { address, label, reserve_usd, prefetched }));
    }
    Ok(None)
}

async fn fetch_pool_reserve(cg: &Cg, address: &str) -> Option<f64> {
    let path = format!("/onchain/networks/solana/pools/{address}");
    let body = cg.get(&path, Duration::from_secs(5 * 60)).await.ok()?;
    parse_reserve(body.get("data")?)
}

pub fn read_spot_ohlc(ohlc_body: &Value, chart_body: Option<&Value>) -> Result<Vec<Candle>, String> {
    let rows = ohlc_body.as_array().ok_or("Spot OHLC sin arreglo.")?;
    let mut daily_vols: BTreeMap<i64, f64> = BTreeMap::new();
    if let Some(vols) = chart_body.and_then(|c| c.get("total_volumes")).and_then(Value::as_array) {
        for pair in vols {
            let Some(arr) = pair.as_array().filter(|a| a.len() >= 2) else { continue };
            let (Some(ts_raw), Some(vol)) = (arr[0].as_f64(), arr[1].as_f64()) else { continue };
            if !ts_raw.is_finite() || !vol.is_finite() || vol < 0.0 {
                continue;
            }
            let ts_sec = if ts_raw > 10_000_000_000.0 { (ts_raw / 1000.0).floor() as i64 } else { ts_raw as i64 };
            let day = day_start(utc_date(ts_sec));
            daily_vols.insert(day, vol);
        }
    }

    let mut candles = Vec::new();
    for row in rows {
        let Some(row) = row.as_array().filter(|r| r.len() >= 5) else { continue };
        let n = |i: usize| row[i].as_f64().or_else(|| row[i].as_str().and_then(|s| s.trim().parse().ok()));
        let (Some(raw_t), Some(o), Some(h), Some(l), Some(c)) = (n(0), n(1), n(2), n(3), n(4)) else { continue };
        if ![raw_t, o, h, l, c].iter().all(|x| x.is_finite()) {
            continue;
        }
        if h < o.max(c).max(l) || l > o.min(c).min(h) {
            continue;
        }
        let t = if raw_t > 10_000_000_000.0 { (raw_t / 1000.0).floor() as i64 } else { raw_t as i64 };
        candles.push(Candle { t, o, h, l, c, v: 0.0 });
    }
    if candles.is_empty() {
        return Err("Spot OHLC vacío.".into());
    }
    candles.sort_by_key(|c| c.t);
    // Deduplicate identical timestamps, keeping the latest record.
    let mut deduped: Vec<Candle> = Vec::with_capacity(candles.len());
    for c in candles {
        if let Some(last) = deduped.last_mut().filter(|prev| prev.t == c.t) {
            *last = c;
        } else {
            deduped.push(c);
        }
    }
    if !daily_vols.is_empty() {
        let step_days = deduped
            .windows(2)
            .map(|w| ((w[1].t - w[0].t) / DAY).max(1))
            .min()
            .unwrap_or(1);
        let len = deduped.len();
        for i in 0..len {
            let start_day = day_start(utc_date(deduped[i].t));
            let end_day = if i + 1 < len {
                day_start(utc_date(deduped[i + 1].t)).max(start_day + DAY)
            } else {
                start_day + step_days * DAY
            };
            let vol: f64 = daily_vols.range(start_day..end_day).map(|(_, v)| *v).sum();
            deduped[i].v = vol;
        }
    }
    Ok(deduped)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    pub side: Option<&'static str>,
    pub lean: &'static str,
    pub score: u32,
    pub factors: Factors,
    pub line: String,
    pub risk: String,
    pub entry: Option<f64>,
    pub level: Option<f64>,
    pub target: Option<f64>,
    pub rr: Option<f64>,
    pub atr: Option<f64>,
    pub candle_time: Option<i64>,
}

impl From<&TapeReading> for Reading {
    fn from(r: &TapeReading) -> Self {
        Self {
            side: r.side,
            lean: r.lean,
            score: r.score,
            factors: r.factors,
            line: r.line.clone(),
            risk: r.risk.clone(),
            entry: r.entry,
            level: r.level,
            target: r.target,
            rr: r.rr,
            atr: r.atr,
            candle_time: r.candle_time,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TapeBody {
    pub address: String,
    pub label: String,
    pub source: &'static str,
    pub tf: &'static str,
    pub step: i64,
    /// Real granularity of the candles in seconds. It can differ from `step` on proxy sources.
    pub bar_seconds: i64,
    /// `bar` = per-bar volume, `unavailable` = the source has no per-bar volume (candle `v` is 0).
    pub volume_quality: &'static str,
    pub note: String,
    pub candles: Vec<Candle>,
    pub reading: Reading,
    pub paint: Paint,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_v2: Option<crate::engine::EngineV2Reading>,
}

impl TapeBody {
    /// Switch the primary `reading` and `paint` fields to the v2 structural SMC + Wyckoff
    /// engine (invoked when the client requests `engine=v2`), preserving full response shape.
    pub fn promote_v2(&mut self) {
        let Some(v2) = self.engine_v2.as_ref() else {
            return;
        };
        let shadow = self.paint.shadow.clone();
        self.paint = crate::engine::paint_from_v2(v2, &self.candles, shadow);
        self.reading.side = v2.side;
        self.reading.lean = v2.lean;
        self.reading.score = v2.quality_score;
        self.reading.line = v2.narrative.clone();
        if let Some(plan) = &v2.plan {
            self.reading.entry = Some(plan.entry);
            self.reading.level = Some(plan.stop);
            self.reading.target = Some(plan.tp1);
            self.reading.rr = Some(plan.rr);
        } else {
            self.reading.entry = None;
            self.reading.level = None;
            self.reading.target = None;
            self.reading.rr = None;
        }
        self.reading.atr = v2.atr;
    }
}

/// Build causal higher-timeframe closed bars directly from `candles` (no extra API call).
fn derive_htf_bias(candles: &[Candle], tf: Timeframe) -> Option<crate::engine::HtfBias> {
    let (htf_step, htf_label) = match tf {
        Timeframe::Min15 => (HOUR, "1h"),
        Timeframe::Hour1 => (4 * HOUR, "4h"),
        Timeframe::Hour4 => (DAY, "1d"),
        Timeframe::Day => (7 * DAY, "1w"),
        _ => return None,
    };
    let mut grouped = bucket(candles, |t| t - t.rem_euclid(htf_step));
    // Drop the currently forming HTF bucket to guarantee zero look-ahead.
    if grouped.len() > 1 {
        grouped.pop();
    }
    crate::engine::analyze_htf_bias(&grouped, htf_label)
}

/// Intraday spot and RWA proxy series only carry a rolling 24h volume, which is not a per-bar volume.
fn volume_quality(source: &str, tf: Timeframe) -> &'static str {
    if source == "coingecko-onchain" || !tf.is_intraday() {
        "bar"
    } else {
        "unavailable"
    }
}

fn finish_tape(
    address: String,
    label: String,
    source: &'static str,
    tf: Timeframe,
    mut candles: Vec<Candle>,
    reserve_usd: Option<f64>,
    custom_note: Option<String>,
) -> TapeBody {
    let volume_quality = volume_quality(source, tf);
    if volume_quality == "unavailable" {
        for c in candles.iter_mut() {
            c.v = 0.0;
        }
    }
    let bar_seconds = candles.windows(2).map(|w| w[1].t - w[0].t).filter(|d| *d > 0).min().unwrap_or_else(|| tf.step());
    let reading_full = analytics::score_tape(
        &candles,
        TapeContext { reserve_usd, gap_pct: None, off_hours: false, parity_span: None, volume_unreliable: volume_quality == "unavailable" },
    );
    let note = if candles.len() < analytics::MIN_CLOSED_CANDLES {
        closed_candle_note(candles.len())
    } else if let Some(n) = custom_note {
        n
    } else if source == "coingecko-onchain" {
        "Solana DEX pool (on-chain)".to_string()
    } else if source == "coingecko-rwa-proxy" {
        "CoinGecko RWA tokenized market_chart (proxy, not a Solana DEX pool)".to_string()
    } else {
        "CoinGecko global spot OHLC (proxy, not a Solana pool)".to_string()
    };
    let reading = Reading::from(&reading_full);
    let htf_bias = derive_htf_bias(&candles, tf);
    let engine_v2 = Some(crate::engine::analyze_v2(
        &candles,
        crate::engine::EngineContext {
            reserve_usd,
            gap_pct: None,
            off_hours: false,
            parity_span: None,
            volume_unreliable: volume_quality == "unavailable",
            htf_bias,
        },
    ));
    TapeBody {
        address,
        label,
        source,
        tf: tf.label(),
        step: tf.step(),
        bar_seconds,
        volume_quality,
        note,
        candles,
        reading,
        paint: reading_full.paint,
        engine_v2,
    }
}

/// Build OHLCV candles from CoinGecko `market_chart` (`tokenized_prices` or `prices`) bucketed to `step_sec`.
pub fn candles_from_market_chart(chart: &Value, step_sec: i64, now_ms: i64) -> Vec<Candle> {
    let price_pairs = pairs(chart.get("tokenized_prices").or_else(|| chart.get("prices")));
    if price_pairs.is_empty() || step_sec <= 0 {
        return Vec::new();
    }
    let vol_pairs = pairs(chart.get("tokenized_total_volumes").or_else(|| chart.get("total_volumes")));
    let mut vol_buckets: BTreeMap<i64, f64> = BTreeMap::new();
    for (ts_ms, vol) in vol_pairs {
        if !ts_ms.is_finite() || !vol.is_finite() || vol < 0.0 {
            continue;
        }
        let ts_sec = (ts_ms / 1000.0).floor() as i64;
        let key = ts_sec - ts_sec.rem_euclid(step_sec);
        vol_buckets.insert(key, vol);
    }

    let mut sorted_prices: Vec<(i64, f64)> = price_pairs
        .into_iter()
        .filter(|(ts, p)| ts.is_finite() && p.is_finite() && *p > 0.0)
        .map(|(ts_ms, p)| ((ts_ms / 1000.0).floor() as i64, p))
        .collect();
    sorted_prices.sort_by_key(|(t, _)| *t);

    let mut groups: BTreeMap<i64, Candle> = BTreeMap::new();
    for (ts_sec, price) in sorted_prices {
        let key = ts_sec - ts_sec.rem_euclid(step_sec);
        let vol = vol_buckets.get(&key).copied().unwrap_or(0.0);
        match groups.get_mut(&key) {
            None => {
                groups.insert(key, Candle { t: key, o: price, h: price, l: price, c: price, v: vol });
            }
            Some(prev) => {
                prev.h = prev.h.max(price);
                prev.l = prev.l.min(price);
                prev.c = price;
                prev.v = vol;
            }
        }
    }
    closed_candles(groups.into_values().collect(), now_ms, step_sec)
}

async fn load_spot_tape(cg: &Cg, coin: &str, tf: Timeframe, label: &str, now: i64) -> Result<TapeBody, ApiError> {
    let enc = encode_uri_component(coin);
    let name = if label.is_empty() { coin.to_string() } else { label.to_string() };
    if tf.is_intraday() {
        // Granularity is set by CoinGecko from `days`: 1-2 days = 30m, 3-30 days = 4h.
        // Paid plans can ask for hourly bars with `interval=hourly` (1/7/14/30/90 days).
        // `/market_chart` is not used here: its volume is a rolling 24h series, not per-bar volume.
        let (days, interval) = match tf {
            Timeframe::Hour4 => ("30", None),
            Timeframe::Hour1 => ("7", Some("hourly")),
            _ => ("1", None),
        };
        let path = |iv: Option<&str>| match iv {
            Some(iv) => format!("/coins/{enc}/ohlc?vs_currency=usd&days={days}&interval={iv}"),
            None => format!("/coins/{enc}/ohlc?vs_currency=usd&days={days}"),
        };
        let ohlc_body = match cg.get(&path(interval), Duration::from_secs(60)).await {
            Ok(body) => body,
            Err(_) if interval.is_some() => {
                cg.get(&format!("/coins/{enc}/ohlc?vs_currency=usd&days=1"), Duration::from_secs(60)).await.map_err(cg_error)?
            }
            Err(e) => return Err(cg_error(e)),
        };
        let mut parsed = read_spot_ohlc(&ohlc_body, None).map_err(|m| fail(&m))?;
        let raw_step = parsed.windows(2).map(|w| (w[1].t - w[0].t).max(MIN15)).min().unwrap_or(tf.step());
        if tf == Timeframe::Hour1 && raw_step < HOUR {
            parsed = bucket(&parsed, |t| t - t.rem_euclid(HOUR));
        }
        let step_close = if tf == Timeframe::Min15 { raw_step.max(MIN15) } else { tf.step() };
        let candles = closed_candles(parsed, now, step_close);
        if candles.is_empty() {
            return Err(fail("Not enough closed candles."));
        }
        let note = match tf {
            Timeframe::Min15 => format!("CoinGecko global spot OHLC ({}m bars, not a Solana pool; no per-bar volume)", raw_step.max(MIN15) / 60),
            Timeframe::Hour1 => "CoinGecko global spot OHLC (1h bars, not a Solana pool; no per-bar volume)".to_string(),
            _ => "CoinGecko global spot OHLC (4h bars, not a Solana pool; no per-bar volume)".to_string(),
        };
        return Ok(finish_tape(String::new(), name, "coingecko-spot", tf, candles, None, Some(note)));
    }

    // Without `interval`, 31+ days come back as 4-day bars. `interval=daily` (paid plans) gives true daily bars.
    let ohlc_path = format!("/coins/{enc}/ohlc?vs_currency=usd&days=180&interval=daily");
    let chart_path = format!("/coins/{enc}/market_chart?vs_currency=usd&days=90&interval=daily");
    let (ohlc_res, chart_res) = tokio::join!(
        cg.get(&ohlc_path, Duration::from_secs(3 * 60)),
        cg.get(&chart_path, Duration::from_secs(3 * 60)),
    );
    let ohlc_body = match ohlc_res {
        Ok(body) => body,
        Err(_) => cg
            .get(&format!("/coins/{enc}/ohlc?vs_currency=usd&days=90"), Duration::from_secs(3 * 60))
            .await
            .map_err(cg_error)?,
    };
    let chart_body = chart_res.ok();
    let daily = closed_candles(read_spot_ohlc(&ohlc_body, chart_body.as_deref()).map_err(|m| fail(&m))?, now, DAY);
    let candles = match tf {
        Timeframe::Week => closed_weeks(&daily, now),
        Timeframe::Month => closed_months(&daily, now),
        _ => daily,
    };
    if candles.is_empty() {
        return Err(fail("Not enough closed candles."));
    }
    Ok(finish_tape(String::new(), name, "coingecko-spot", tf, candles, None, None))
}

async fn load_rwa_proxy_tape(cg: &Cg, rwa_id: &str, tf: Timeframe, label: &str, now: i64) -> Result<TapeBody, ApiError> {
    let enc = encode_uri_component(rwa_id);
    let (days, interval) = match tf {
        Timeframe::Min15 => ("1", None),
        Timeframe::Hour1 => ("3", Some("hourly")),
        Timeframe::Hour4 => ("10", Some("hourly")),
        Timeframe::Day => ("35", Some("hourly")),
        Timeframe::Week | Timeframe::Month => ("90", Some("hourly")),
    };
    let path = match interval {
        Some(iv) => format!("/rwas/{enc}/market_chart?days={days}&interval={iv}"),
        None => format!("/rwas/{enc}/market_chart?days={days}"),
    };
    let chart = cg.get(&path, Duration::from_secs(3 * 60)).await.map_err(cg_error)?;
    let candles = match tf {
        Timeframe::Week => closed_weeks(&candles_from_market_chart(&chart, DAY, now), now),
        Timeframe::Month => closed_months(&candles_from_market_chart(&chart, DAY, now), now),
        _ => candles_from_market_chart(&chart, tf.step(), now),
    };
    if candles.is_empty() {
        return Err(fail("Not enough closed candles."));
    }
    let name = if label.is_empty() { rwa_id.to_string() } else { label.to_string() };
    Ok(finish_tape(
        String::new(),
        name,
        "coingecko-rwa-proxy",
        tf,
        candles,
        None,
        Some("CoinGecko RWA tokenized market_chart (proxy, not a Solana DEX pool)".to_string()),
    ))
}

pub async fn load_tape_with_rwa(cg: &Cg, pool: &str, coin: &str, rwa: &str, tf: Timeframe, label: &str) -> Result<TapeBody, ApiError> {
    let now = cg.now_ms();
    if !coin.is_empty() {
        match pool_for_coin(cg, coin, tf).await? {
            Some(hit) => {
                let name = if label.is_empty() { hit.label } else { label.to_string() };
                let candles = if let Some(prefetched) = hit.prefetched {
                    prefetched
                } else {
                    let ttl = if tf.is_intraday() { Duration::from_secs(30) } else { Duration::from_secs(60) };
                    let body = cg.get(&tf.onchain_path(&hit.address), ttl).await.map_err(cg_error)?;
                    let base_step = if tf.is_intraday() { tf.step() } else { DAY };
                    let raw = closed_candles(read_ohlcv_list(&body).map_err(|m| fail(&m))?, now, base_step);
                    match tf {
                        Timeframe::Week => closed_weeks(&raw, now),
                        Timeframe::Month => closed_months(&raw, now),
                        _ => raw,
                    }
                };
                if candles.is_empty() {
                    return Err(fail("Not enough closed candles."));
                }
                return Ok(finish_tape(hit.address, name, "coingecko-onchain", tf, candles, Some(hit.reserve_usd), None));
            }
            None => match load_spot_tape(cg, coin, tf, label, now).await {
                Ok(body) => return Ok(body),
                Err(_) if !rwa.is_empty() => return load_rwa_proxy_tape(cg, rwa, tf, label, now).await,
                Err(e) => return Err(e),
            },
        }
    }

    if is_base58_address(pool) {
        let address = pool.to_string();
        let name = if label.is_empty() { "pool".to_string() } else { label.to_string() };
        let path = tf.onchain_path(&address);
        let ttl = if tf.is_intraday() { Duration::from_secs(30) } else { Duration::from_secs(60) };
        let (body_res, reserve_usd) = tokio::join!(
            cg.get(&path, ttl),
            fetch_pool_reserve(cg, &address),
        );
        let body = body_res.map_err(cg_error)?;
        let base_step = if tf.is_intraday() { tf.step() } else { DAY };
        let raw = closed_candles(read_ohlcv_list(&body).map_err(|m| fail(&m))?, now, base_step);
        let candles = match tf {
            Timeframe::Week => closed_weeks(&raw, now),
            Timeframe::Month => closed_months(&raw, now),
            _ => raw,
        };
        if candles.len() < analytics::MIN_CLOSED_CANDLES && !rwa.is_empty() {
            if let Ok(proxy) = load_rwa_proxy_tape(cg, rwa, tf, &name, now).await {
                return Ok(proxy);
            }
        }
        if candles.is_empty() {
            return Err(fail("Not enough closed candles."));
        }
        return Ok(finish_tape(address, name, "coingecko-onchain", tf, candles, reserve_usd, None));
    }

    if !rwa.is_empty() {
        return load_rwa_proxy_tape(cg, rwa, tf, label, now).await;
    }

    Err(fail("No Solana pool on this name."))
}

pub async fn load_tape(cg: &Cg, pool: &str, coin: &str, tf: Timeframe, label: &str) -> Result<TapeBody, ApiError> {
    load_tape_with_rwa(cg, pool, coin, "", tf, label).await
}

#[cfg(test)]
mod ported_tests {
    use super::*;

    fn day(t: i64, c: f64) -> Candle {
        Candle { t, o: c, h: c + 2.0, l: c - 2.0, c, v: 1.0 }
    }

    #[test]
    fn a_week_keeps_the_first_open_the_last_close_and_drops_the_open_week() {
        let monday = 1_793_577_600; // 2026-11-02T00:00Z, a Monday
        let days: Vec<Candle> = (0..10).map(|i| day(monday + i * DAY, 10.0 + i as f64)).collect();
        let now = (monday + 8 * DAY) * 1000;
        let weeks = closed_weeks(&days, now);
        assert_eq!(weeks.len(), 1);
        assert_eq!(weeks[0].o, 10.0);
        assert_eq!(weeks[0].c, 16.0);
        assert_eq!(weeks[0].h, 18.0);
        assert_eq!(weeks[0].l, 8.0);
        assert_eq!(weeks[0].v, 7.0);
    }

    #[test]
    fn a_month_rolls_the_daily_candles_and_drops_the_open_month() {
        let november = 1_793_491_200; // 2026-11-01T00:00Z
        let december = 1_796_083_200; // 2026-12-01T00:00Z
        let days = [day(november, 5.0), day(november + 10 * DAY, 8.0), day(december + DAY, 12.0)];
        let now = (december + 2 * DAY) * 1000;
        let months = closed_months(&days, now);
        assert_eq!(months.len(), 1);
        assert_eq!(months[0].o, 5.0);
        assert_eq!(months[0].c, 8.0);
        assert_eq!(months[0].v, 2.0);
    }

    #[test]
    fn ohlcv_rows_come_out_oldest_first_and_the_open_day_is_dropped() {
        let now = 1_700_000_000_000;
        let open = now / 1000 - 10;
        let body = serde_json::json!({"data": {"attributes": {"ohlcv_list": [
            [open, 3, 4, 2, 3.5, 9],
            [open - DAY, 2, 3, 1, 2.5, 8],
            [open - DAY * 2, 1, 2, 0.5, 1.5, 7],
        ]}}});
        let closed = closed_candles(read_ohlcv_list(&body).unwrap(), now, DAY);
        assert_eq!(closed.iter().map(|c| c.t).collect::<Vec<_>>(), vec![open - DAY * 2, open - DAY]);
        assert_eq!(closed[0].c, 1.5);
    }

    #[test]
    fn a_pool_response_without_ohlcv_list_is_an_error() {
        assert!(read_ohlcv_list(&serde_json::json!({"data": {"attributes": {}}})).unwrap_err().contains("ohlcv_list"));
    }

    #[test]
    fn pool_addresses_are_base58() {
        assert!(is_base58_address("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"));
        assert!(!is_base58_address("../../x"));
        assert!(!is_base58_address("0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl"));
    }
}

#[cfg(test)]
mod phase1_tests {
    use super::*;
    use crate::cg::CgError;
    use serde_json::json;
    use std::{collections::HashMap, sync::Arc};

    const ORIGIN: &str = "https://pro-api.coingecko.com/api/v3";

    fn ok(v: Value) -> Result<Arc<Value>, CgError> {
        Ok(Arc::new(v))
    }

    fn spot_ohlc_payload(start_sec: i64, count: usize) -> Value {
        let mut rows = Vec::with_capacity(count);
        for i in 0..count {
            let t_ms = (start_sec + i as i64 * DAY) * 1000;
            let base = 90_000.0 + (i as f64) * 250.0;
            rows.push(json!([t_ms, base, base + 400.0, base - 300.0, base + 150.0]));
        }
        Value::Array(rows)
    }

    fn spot_chart_payload(start_sec: i64, count: usize) -> Value {
        let mut vols = Vec::with_capacity(count);
        for i in 0..count {
            let t_ms = (start_sec + i as i64 * DAY) * 1000;
            vols.push(json!([t_ms, 25_000_000_000.0 + (i as f64) * 100_000_000.0]));
        }
        json!({ "prices": [], "market_caps": [], "total_volumes": vols })
    }

    fn onchain_ohlcv_payload(start_sec: i64, count: usize) -> Value {
        let mut rows = Vec::with_capacity(count);
        for i in 0..count {
            let t = start_sec + i as i64 * DAY;
            let base = 100.0 + (i as f64) * 0.25;
            rows.push(json!([t, base, base + 1.1, base - 0.8, base + 0.2, 1_500.0]));
        }
        json!({"data": {"attributes": {"ohlcv_list": rows}}})
    }

    #[tokio::test]
    async fn coin_without_solana_address_falls_back_to_spot_ohlc_with_200_shape() {
        let start = 1_790_000_000;
        let now_ms = (start + 30 * DAY) * 1000;
        let mut r = HashMap::new();
        r.insert(
            "/coins/bitcoin?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "bitcoin", "platforms": {}})),
        );
        r.insert("/coins/bitcoin/ohlc?vs_currency=usd&days=180&interval=daily".into(), ok(spot_ohlc_payload(start, 26)));
        r.insert("/coins/bitcoin/market_chart?vs_currency=usd&days=90&interval=daily".into(), ok(spot_chart_payload(start, 26)));
        let cg = Cg::replay(r, now_ms, ORIGIN);

        let body = load_tape(&cg, "", "bitcoin", Timeframe::Day, "BTC").await.expect("spot fallback succeeds");
        assert_eq!(body.source, "coingecko-spot");
        assert_eq!(body.address, "");
        assert_eq!(body.label, "BTC");
        assert_eq!(body.candles.len(), 26);
        assert!(body.candles.iter().all(|c| c.v > 0.0));
        assert!(body.note.contains("proxy, not a Solana pool"));
        assert!(body.paint.band.is_some());
        assert_eq!(body.paint.shadow.points.len(), 6);
    }

    #[tokio::test]
    async fn coin_skips_thin_solana_pool_and_uses_qualifying_onchain_pool() {
        let start = 1_790_000_000;
        let now_ms = (start + 30 * DAY) * 1000;
        let mint = "So11111111111111111111111111111111111111112";
        let thin_pool = "2yfN16vb3Fmmj7uFYPbfzyvYNAvSxEtNyd1dtXzzPvEx";
        let deep_pool = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
        let mut r = HashMap::new();
        r.insert(
            "/coins/solana?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "solana", "platforms": {}})),
        );
        r.insert(
            format!("/onchain/networks/solana/tokens/{mint}/pools?page=1"),
            ok(json!({"data": [
                {"attributes": {"address": thin_pool, "name": "SOL / THIN", "reserve_in_usd": "4500"}, "relationships": {"base_token": {"data": {"id": format!("solana_{mint}")}}}},
                {"attributes": {"address": deep_pool, "name": "SOL / USDC", "reserve_in_usd": "450000"}, "relationships": {"base_token": {"data": {"id": format!("solana_{mint}")}}}},
            ]})),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{deep_pool}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base"),
            ok(onchain_ohlcv_payload(start, 24)),
        );
        let cg = Cg::replay(r, now_ms, ORIGIN);

        let body = load_tape(&cg, "", "solana", Timeframe::Day, "").await.expect("onchain pool succeeds");
        assert_eq!(body.source, "coingecko-onchain");
        assert_eq!(body.address, deep_pool);
        assert_eq!(body.label, "SOL / USDC");
        assert_eq!(body.note, "Solana DEX pool (on-chain)");
    }

    #[tokio::test]
    async fn direct_pool_with_thin_liquidity_triggers_wait_guardrail() {
        let start = 1_790_000_000;
        let now_ms = (start + 30 * DAY) * 1000;
        let pool = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";
        let mut r = HashMap::new();
        r.insert(
            format!("/onchain/networks/solana/pools/{pool}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base"),
            ok(onchain_ohlcv_payload(start, 24)),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool}"),
            ok(json!({"data": {"attributes": {"address": pool, "reserve_in_usd": "5000"}}})),
        );
        let cg = Cg::replay(r, now_ms, ORIGIN);

        let body = load_tape(&cg, pool, "", Timeframe::Day, "TEST").await.expect("pool loads");
        assert_eq!(body.source, "coingecko-onchain");
        assert_eq!(body.reading.side, None);
        assert_eq!(body.reading.risk, "Thin pool liquidity (<$10k USD).");
    }

    #[tokio::test]
    async fn http_tape_route_returns_200_for_bitcoin_spot_fallback() {
        let start = 1_790_000_000;
        let now_ms = (start + 30 * DAY) * 1000;
        let mut r = HashMap::new();
        r.insert(
            "/coins/bitcoin?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "bitcoin", "platforms": {}})),
        );
        r.insert("/coins/bitcoin/ohlc?vs_currency=usd&days=180&interval=daily".into(), ok(spot_ohlc_payload(start, 25)));
        r.insert("/coins/bitcoin/market_chart?vs_currency=usd&days=90&interval=daily".into(), ok(spot_chart_payload(start, 25)));
        let cg = Arc::new(Cg::replay(r, now_ms, ORIGIN));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = crate::server::router(cg);
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let res = reqwest::get(format!("http://{addr}/tape?coin=bitcoin&tf=1d")).await.unwrap();
        assert_eq!(res.status(), 200);
        let body: Value = res.json().await.unwrap();
        assert_eq!(body["source"], "coingecko-spot");
        assert_eq!(body["candles"].as_array().unwrap().len(), 25);
        assert_eq!(body["barSeconds"], DAY);
        assert_eq!(body["volumeQuality"], "bar");
        assert_eq!(body["engineV2"]["version"], "v2");

        let res_v2 = reqwest::get(format!("http://{addr}/tape?coin=bitcoin&tf=1d&engine=v2")).await.unwrap();
        assert_eq!(res_v2.status(), 200);
        let body_v2: Value = res_v2.json().await.unwrap();
        assert_eq!(body_v2["engineV2"]["version"], "v2");
        assert_eq!(body_v2["reading"]["line"], body_v2["engineV2"]["narrative"]);

        let res_bad = reqwest::get(format!("http://{addr}/tape?coin=bitcoin&tf=1d&engine=v3")).await.unwrap();
        assert_eq!(res_bad.status(), 400);

        server.abort();
    }

    #[tokio::test]
    async fn intraday_timeframes_15m_1h_4h_work_for_onchain_and_spot_fallback() {
        let start = 1_790_000_000;
        let now_ms = (start + 10 * DAY) * 1000;
        let mint = "So11111111111111111111111111111111111111112";
        let pool = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";

        let make_onchain = |step: i64, count: usize| {
            let mut rows = Vec::with_capacity(count);
            for i in 0..count {
                let t = (now_ms / 1000) - (count as i64 - i as i64 + 1) * step;
                let base = 100.0 + (i as f64) * 0.2;
                rows.push(json!([t, base, base + 0.8, base - 0.5, base + 0.1, 2_000.0]));
            }
            json!({"data": {"attributes": {"ohlcv_list": rows}}})
        };

        let mut r = HashMap::new();
        r.insert(
            "/coins/solana?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "solana", "platforms": {}})),
        );
        r.insert(
            format!("/onchain/networks/solana/tokens/{mint}/pools?page=1"),
            ok(json!({"data": [{"attributes": {"address": pool, "name": "SOL / USDC", "reserve_in_usd": "450000"}, "relationships": {"base_token": {"data": {"id": format!("solana_{mint}")}}}}]})),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=15&limit=240&currency=usd&token=base"),
            ok(make_onchain(MIN15, 25)),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=240&currency=usd&token=base"),
            ok(make_onchain(HOUR, 25)),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=4&limit=240&currency=usd&token=base"),
            ok(make_onchain(4 * HOUR, 25)),
        );

        // Spot fallback fixtures for bitcoin (days=1 -> 30m bars; days=7 -> 4h bars)
        r.insert(
            "/coins/bitcoin?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "bitcoin", "platforms": {}})),
        );
        let day1_rows: Vec<Value> = (0..48)
            .map(|i| {
                let t_ms = ((now_ms / 1000) - (48 - i) * 1800) * 1000;
                let base = 90_000.0 + (i as f64) * 50.0;
                json!([t_ms, base, base + 120.0, base - 80.0, base + 30.0])
            })
            .collect();
        let day7_rows: Vec<Value> = (0..42)
            .map(|i| {
                let t_ms = ((now_ms / 1000) - (42 - i) * 4 * HOUR) * 1000;
                let base = 88_000.0 + (i as f64) * 90.0;
                json!([t_ms, base, base + 200.0, base - 150.0, base + 60.0])
            })
            .collect();
        r.insert("/coins/bitcoin/ohlc?vs_currency=usd&days=1".into(), ok(Value::Array(day1_rows)));
        r.insert("/coins/bitcoin/ohlc?vs_currency=usd&days=30".into(), ok(Value::Array(day7_rows)));
        let hourly_rows: Vec<Value> = (0..48)
            .map(|i| {
                let t_ms = ((now_ms / 1000) - (48 - i) * HOUR) * 1000;
                let base = 89_000.0 + (i as f64) * 40.0;
                json!([t_ms, base, base + 90.0, base - 60.0, base + 20.0])
            })
            .collect();
        r.insert("/coins/bitcoin/ohlc?vs_currency=usd&days=7&interval=hourly".into(), ok(Value::Array(hourly_rows)));

        let cg = Cg::replay(r, now_ms, ORIGIN);
        for (tf, step) in [(Timeframe::Min15, 900), (Timeframe::Hour1, 3600), (Timeframe::Hour4, 14_400)] {
            let sol = load_tape(&cg, "", "solana", tf, "SOL").await.expect("onchain intraday");
            assert_eq!(sol.source, "coingecko-onchain");
            assert_eq!(sol.tf, tf.label());
            assert_eq!(sol.step, step);
            assert!(sol.candles.len() >= 20);
            assert!(sol.reading.atr.is_some());

            let btc = load_tape(&cg, "", "bitcoin", tf, "BTC").await.expect("spot intraday");
            assert_eq!(btc.source, "coingecko-spot");
            assert_eq!(btc.tf, tf.label());
            assert!(btc.candles.len() >= 20);
            assert!(btc.reading.atr.is_some());
            // Spot intraday has no per-bar volume: it is declared, zeroed and excluded from the score.
            assert_eq!(btc.volume_quality, "unavailable");
            assert!(btc.candles.iter().all(|c| c.v == 0.0));
            assert_eq!(btc.reading.factors.volume, 0);
            assert_eq!(sol.volume_quality, "bar");
        }
    }

    #[tokio::test]
    async fn spot_bars_declare_their_real_granularity() {
        let start = 1_790_000_000;
        let now_ms = (start + 10 * DAY) * 1000;
        let mut r = HashMap::new();
        r.insert(
            "/coins/bitcoin?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "bitcoin", "platforms": {}})),
        );
        let rows: Vec<Value> = (0..48)
            .map(|i| {
                let t_ms = ((now_ms / 1000) - (48 - i) * 1800) * 1000;
                let base = 90_000.0 + (i as f64) * 50.0;
                json!([t_ms, base, base + 120.0, base - 80.0, base + 30.0])
            })
            .collect();
        r.insert("/coins/bitcoin/ohlc?vs_currency=usd&days=1".into(), ok(Value::Array(rows)));
        let cg = Cg::replay(r, now_ms, ORIGIN);
        let btc = load_tape(&cg, "", "bitcoin", Timeframe::Min15, "BTC").await.expect("15m spot");
        assert_eq!(btc.tf, "15m");
        assert_eq!(btc.bar_seconds, 1800);
        assert!(btc.note.contains("30m bars"));
    }

    #[test]
    fn candles_from_market_chart_buckets_hourly_rwa_prices_into_closed_daily_bars() {
        let base_day = 1_790_035_200; // 2026-09-22T00:00:00Z (aligned to 86400)
        let now_ms = (base_day + 25 * DAY + 3_600) * 1000;
        let mut prices = Vec::new();
        let mut vols = Vec::new();
        for d in 0..26 {
            for h in [1, 12, 23] {
                let ts_ms = (base_day + d * DAY + h * HOUR) as f64 * 1000.0;
                let p = 100.0 + d as f64 + (h as f64 - 12.0) * 0.1;
                prices.push(json!([ts_ms, p]));
                vols.push(json!([ts_ms, 50_000.0 + d as f64 * 100.0]));
            }
        }
        let chart = json!({ "tokenized_prices": prices, "tokenized_total_volumes": vols });
        let daily = candles_from_market_chart(&chart, DAY, now_ms);
        assert_eq!(daily.len(), 25, "open day 25 must be dropped");
        assert!(daily[0].h > daily[0].l);
        assert!(daily[0].v > 0.0);
    }
}
