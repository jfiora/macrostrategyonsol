//! Deterministic technical tape scoring and multi-component conviction scoring
//! for Solana DEX pools and global CoinGecko spot OHLC series.
//! Every factor, threshold, and guardrail is reproducible and derived purely from
//! closed OHLCV candles plus optional Solana reserve / NYSE gap context.
use serde::{Deserialize, Serialize};

use crate::tape::Candle;

pub const MIN_CLOSED_CANDLES: usize = 20;
pub const MIN_POOL_RESERVE_USD: f64 = 10_000.0;
/// Minimum reward to risk for a v1 directional setup (the v2 engine requires 2.0).
pub const MIN_SETUP_RR: f64 = 1.0;
const MAX_POOL_RESERVE_USD: f64 = 250_000.0;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Factors {
    pub manipulation: u32,
    pub structure: u32,
    pub zone: u32,
    pub poi: u32,
    pub volume: u32,
}

impl Factors {
    pub fn total(self) -> u32 {
        self.manipulation + self.structure + self.zone + self.poi + self.volume
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bias {
    Long,
    Short,
}

impl Bias {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Long => "long",
            Self::Short => "short",
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TapeContext {
    pub reserve_usd: Option<f64>,
    pub gap_pct: Option<f64>,
    pub off_hours: bool,
    pub parity_span: Option<f64>,
    /// The source has no per-bar volume (e.g. a rolling 24h series on intraday spot).
    /// The volume factor is then excluded and the score is rescaled to 100.
    pub volume_unreliable: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Mark {
    pub t: i64,
    pub kind: &'static str,
    pub side: &'static str,
    pub price: f64,
    pub score: Option<u32>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct PaintBox {
    pub t: i64,
    pub kind: &'static str,
    pub side: &'static str,
    pub top: f64,
    pub bottom: f64,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Band {
    pub high: f64,
    pub low: f64,
    pub eq: f64,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct ShadowPoint {
    pub bars: usize,
    pub price: f64,
    pub up: f64,
    pub down: f64,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Shadow {
    pub label: String,
    pub points: Vec<ShadowPoint>,
    pub note: String,
}

impl Shadow {
    pub fn empty() -> Self {
        Self { label: String::new(), points: Vec::new(), note: String::new() }
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct Paint {
    pub marks: Vec<Mark>,
    pub boxes: Vec<PaintBox>,
    pub band: Option<Band>,
    pub shadow: Shadow,
}

impl Paint {
    pub fn empty() -> Self {
        Self { marks: Vec::new(), boxes: Vec::new(), band: None, shadow: Shadow::empty() }
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PoolCard {
    pub address: String,
    pub label: String,
    pub side: Option<&'static str>,
    pub lean: &'static str,
    pub score: u32,
    pub factors: Factors,
    pub line: String,
    pub risk: String,
    pub previous: String,
    pub ohlcv: String,
    pub entry: Option<f64>,
    pub level: Option<f64>,
    pub atr: Option<f64>,
    pub candle_time: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TapeReading {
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
    pub long_score: u32,
    pub short_score: u32,
    pub margin: u32,
    pub guardrail: Option<&'static str>,
    pub range_high: Option<f64>,
    pub range_low: Option<f64>,
    pub paint: Paint,
}

impl TapeReading {
    pub fn into_pool_card(
        self,
        address: String,
        label: String,
        previous: String,
        ohlcv: String,
        source: Option<&'static str>,
        note: Option<String>,
    ) -> PoolCard {
        PoolCard {
            address,
            label,
            side: self.side,
            lean: self.lean,
            score: self.score,
            factors: self.factors,
            line: self.line,
            risk: self.risk,
            previous,
            ohlcv,
            entry: self.entry,
            level: self.level,
            atr: self.atr,
            candle_time: self.candle_time,
            source,
            note,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ConvictionInput {
    pub tape_side: Option<&'static str>,
    pub tape_score: u32,
    pub guardrail_active: bool,
    pub is_rwa: bool,
    pub context_score: u32,
    pub sentiment_score: u32,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConvictionSummary {
    pub score: u32,
    pub side: Option<&'static str>,
    pub label: &'static str,
    pub tape_component: u32,
    pub context_component: u32,
    pub sentiment_component: u32,
}

pub fn fmt_price(price: f64) -> String {
    if !price.is_finite() {
        return "—".to_string();
    }
    if price.abs() >= 1.0 {
        format!("${price:.2}")
    } else {
        format!("${price:.4}")
    }
}

pub fn closed_candle_note(count: usize) -> String {
    format!("{count} closed {}. A verdict needs {MIN_CLOSED_CANDLES}.", if count == 1 { "candle" } else { "candles" })
}

pub fn ema_series(values: &[f64], period: usize) -> Vec<f64> {
    let n = values.len();
    if n == 0 || period == 0 {
        return Vec::new();
    }
    let seed_len = period.min(n);
    let k = 2.0 / (period as f64 + 1.0);
    let mut out = vec![0.0; n];
    let sma = values[..seed_len].iter().sum::<f64>() / seed_len as f64;
    for v in out.iter_mut().take(seed_len) {
        *v = sma;
    }
    let mut prev = sma;
    for i in seed_len..n {
        let next = values[i] * k + prev * (1.0 - k);
        out[i] = next;
        prev = next;
    }
    out
}

pub fn atr_series(candles: &[Candle], period: usize) -> Vec<f64> {
    let n = candles.len();
    if n == 0 || period == 0 {
        return Vec::new();
    }
    let mut tr = vec![0.0; n];
    tr[0] = (candles[0].h - candles[0].l).max(0.0);
    for i in 1..n {
        let hl = (candles[i].h - candles[i].l).max(0.0);
        let hc = (candles[i].h - candles[i - 1].c).abs();
        let lc = (candles[i].l - candles[i - 1].c).abs();
        tr[i] = hl.max(hc).max(lc);
    }
    let seed_len = period.min(n);
    let mut out = vec![0.0; n];
    let first = tr[..seed_len].iter().sum::<f64>() / seed_len as f64;
    for v in out.iter_mut().take(seed_len) {
        *v = first;
    }
    let mut prev = first;
    for i in seed_len..n {
        let next = (prev * (period as f64 - 1.0) + tr[i]) / period as f64;
        out[i] = next;
        prev = next;
    }
    out
}

#[derive(Debug, Clone, Copy)]
struct PoiZone {
    t: i64,
    kind: &'static str,
    side: Bias,
    top: f64,
    bottom: f64,
    bar_idx: usize,
}

fn find_active_pois(candles: &[Candle], atr: &[f64], side: Bias) -> Vec<PoiZone> {
    let n = candles.len();
    let start = n.saturating_sub(20);
    let last_c = candles[n - 1].c;
    let atr_now = atr[n - 1];
    let tol = 0.5 * atr_now;
    let mut found = Vec::new();

    // Fair Value Gaps (3-candle pattern) within the 20-bar window.
    for i in (start + 2)..n {
        let (a, b, c) = (&candles[i - 2], &candles[i - 1], &candles[i]);
        match side {
            Bias::Long if a.h < c.l => {
                let (bottom, top) = (a.h, c.l);
                let between = candles.get((i + 1)..(n - 1)).unwrap_or(&[]);
                let broken_before_now = between.iter().any(|k| k.c < bottom);
                if !broken_before_now && last_c >= bottom - tol {
                    found.push(PoiZone { t: b.t, kind: "fvg", side, top, bottom, bar_idx: i });
                }
            }
            Bias::Short if a.l > c.h => {
                let (bottom, top) = (c.h, a.l);
                let between = candles.get((i + 1)..(n - 1)).unwrap_or(&[]);
                let broken_before_now = between.iter().any(|k| k.c > top);
                if !broken_before_now && last_c <= top + tol {
                    found.push(PoiZone { t: b.t, kind: "fvg", side, top, bottom, bar_idx: i });
                }
            }
            _ => {}
        }
    }

    // Impulse Order Blocks (body > 1.2 * ATR_14) within the 20-bar window.
    for i in (start + 1)..n {
        let (prev, imp) = (&candles[i - 1], &candles[i]);
        let local_atr = atr[i];
        if local_atr <= 1e-12 {
            continue;
        }
        match side {
            Bias::Long if imp.c > imp.o && (imp.c - imp.o) > 1.2 * local_atr => {
                let (t, bottom, top) = if prev.c <= prev.o {
                    (prev.t, prev.l, prev.h)
                } else {
                    (imp.t, imp.l, imp.o + 0.35 * (imp.c - imp.o))
                };
                let between = candles.get((i + 1)..(n - 1)).unwrap_or(&[]);
                let broken_before_now = between.iter().any(|k| k.c < bottom);
                if top > bottom && !broken_before_now && last_c >= bottom - tol {
                    found.push(PoiZone { t, kind: "ob", side, top, bottom, bar_idx: i });
                }
            }
            Bias::Short if imp.c < imp.o && (imp.o - imp.c) > 1.2 * local_atr => {
                let (t, bottom, top) = if prev.c >= prev.o {
                    (prev.t, prev.l, prev.h)
                } else {
                    (imp.t, imp.o - 0.35 * (imp.o - imp.c), imp.h)
                };
                let between = candles.get((i + 1)..(n - 1)).unwrap_or(&[]);
                let broken_before_now = between.iter().any(|k| k.c > top);
                if top > bottom && !broken_before_now && last_c <= top + tol {
                    found.push(PoiZone { t, kind: "ob", side, top, bottom, bar_idx: i });
                }
            }
            _ => {}
        }
    }

    found
}

fn score_poi(pois: &[PoiZone], close: f64, atr_now: f64) -> (u32, Option<PoiZone>) {
    if pois.is_empty() || atr_now <= 1e-12 {
        return (0, None);
    }
    // Prefer the closest valid active POI; break ties by most recent bar index and FVG over OB.
    let mut best_pts = 0u32;
    let mut best_zone: Option<PoiZone> = None;
    let mut best_dist = f64::INFINITY;
    for &p in pois {
        let mid = (p.top + p.bottom) / 2.0;
        let d = (close - mid).abs() / atr_now;
        let pts = if d <= 0.5 {
            15
        } else if d <= 1.5 {
            (15.0 - 10.0 * (d - 0.5)).round() as u32
        } else {
            0
        };
        let replace = match best_zone {
            None => true,
            Some(cur) => {
                pts > best_pts
                    || (pts == best_pts && (d + 1e-6 < best_dist || ((d - best_dist).abs() <= 1e-6 && p.bar_idx > cur.bar_idx)))
            }
        };
        if replace {
            best_pts = pts;
            best_dist = d;
            best_zone = Some(p);
        }
    }
    (best_pts, best_zone)
}

fn score_manipulation(candles: &[Candle], ctx: TapeContext) -> (u32, u32, Option<(usize, Bias, f64)>) {
    let n = candles.len();
    let ref_start = n - 17;
    let ref_end = n - 3;
    let prior_low = candles[ref_start..ref_end].iter().map(|c| c.l).fold(f64::INFINITY, f64::min);
    let prior_high = candles[ref_start..ref_end].iter().map(|c| c.h).fold(f64::NEG_INFINITY, f64::max);

    let mut long_pts = 0.0f64;
    let mut short_pts = 0.0f64;
    let mut best_long_sweep: Option<(usize, f64, f64)> = None;
    let mut best_short_sweep: Option<(usize, f64, f64)> = None;

    for (offset, c) in candles[ref_end..n].iter().enumerate() {
        let idx = ref_end + offset;
        let range = (c.h - c.l).max(0.0);
        if range <= 0.0 {
            continue;
        }
        let lower_wick = (c.o.min(c.c) - c.l).max(0.0) / range;
        let upper_wick = (c.h - c.o.max(c.c)).max(0.0) / range;
        let recency = if idx == n - 1 { 2.0 } else { 1.0 };

        if c.l < prior_low && c.c >= prior_low {
            if lower_wick >= 0.35 {
                let pts = 20.0 + ((lower_wick - 0.35) / 0.30).clamp(0.0, 1.0) * 3.0 + recency;
                if pts > long_pts {
                    long_pts = pts;
                    best_long_sweep = Some((idx, c.l, pts));
                }
            } else if lower_wick >= 0.20 {
                long_pts = long_pts.max(12.0 + recency);
            }
        }
        if c.h > prior_high && c.c <= prior_high {
            if upper_wick >= 0.35 {
                let pts = 20.0 + ((upper_wick - 0.35) / 0.30).clamp(0.0, 1.0) * 3.0 + recency;
                if pts > short_pts {
                    short_pts = pts;
                    best_short_sweep = Some((idx, c.h, pts));
                }
            } else if upper_wick >= 0.20 {
                short_pts = short_pts.max(12.0 + recency);
            }
        }
    }

    // Last-candle return z-score with absorption.
    let ret_start = n.saturating_sub(20).max(1);
    let mut rets = Vec::new();
    for i in ret_start..(n - 1) {
        let prev_c = candles[i - 1].c;
        if prev_c > 0.0 && candles[i].c > 0.0 {
            rets.push((candles[i].c - prev_c) / prev_c);
        }
    }
    if rets.len() >= 5 {
        let mean = rets.iter().sum::<f64>() / rets.len() as f64;
        let var = rets.iter().map(|r| (r - mean) * (r - mean)).sum::<f64>() / (rets.len() - 1) as f64;
        let std = var.sqrt();
        let last = &candles[n - 1];
        let prev_c = candles[n - 2].c;
        let range = (last.h - last.l).max(0.0);
        if std > 1e-12 && prev_c > 0.0 && range > 0.0 {
            let lower_wick = (last.o.min(last.c) - last.l).max(0.0) / range;
            let upper_wick = (last.h - last.o.max(last.c)).max(0.0) / range;
            let close_pos = (last.c - last.l) / range;
            let z_close = ((last.c - prev_c) / prev_c - mean) / std;
            let z_low = ((last.l - prev_c) / prev_c - mean) / std;
            let z_high = ((last.h - prev_c) / prev_c - mean) / std;

            if (z_low <= -1.5 && lower_wick >= 0.35 && close_pos >= 0.5)
                || (z_close <= -1.5 && lower_wick >= 0.35)
                || (z_close >= 1.5 && lower_wick >= 0.25 && last.c > last.o)
            {
                long_pts = long_pts.max(20.0);
            }
            if (z_high >= 1.5 && upper_wick >= 0.35 && close_pos <= 0.5)
                || (z_close >= 1.5 && upper_wick >= 0.35)
                || (z_close <= -1.5 && upper_wick >= 0.25 && last.c < last.o)
            {
                short_pts = short_pts.max(20.0);
            }
        }
    }

    // RWA NYSE gap premium (reversion or confirmation when |gap| >= 1%, amplified off-hours).
    if let Some(gap) = ctx.gap_pct.filter(|g| g.is_finite() && g.abs() >= 1.0) {
        let rev_boost = if ctx.off_hours && gap.abs() >= 2.5 { 5.0 } else { 3.0 };
        if gap <= -1.0 && long_pts > 0.0 {
            long_pts += rev_boost;
        } else if gap >= 1.0 && long_pts >= 15.0 {
            long_pts += 2.0;
        }
        if gap >= 1.0 && short_pts > 0.0 {
            short_pts += rev_boost;
        } else if gap <= -1.0 && short_pts >= 15.0 {
            short_pts += 2.0;
        }
    }

    let sweep_mark = match (best_long_sweep, best_short_sweep) {
        (Some((li, lp, ls)), Some((si, sp, ss))) => {
            if ls >= ss {
                Some((li, Bias::Long, lp))
            } else {
                Some((si, Bias::Short, sp))
            }
        }
        (Some((li, lp, _)), None) => Some((li, Bias::Long, lp)),
        (None, Some((si, sp, _))) => Some((si, Bias::Short, sp)),
        (None, None) => None,
    };

    (long_pts.round().clamp(0.0, 25.0) as u32, short_pts.round().clamp(0.0, 25.0) as u32, sweep_mark)
}

struct BosMark {
    idx: usize,
    bias: Bias,
    kind: &'static str,
    price: f64,
}

fn score_structure(candles: &[Candle], ema8: f64, ema21: f64, atr_now: f64) -> (u32, u32, Option<BosMark>) {
    let n = candles.len();
    let spread = if atr_now > 1e-12 { (ema8 - ema21) / atr_now } else { 0.0 };

    let mut last_bull_bos: Option<usize> = None;
    let mut last_bear_bos: Option<usize> = None;
    let mut prior_bos: Option<Bias> = None;
    let mut bos_mark: Option<BosMark> = None;

    let bos_start = n.saturating_sub(12).max(5);
    for k in bos_start..n {
        let p_high = candles[k - 5..k].iter().map(|c| c.h).fold(f64::NEG_INFINITY, f64::max);
        let p_low = candles[k - 5..k].iter().map(|c| c.l).fold(f64::INFINITY, f64::min);
        if candles[k].c > p_high {
            let kind = if prior_bos == Some(Bias::Short) { "mss" } else { "sos" };
            last_bull_bos = Some(k);
            prior_bos = Some(Bias::Long);
            bos_mark = Some(BosMark { idx: k, bias: Bias::Long, kind, price: candles[k].h });
        } else if candles[k].c < p_low {
            let kind = if prior_bos == Some(Bias::Long) { "mss" } else { "sos" };
            last_bear_bos = Some(k);
            prior_bos = Some(Bias::Short);
            bos_mark = Some(BosMark { idx: k, bias: Bias::Short, kind, price: candles[k].l });
        }
    }

    let last = &candles[n - 1];
    let cur_5_high = candles[n - 6..n - 1].iter().map(|c| c.h).fold(f64::NEG_INFINITY, f64::max);
    let cur_5_low = candles[n - 6..n - 1].iter().map(|c| c.l).fold(f64::INFINITY, f64::min);
    let broke_up_now = last.c > cur_5_high;
    let broke_down_now = last.c < cur_5_low;

    let bull_bos_active = broke_up_now
        || match (last_bull_bos, last_bear_bos) {
            (Some(b), Some(s)) => b > s,
            (Some(_), None) => true,
            _ => false,
        };
    let bear_bos_active = broke_down_now
        || match (last_bear_bos, last_bull_bos) {
            (Some(s), Some(b)) => s > b,
            (Some(_), None) => true,
            _ => false,
        };

    let ema_pts = |s: f64| -> f64 {
        if s >= 0.25 {
            10.0 + 5.0 * ((s - 0.25) / 1.25).clamp(0.0, 1.0)
        } else if s > 0.0 {
            6.0 * (s / 0.25)
        } else {
            0.0
        }
    };

    let long_ema = ema_pts(spread);
    let long_bos = if bull_bos_active && !broke_down_now { 10.0 } else { 0.0 };
    let long_contradict = spread > 0.0 && (broke_down_now || (bear_bos_active && !bull_bos_active));
    let long_total = if long_contradict {
        (long_ema.round() as u32).min(10)
    } else {
        (long_ema + long_bos).round().clamp(0.0, 25.0) as u32
    };

    let short_ema = ema_pts(-spread);
    let short_bos = if bear_bos_active && !broke_up_now { 10.0 } else { 0.0 };
    let short_contradict = spread < 0.0 && (broke_up_now || (bull_bos_active && !bear_bos_active));
    let short_total = if short_contradict {
        (short_ema.round() as u32).min(10)
    } else {
        (short_ema + short_bos).round().clamp(0.0, 25.0) as u32
    };

    (long_total, short_total, bos_mark)
}

fn zone_curve(pos: f64) -> f64 {
    if (0.15..=0.35).contains(&pos) {
        20.0
    } else if pos < 0.15 {
        14.0 + 6.0 * (pos / 0.15)
    } else if pos <= 0.50 {
        20.0 - 8.0 * ((pos - 0.35) / 0.15)
    } else if pos <= 0.80 {
        12.0 - 10.0 * ((pos - 0.50) / 0.30)
    } else {
        0.0
    }
}

fn score_zone(candles: &[Candle], ctx: TapeContext) -> (u32, u32, f64, f64, f64) {
    let n = candles.len();
    let window = &candles[n - 20..n];
    let high_20 = window.iter().map(|c| c.h).fold(f64::NEG_INFINITY, f64::max);
    let low_20 = window.iter().map(|c| c.l).fold(f64::INFINITY, f64::min);
    let eq = (high_20 + low_20) / 2.0;
    let last_c = candles[n - 1].c;
    let pos = if high_20 > low_20 { ((last_c - low_20) / (high_20 - low_20)).clamp(0.0, 1.0) } else { 0.5 };

    let mut long_z = zone_curve(pos);
    let mut short_z = zone_curve(1.0 - pos);

    if ctx.off_hours
        && let Some(gap) = ctx.gap_pct.filter(|g| g.is_finite())
    {
        let boost = if gap.abs() >= 2.5 { 4.0 } else { 3.0 };
        if gap <= -1.0 {
            long_z += boost;
        } else if gap >= 1.5 {
            long_z -= 3.0;
        }
        if gap >= 1.0 {
            short_z += boost;
        } else if gap <= -1.5 {
            short_z -= 3.0;
        }
    }

    (long_z.round().clamp(0.0, 20.0) as u32, short_z.round().clamp(0.0, 20.0) as u32, high_20, low_20, eq)
}

fn score_volume(candles: &[Candle], reserve_usd: Option<f64>) -> u32 {
    let n = candles.len();
    let v_last = candles[n - 1].v;
    let prior = &candles[n.saturating_sub(21)..n - 1];
    let sma_v20 = if prior.is_empty() { 0.0 } else { prior.iter().map(|c| c.v).sum::<f64>() / prior.len() as f64 };
    let rvol_norm = if sma_v20 > 0.0 && v_last.is_finite() && v_last >= 0.0 {
        ((v_last / sma_v20 - 0.8) / 1.2).clamp(0.0, 1.0)
    } else {
        0.0
    };

    match reserve_usd.filter(|r| r.is_finite()) {
        Some(r) => {
            let rvol_pts = rvol_norm * 10.0;
            let liq_pts = if r < MIN_POOL_RESERVE_USD {
                0.0
            } else {
                let lo = MIN_POOL_RESERVE_USD.ln();
                let hi = MAX_POOL_RESERVE_USD.ln();
                ((r.ln() - lo) / (hi - lo)).clamp(0.0, 1.0) * 5.0
            };
            (rvol_pts + liq_pts).round().clamp(0.0, 15.0) as u32
        }
        None => (rvol_norm * 15.0).round().clamp(0.0, 15.0) as u32,
    }
}

fn build_shadow(candles: &[Candle]) -> Shadow {
    let n = candles.len();
    let window = &candles[n - 20..n];
    let last_c = window[window.len() - 1].c;
    let mut returns = Vec::new();
    for i in 1..window.len() {
        let (prev, next) = (window[i - 1].c, window[i].c);
        if prev > 0.0 && next > 0.0 {
            returns.push((next / prev).ln());
        }
    }
    let sigma_bar = if returns.len() < 2 {
        0.0
    } else {
        let mean = returns.iter().sum::<f64>() / returns.len() as f64;
        let var = returns.iter().map(|r| (r - mean) * (r - mean)).sum::<f64>() / (returns.len() - 1) as f64;
        var.sqrt()
    };
    let mut points = Vec::with_capacity(6);
    points.push(ShadowPoint { bars: 0, price: last_c, up: 0.0, down: 0.0 });
    for bars in 1..=5 {
        let band = last_c * sigma_bar * (bars as f64).sqrt();
        points.push(ShadowPoint { bars, price: last_c, up: band, down: band.min(last_c * 0.99) });
    }
    Shadow {
        label: "±1σ (20-bar vol)".to_string(),
        points,
        note: "Historical ±1σ volatility cone, not a forecast.".to_string(),
    }
}

fn compute_lean(side: Option<&'static str>, long_score: u32, short_score: u32) -> &'static str {
    if let Some(s) = side {
        return s;
    }
    if long_score > short_score.saturating_add(2) {
        "long"
    } else if short_score > long_score.saturating_add(2) {
        "short"
    } else {
        "neutral"
    }
}

pub fn score_tape(candles: &[Candle], ctx: TapeContext) -> TapeReading {
    let n = candles.len();
    let last = candles.last().copied();
    if n < MIN_CLOSED_CANDLES {
        let reason = closed_candle_note(n);
        return TapeReading {
            side: None,
            lean: "neutral",
            score: 0,
            factors: Factors::default(),
            line: reason.clone(),
            risk: reason,
            entry: None,
            level: None,
            target: None,
            rr: None,
            atr: None,
            candle_time: last.map(|c| c.t),
            long_score: 0,
            short_score: 0,
            margin: 0,
            guardrail: Some("insufficient_candles"),
            range_high: None,
            range_low: None,
            paint: Paint::empty(),
        };
    }

    let closes: Vec<f64> = candles.iter().map(|c| c.c).collect();
    let ema8 = ema_series(&closes, 8);
    let ema21 = ema_series(&closes, 21);
    let atr = atr_series(candles, 14);
    let ema8_now = ema8[n - 1];
    let ema21_now = ema21[n - 1];
    let atr_now = atr[n - 1];
    let last_c = closes[n - 1];
    let last_t = candles[n - 1].t;

    let (long_manip, short_manip, sweep_mark) = score_manipulation(candles, ctx);
    let (long_struct, short_struct, bos_mark) = score_structure(candles, ema8_now, ema21_now, atr_now);
    let (long_zone, short_zone, high_20, low_20, eq) = score_zone(candles, ctx);

    let long_pois = find_active_pois(candles, &atr, Bias::Long);
    let short_pois = find_active_pois(candles, &atr, Bias::Short);
    let (long_poi, best_long_poi) = score_poi(&long_pois, last_c, atr_now);
    let (short_poi, best_short_poi) = score_poi(&short_pois, last_c, atr_now);

    let vol_pts = if ctx.volume_unreliable { 0 } else { score_volume(candles, ctx.reserve_usd) };
    // Without a reliable volume series the factor is excluded; totals are rescaled to 100.
    let max_raw: f64 = if ctx.volume_unreliable { 85.0 } else { 100.0 };
    let rescale = |raw: u32| -> u32 { (f64::from(raw) * 100.0 / max_raw).round().clamp(0.0, 100.0) as u32 };

    let long_factors = Factors { manipulation: long_manip, structure: long_struct, zone: long_zone, poi: long_poi, volume: vol_pts };
    let short_factors = Factors { manipulation: short_manip, structure: short_struct, zone: short_zone, poi: short_poi, volume: vol_pts };
    let long_score = rescale(long_factors.total());
    let short_score = rescale(short_factors.total());
    let margin = long_score.abs_diff(short_score);

    let (best_bias, best_score, best_factors) = if long_score >= short_score {
        (Bias::Long, long_score, long_factors)
    } else {
        (Bias::Short, short_score, short_factors)
    };

    let thin_pool = ctx.reserve_usd.is_some_and(|r| !r.is_finite() || r < MIN_POOL_RESERVE_USD);
    let wide_parity = ctx.off_hours && ctx.parity_span.is_some_and(|p| p.is_finite() && p >= 2.5);
    let moderate_parity = ctx.off_hours && ctx.parity_span.is_some_and(|p| p.is_finite() && p >= 0.75);
    let (side, entry, level, target, rr, guardrail, mut risk, line) = if thin_pool {
        (
            None,
            None,
            None,
            None,
            None,
            Some("thin_liquidity"),
            "Thin pool liquidity (<$10k USD).".to_string(),
            format!("Wait ({best_score}/100): thin pool liquidity (<$10k USD)."),
        )
    } else if wide_parity {
        let span = ctx.parity_span.unwrap_or(0.0);
        let reason = format!("Off-hours issuer divergence ({span:.2}% spread across issuers).");
        (
            None,
            None,
            None,
            None,
            None,
            Some("issuer_divergence"),
            reason.clone(),
            format!("Wait ({best_score}/100): {reason}"),
        )
    } else if best_score >= 60 && margin >= 12 {
        let entry_val = last_c;
        let pad = (0.5 * atr_now).max(entry_val * 1e-4);
        let level_val = match best_bias {
            Bias::Long => {
                let swing_low = candles[n - 5..n].iter().map(|c| c.l).fold(f64::INFINITY, f64::min);
                if swing_low - pad > 0.0 { swing_low - pad } else { swing_low * 0.85 }
            }
            Bias::Short => {
                let swing_high = candles[n - 5..n].iter().map(|c| c.h).fold(f64::NEG_INFINITY, f64::max);
                swing_high + pad
            }
        };
        let target_val = match best_bias {
            Bias::Long => high_20,
            Bias::Short => low_20,
        };
        let risk_dist = (entry_val - level_val).abs();
        let reward_dist = match best_bias {
            Bias::Long => target_val - entry_val,
            Bias::Short => entry_val - target_val,
        };
        let rr_val = if risk_dist > 1e-12 { reward_dist / risk_dist } else { 0.0 };
        if rr_val < MIN_SETUP_RR {
            let reason = format!("Reward to risk {rr_val:.1}R is below the {MIN_SETUP_RR:.1}R minimum.");
            (None, None, None, None, Some(rr_val), Some("low_rr"), reason.clone(), format!("Wait ({best_score}/100): {reason}"))
        } else {
        let tier = if best_score >= 75 { "A+ Setup" } else { "Setup" };
        let dir_word = if best_bias == Bias::Long { "Long" } else { "Short" };
        let inv_dir = if best_bias == Bias::Long { "below" } else { "above" };
        let risk = format!("{tier} ({best_score}/100): invalidation {inv_dir} {} (5d swing ± 0.5 ATR).", fmt_price(level_val));
        let line = format!("{dir_word} {tier} ({best_score}/100) · entry {} · invalidation {}", fmt_price(entry_val), fmt_price(level_val));
        (Some(best_bias.as_str()), Some(entry_val), Some(level_val), Some(target_val), Some(rr_val), None, risk, line)
        }
    } else if margin < 12 {
        let pos = if high_20 > low_20 { (last_c - low_20) / (high_20 - low_20) } else { 0.5 };
        let conflict = (ema8_now > ema21_now && pos > 0.65) || (ema8_now < ema21_now && pos < 0.35);
        let reason = if conflict {
            "Conflict between trend structure and discount/premium zone.".to_string()
        } else {
            "Low margin between long and short setups.".to_string()
        };
        (
            None,
            None,
            None,
            None,
            None,
            Some("low_margin"),
            reason.clone(),
            format!("Wait ({best_score}/100): {reason}"),
        )
    } else {
        let reason = "Technical score below setup threshold (<60).".to_string();
        (
            None,
            None,
            None,
            None,
            None,
            Some("low_score"),
            reason.clone(),
            format!("Wait ({best_score}/100): {reason}"),
        )
    };

    if ctx.off_hours && !thin_pool {
        if let Some(gap) = ctx.gap_pct.filter(|g| g.is_finite() && g.abs() >= 1.0) {
            risk.push_str(&format!(" Off-hours NYSE gap {gap:+.2}%."));
        }
        if moderate_parity && !wide_parity
            && let Some(span) = ctx.parity_span.filter(|p| p.is_finite())
        {
            risk.push_str(&format!(" Issuer spread {span:.2}%."));
        }
    }

    let lean = compute_lean(side, long_score, short_score);

    let mut marks = Vec::new();
    if let Some((idx, s, price)) = sweep_mark {
        marks.push(Mark { t: candles[idx].t, kind: "spring", side: s.as_str(), price, score: None });
    }
    if let Some(m) = bos_mark {
        marks.push(Mark { t: candles[m.idx].t, kind: m.kind, side: m.bias.as_str(), price: m.price, score: None });
    }
    if let Some(s) = side {
        let price = if s == "long" { candles[n - 1].l } else { candles[n - 1].h };
        marks.push(Mark { t: last_t, kind: "signal", side: s, price, score: Some(best_score) });
    }

    let mut boxes = Vec::new();
    let pick_box = match best_bias {
        Bias::Long => best_long_poi.or(best_short_poi),
        Bias::Short => best_short_poi.or(best_long_poi),
    };
    if let Some(b) = pick_box {
        boxes.push(PaintBox { t: b.t, kind: b.kind, side: b.side.as_str(), top: b.top, bottom: b.bottom });
    }

    TapeReading {
        side,
        lean,
        score: best_score,
        factors: best_factors,
        line,
        risk,
        entry,
        level,
        target,
        rr,
        atr: atr_now.is_finite().then_some(atr_now),
        candle_time: Some(last_t),
        long_score,
        short_score,
        margin,
        guardrail,
        range_high: Some(high_20),
        range_low: Some(low_20),
        paint: Paint {
            marks,
            boxes,
            band: Some(Band { high: high_20, low: low_20, eq }),
            shadow: build_shadow(candles),
        },
    }
}

pub fn compute_conviction(input: ConvictionInput) -> ConvictionSummary {
    let (w_tape, w_ctx, w_sent) = if input.is_rwa { (0.50, 0.30, 0.20) } else { (0.60, 0.20, 0.20) };
    let tape_c = (f64::from(input.tape_score.min(100)) * w_tape).round() as u32;
    let ctx_c = (f64::from(input.context_score.min(100)) * w_ctx).round() as u32;
    let sent_c = (f64::from(input.sentiment_score.min(100)) * w_sent).round() as u32;
    let score = (f64::from(input.tape_score.min(100)) * w_tape
        + f64::from(input.context_score.min(100)) * w_ctx
        + f64::from(input.sentiment_score.min(100)) * w_sent)
        .round()
        .clamp(0.0, 100.0) as u32;

    if input.guardrail_active || input.tape_side.is_none() || score < 60 {
        return ConvictionSummary {
            score,
            side: None,
            label: "Neutral / Wait",
            tape_component: tape_c,
            context_component: ctx_c,
            sentiment_component: sent_c,
        };
    }

    let side = input.tape_side;
    let label = match (side, score >= 75) {
        (Some("long"), true) => "High Conviction Long",
        (Some("long"), false) => "Constructive Long",
        (Some("short"), true) => "High Conviction Short",
        (Some("short"), false) => "Constructive Short",
        _ => "Neutral / Wait",
    };

    ConvictionSummary {
        score,
        side,
        label,
        tape_component: tape_c,
        context_component: ctx_c,
        sentiment_component: sent_c,
    }
}

pub fn rwa_context_score(
    gap_pct: Option<f64>,
    parity_span: Option<f64>,
    reserve_usd: Option<f64>,
    tape_side: Option<&str>,
) -> u32 {
    let liq = match reserve_usd.filter(|r| r.is_finite() && *r >= MIN_POOL_RESERVE_USD) {
        Some(r) => {
            let lo = MIN_POOL_RESERVE_USD.ln();
            let hi = 500_000.0f64.ln();
            15.0 + ((r.ln() - lo) / (hi - lo)).clamp(0.0, 1.0) * 35.0
        }
        None => 0.0,
    };
    let gap = match gap_pct.filter(|g| g.is_finite()) {
        Some(g) => {
            let mag = (g.abs() / 3.0).clamp(0.0, 1.0) * 20.0;
            let align = match tape_side {
                Some("long") if g <= -0.5 => 10.0,
                Some("short") if g >= 0.5 => 10.0,
                _ if g.abs() >= 1.0 => 5.0,
                _ => 0.0,
            };
            mag + align
        }
        None => 10.0,
    };
    let parity = match parity_span.filter(|p| p.is_finite()) {
        Some(p) => (20.0 - p.abs() * 6.0).clamp(5.0, 20.0),
        None => 10.0,
    };
    (liq + gap + parity).round().clamp(0.0, 100.0) as u32
}

pub fn crypto_context_score(
    volume_24h: Option<f64>,
    market_cap: Option<f64>,
    change_24h: Option<f64>,
    reserve_usd: Option<f64>,
    tape_side: Option<&str>,
) -> u32 {
    let turnover_pts = match (volume_24h, market_cap) {
        (Some(v), Some(m)) if v.is_finite() && m.is_finite() && v >= 0.0 && m > 0.0 => {
            ((v / m) / 0.12).clamp(0.0, 1.0) * 50.0
        }
        _ => 20.0,
    };
    let pool_pts = match reserve_usd.filter(|r| r.is_finite() && *r >= MIN_POOL_RESERVE_USD) {
        Some(r) => {
            let lo = MIN_POOL_RESERVE_USD.ln();
            let hi = 500_000.0f64.ln();
            ((r.ln() - lo) / (hi - lo)).clamp(0.0, 1.0) * 20.0
        }
        None => 10.0,
    };
    let liq_pts = (turnover_pts + pool_pts).min(60.0);

    let momentum = match (tape_side, change_24h.filter(|c| c.is_finite())) {
        (Some("long"), Some(ch)) if ch > 0.0 => 20.0 + (ch / 6.0).clamp(0.0, 1.0) * 20.0,
        (Some("long"), Some(ch)) if ch < -8.0 => 10.0,
        (Some("short"), Some(ch)) if ch < 0.0 => 20.0 + ((-ch) / 6.0).clamp(0.0, 1.0) * 20.0,
        (Some("short"), Some(ch)) if ch > 8.0 => 10.0,
        _ => 20.0,
    };
    (liq_pts + momentum).round().clamp(0.0, 100.0) as u32
}

pub fn catalyst_sentiment_score(news_index: f64, insights_count: usize, tape_side: Option<&str>) -> u32 {
    let idx = if news_index.is_finite() { news_index.clamp(0.0, 100.0) } else { 50.0 };
    let news_adj = match tape_side {
        Some("long") => (idx - 50.0) * 0.65,
        Some("short") => (50.0 - idx) * 0.65,
        _ => (idx - 50.0).abs() * 0.2,
    };
    let insight_boost = if tape_side.is_some() {
        insights_count.min(3) as f64 * 6.0
    } else {
        insights_count.min(3) as f64 * 3.0
    };
    (50.0 + news_adj + insight_boost).round().clamp(0.0, 100.0) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 86_400;

    fn bar(idx: usize, o: f64, h: f64, l: f64, c: f64, v: f64) -> Candle {
        Candle { t: 1_790_000_000 + idx as i64 * DAY, o, h, l, c, v }
    }

    #[test]
    fn fewer_than_twenty_closed_candles_always_returns_wait_with_zero_score() {
        for count in [0, 1, 10, 19] {
            let candles: Vec<Candle> = (0..count).map(|i| bar(i, 100.0, 102.0, 98.0, 101.0, 1000.0)).collect();
            let reading = score_tape(&candles, TapeContext { reserve_usd: Some(500_000.0), gap_pct: None, off_hours: false, parity_span: None, volume_unreliable: false });
            assert_eq!(reading.side, None, "count={count}");
            assert_eq!(reading.score, 0, "count={count}");
            assert_eq!(reading.factors, Factors::default(), "count={count}");
            assert_eq!(reading.guardrail, Some("insufficient_candles"));
            assert!(reading.risk.contains("A verdict needs 20."), "risk={}", reading.risk);
            assert!(reading.paint.marks.is_empty());
            assert!(reading.paint.boxes.is_empty());
            assert!(reading.paint.band.is_none());
            assert!(reading.paint.shadow.points.is_empty());
        }
    }

    fn bullish_uptrend_fvg_sweep_candles() -> Vec<Candle> {
        // 1) Base consolidation (bars 0..14) with prior lows >= 100.2 in [n-17..n-3]
        // 2) Displacement up (bars 15..16) creating a bullish FVG [104.5..107.5] and breaking 5-bar highs
        // 3) Pullback into discount & FVG (bars 17..18) followed by a liquidity sweep & rejection on bar 19
        let mut out = Vec::with_capacity(20);
        for i in 0..14 {
            let base = 100.0 + (i as f64) * 0.25;
            out.push(bar(i, base, base + 1.1, base - 0.8, base + 0.2, 1_000.0));
        }
        out.push(bar(14, 103.5, 104.5, 103.0, 104.2, 1_100.0));
        out.push(bar(15, 104.3, 111.0, 104.0, 110.5, 2_100.0));
        out.push(bar(16, 110.5, 116.0, 107.5, 115.0, 2_300.0));
        out.push(bar(17, 115.0, 117.0, 112.0, 113.0, 1_300.0));
        out.push(bar(18, 113.0, 113.5, 108.0, 108.5, 1_200.0));
        out.push(bar(19, 107.5, 108.0, 99.5, 106.2, 2_800.0));
        out
    }

    #[test]
    fn thin_pool_liquidity_forces_wait_guardrail_even_on_strong_pattern() {
        let candles = bullish_uptrend_fvg_sweep_candles();
        let healthy = score_tape(&candles, TapeContext { reserve_usd: Some(250_000.0), gap_pct: None, off_hours: false, parity_span: None, volume_unreliable: false });
        assert!(healthy.score >= 70, "expected strong pattern >= 70, got {}", healthy.score);
        assert_eq!(healthy.side, Some("long"));

        let thin = score_tape(&candles, TapeContext { reserve_usd: Some(5_000.0), gap_pct: None, off_hours: false, parity_span: None, volume_unreliable: false });
        assert_eq!(thin.side, None);
        assert_eq!(thin.guardrail, Some("thin_liquidity"));
        assert_eq!(thin.risk, "Thin pool liquidity (<$10k USD).");
        assert_eq!(thin.entry, None);
        assert_eq!(thin.level, None);
    }

    #[test]
    fn deterministic_bullish_uptrend_pullback_fvg_sweep_scores_long_above_seventy() {
        let candles = bullish_uptrend_fvg_sweep_candles();
        let reading = score_tape(&candles, TapeContext { reserve_usd: Some(300_000.0), gap_pct: Some(-1.5), off_hours: true, parity_span: None, volume_unreliable: false });
        assert_eq!(reading.side, Some("long"), "reading={reading:?}");
        assert!(reading.score >= 70, "expected >= 70, got {}", reading.score);
        assert!(reading.margin >= 12);
        let entry = reading.entry.expect("entry");
        let level = reading.level.expect("level");
        assert!(level < entry, "long invalidation {level} must be below entry {entry}");
        assert!(reading.paint.band.is_some());
        assert!(!reading.paint.boxes.is_empty(), "expected FVG/OB box");
        assert!(reading.paint.marks.iter().any(|m| m.kind == "spring" && m.side == "long"));
        assert!(reading.paint.marks.iter().any(|m| m.kind == "signal" && m.side == "long"));
        assert_eq!(reading.paint.shadow.points.len(), 6);
        assert!(reading.paint.shadow.note.contains("not a forecast"));
    }

    #[test]
    fn deterministic_bearish_downtrend_pullback_fvg_sweep_scores_short_above_seventy() {
        // Exact price inversion of the bullish pattern around 200.0.
        let bull = bullish_uptrend_fvg_sweep_candles();
        let bear: Vec<Candle> = bull
            .into_iter()
            .map(|c| Candle {
                t: c.t,
                o: 220.0 - c.o,
                h: 220.0 - c.l,
                l: 220.0 - c.h,
                c: 220.0 - c.c,
                v: c.v,
            })
            .collect();
        let reading = score_tape(&bear, TapeContext { reserve_usd: Some(300_000.0), gap_pct: Some(1.5), off_hours: true, parity_span: None, volume_unreliable: false });
        assert_eq!(reading.side, Some("short"), "reading={reading:?}");
        assert!(reading.score >= 70, "expected >= 70, got {}", reading.score);
        assert!(reading.margin >= 12);
        let entry = reading.entry.expect("entry");
        let level = reading.level.expect("level");
        assert!(level > entry, "short invalidation {level} must be above entry {entry}");
        assert!(reading.paint.marks.iter().any(|m| m.kind == "spring" && m.side == "short"));
        assert!(reading.paint.marks.iter().any(|m| m.kind == "signal" && m.side == "short"));
    }

    #[test]
    fn choppy_range_market_produces_wait_with_low_margin() {
        let mut candles = Vec::new();
        for i in 0..22 {
            let dir = if i % 2 == 0 { 1.0 } else { -1.0 };
            let o = 100.0 - dir * 0.5;
            let c = 100.0 + dir * 0.5;
            candles.push(bar(i, o, 102.0, 98.0, c, 1_000.0));
        }
        let reading = score_tape(&candles, TapeContext { reserve_usd: Some(250_000.0), gap_pct: None, off_hours: false, parity_span: None, volume_unreliable: false });
        assert_eq!(reading.side, None);
        assert!(reading.margin < 12 || reading.score < 60, "reading={reading:?}");
        assert!(reading.score > 0);
        assert!(reading.atr.is_some_and(|a| a > 0.0));
        assert_eq!(reading.entry, None);
        assert_eq!(reading.level, None);
    }

    #[test]
    fn off_hours_gap_and_issuer_parity_surface_alerts_and_guardrail() {
        let candles = bullish_uptrend_fvg_sweep_candles();
        let moderate = score_tape(
            &candles,
            TapeContext { reserve_usd: Some(300_000.0), gap_pct: Some(-1.8), off_hours: true, parity_span: Some(0.9), volume_unreliable: false },
        );
        assert_eq!(moderate.side, Some("long"));
        assert!(moderate.risk.contains("Off-hours NYSE gap -1.80%"), "risk={}", moderate.risk);
        assert!(moderate.risk.contains("Issuer spread 0.90%"), "risk={}", moderate.risk);

        let divergent = score_tape(
            &candles,
            TapeContext { reserve_usd: Some(300_000.0), gap_pct: Some(-1.8), off_hours: true, parity_span: Some(2.8), volume_unreliable: false },
        );
        assert_eq!(divergent.side, None);
        assert_eq!(divergent.guardrail, Some("issuer_divergence"));
        assert!(divergent.score >= 60);
        assert_eq!(divergent.lean, "long");
        assert!(divergent.atr.is_some());
    }

    #[test]
    fn conviction_summary_applies_weights_and_guardrail_labels() {
        let high = compute_conviction(ConvictionInput {
            tape_side: Some("long"),
            tape_score: 82,
            guardrail_active: false,
            is_rwa: false,
            context_score: 75,
            sentiment_score: 80,
        });
        assert_eq!(high.score, 80); // 0.6*82 + 0.2*75 + 0.2*80 = 49.2 + 15 + 16 = 80.2 -> 80
        assert_eq!(high.label, "High Conviction Long");

        let gated = compute_conviction(ConvictionInput {
            tape_side: Some("long"),
            tape_score: 82,
            guardrail_active: true,
            is_rwa: true,
            context_score: 75,
            sentiment_score: 80,
        });
        assert_eq!(gated.side, None);
        assert_eq!(gated.label, "Neutral / Wait");

        let downgraded = compute_conviction(ConvictionInput {
            tape_side: Some("short"),
            tape_score: 62,
            guardrail_active: false,
            is_rwa: true,
            context_score: 40,
            sentiment_score: 20,
        });
        // 0.5*62 + 0.3*40 + 0.2*20 = 31 + 12 + 4 = 47 < 60
        assert_eq!(downgraded.score, 47);
        assert_eq!(downgraded.side, None);
        assert_eq!(downgraded.label, "Neutral / Wait");
    }

    #[test]
    fn contradictory_ema_and_swing_break_caps_structure_at_ten() {
        // Strong uptrend so EMA8 > EMA21, then the final bar breaks below the prior 5-bar low.
        let mut candles: Vec<Candle> = (0..19)
            .map(|i| {
                let p = 100.0 + i as f64 * 1.5;
                bar(i, p, p + 1.0, p - 0.5, p + 0.8, 1_000.0)
            })
            .collect();
        // Last bar closes sharply below prior 5-bar low while EMA8 is still > EMA21.
        candles.push(bar(19, 127.0, 127.5, 115.0, 116.0, 1_200.0));
        let (long_struct, _, _) = score_structure(&candles, 125.0, 118.0, 2.5);
        assert!(long_struct <= 10, "contradictory structure must cap at 10, got {long_struct}");
    }

    #[test]
    fn volume_and_log_liquidity_scale_across_thresholds() {
        let mut candles: Vec<Candle> = (0..19).map(|i| bar(i, 100.0, 101.0, 99.0, 100.0, 1_000.0)).collect();
        // rvol = 2_000 / 1_000 = 2.0 -> rvol_norm = 1.0 -> 10 pts rvol
        candles.push(bar(19, 100.0, 101.0, 99.0, 100.0, 2_000.0));
        assert_eq!(score_volume(&candles, Some(5_000.0)), 10); // < $10k -> 0 liq pts
        assert_eq!(score_volume(&candles, Some(10_000.0)), 10); // $10k -> 0 liq pts
        assert_eq!(score_volume(&candles, Some(250_000.0)), 15); // $250k -> 5 liq pts
        assert_eq!(score_volume(&candles, None), 15); // spot proxy -> full 15 on strong rvol
    }

    #[test]
    fn poi_proximity_decays_from_fifteen_to_five_to_zero() {
        let atr_now = 2.0;
        let zone = PoiZone { t: 1_790_000_000, kind: "fvg", side: Bias::Long, top: 101.0, bottom: 99.0, bar_idx: 10 }; // mid = 100.0
        assert_eq!(score_poi(&[zone], 100.5, atr_now).0, 15); // d = 0.25 <= 0.5 -> 15
        assert_eq!(score_poi(&[zone], 101.0, atr_now).0, 15); // d = 0.50 -> 15
        assert_eq!(score_poi(&[zone], 102.0, atr_now).0, 10); // d = 1.00 -> 10
        assert_eq!(score_poi(&[zone], 103.0, atr_now).0, 5); // d = 1.50 -> 5
        assert_eq!(score_poi(&[zone], 103.2, atr_now).0, 0); // d = 1.60 > 1.5 -> 0
    }

    #[test]
    fn unreliable_volume_zeroes_the_factor_and_rescales_the_score() {
        let candles = bullish_uptrend_fvg_sweep_candles();
        let ctx = |unreliable| TapeContext { reserve_usd: None, gap_pct: None, off_hours: false, parity_span: None, volume_unreliable: unreliable };
        let with_vol = score_tape(&candles, ctx(false));
        let without = score_tape(&candles, ctx(true));
        assert_eq!(without.factors.volume, 0);
        assert_eq!(without.factors.manipulation, with_vol.factors.manipulation);
        // The remaining 85 points are rescaled to 100, so the score is not penalised for missing data.
        let raw = without.factors.total();
        let expected = (f64::from(raw) * 100.0 / 85.0).round() as u32;
        assert_eq!(without.long_score.max(without.short_score), expected);
    }

    #[test]
    fn off_hours_gap_alone_gives_no_manipulation_points() {
        let flat: Vec<Candle> = (0..30).map(|i| bar(i, 100.0, 100.5, 99.5, 100.0, 1000.0)).collect();
        let ctx = TapeContext { reserve_usd: Some(300_000.0), gap_pct: Some(-3.0), off_hours: true, parity_span: None, volume_unreliable: false };
        let (long, short, mark) = score_manipulation(&flat, ctx);
        assert_eq!((long, short), (0, 0));
        assert!(mark.is_none());
    }

    #[test]
    fn a_published_setup_carries_a_target_and_a_reward_to_risk() {
        let candles = bullish_uptrend_fvg_sweep_candles();
        let ctx = TapeContext { reserve_usd: Some(500_000.0), gap_pct: None, off_hours: false, parity_span: None, volume_unreliable: false };
        let reading = score_tape(&candles, ctx);
        assert_eq!(reading.side, Some("long"));
        let (entry, level, target, rr) = (reading.entry.unwrap(), reading.level.unwrap(), reading.target.unwrap(), reading.rr.unwrap());
        assert!(target > entry && entry > level);
        assert!(rr >= MIN_SETUP_RR);
        assert!(((target - entry) / (entry - level) - rr).abs() < 1e-9);
    }
}
