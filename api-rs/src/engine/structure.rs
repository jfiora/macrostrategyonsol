//! Causal market structure analysis: fractal swings, trend state, BOS/CHoCH,
//! displacement detection, and active dealing range (equilibrium + OTE).
//!
//! Strict causality invariant: a swing at index `i` with pivot radius `k`
//! requires `k` bars after `i` to confirm, so it is NEVER visible until
//! `confirmed_at = i + k`. Given `candles[..=t]`, only swings with
//! `confirmed_at <= t` are emitted.

use serde::Serialize;

use crate::{analytics::Bias, tape::Candle};

/// Default pivot radius (`k` bars on each side).
pub const DEFAULT_SWING_K: usize = 2;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SwingKind {
    High,
    Low,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Swing {
    pub idx: usize,
    pub t: i64,
    pub price: f64,
    pub kind: SwingKind,
    pub confirmed_at: usize,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Trend {
    Bull,
    Bear,
    Range,
}

impl Trend {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bull => "bull",
            Self::Bear => "bear",
            Self::Range => "range",
        }
    }

    pub fn matches_bias(self, bias: Bias) -> bool {
        matches!((self, bias), (Self::Bull, Bias::Long) | (Self::Bear, Bias::Short))
    }

    pub fn opposes_bias(self, bias: Bias) -> bool {
        matches!((self, bias), (Self::Bull, Bias::Short) | (Self::Bear, Bias::Long))
    }
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StructEventKind {
    Bos,
    Choch,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StructEvent {
    pub idx: usize,
    pub t: i64,
    pub kind: StructEventKind,
    pub dir: &'static str,
    pub broken_price: f64,
    pub broken_idx: usize,
    pub close_price: f64,
    pub displacement: bool,
}

impl StructEvent {
    pub fn bias(&self) -> Bias {
        if self.dir == "long" { Bias::Long } else { Bias::Short }
    }
}

/// Active dealing range defined by the impulse leg that produced the latest
/// structural break (or the latest confirmed swing pair in a range).
#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DealingRange {
    pub high: f64,
    pub low: f64,
    pub eq: f64,
    /// Optimal Trade Entry lower bound (62% retracement for short, 79% for long).
    pub ote_low: f64,
    /// Optimal Trade Entry upper bound (79% retracement for short, 62% for long).
    pub ote_high: f64,
    /// Position of the latest close in `[0.0, 1.0]` (0 = low, 1 = high).
    pub pos: f64,
    /// `"discount"` (< 0.5), `"premium"` (> 0.5), or `"equilibrium"`.
    pub zone_label: &'static str,
    pub in_ote_long: bool,
    pub in_ote_short: bool,
    pub origin_idx: usize,
    pub extreme_idx: usize,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StructureRead {
    pub trend: Trend,
    pub swings: Vec<Swing>,
    pub events: Vec<StructEvent>,
    pub last_event: Option<StructEvent>,
    pub protected_low: Option<Swing>,
    pub protected_high: Option<Swing>,
    pub dealing_range: Option<DealingRange>,
    pub displacement_bars: Vec<usize>,
}

/// True when `candle` is a displacement bar in direction `bias`:
/// body >= `min_atr_mult * atr` and close finishes in the extreme 25% of range.
pub fn is_displacement(candle: &Candle, atr: f64, bias: Bias, min_atr_mult: f64) -> bool {
    let range = candle.h - candle.l;
    if !atr.is_finite() || atr <= 1e-12 || range <= 1e-12 {
        return false;
    }
    match bias {
        Bias::Long => {
            let body = candle.c - candle.o;
            let close_pos = (candle.c - candle.l) / range;
            body >= min_atr_mult * atr && close_pos >= 0.70
        }
        Bias::Short => {
            let body = candle.o - candle.c;
            let close_pos = (candle.h - candle.c) / range;
            body >= min_atr_mult * atr && close_pos >= 0.70
        }
    }
}

/// Detect causal fractal swings with lookback `k` and prominence filter.
/// A swing at `i` is only emitted if `i + k < candles.len()` (confirmed).
pub fn detect_swings(candles: &[Candle], atr: &[f64], k: usize) -> Vec<Swing> {
    let n = candles.len();
    if n < 2 * k + 1 || k == 0 {
        return Vec::new();
    }

    let mut raw: Vec<Swing> = Vec::new();
    for i in k..(n - k) {
        let cur = &candles[i];
        let mut is_high = true;
        let mut is_low = true;

        for j in (i - k)..i {
            if candles[j].h > cur.h {
                is_high = false;
            }
            if candles[j].l < cur.l {
                is_low = false;
            }
        }
        for j in (i + 1)..=(i + k) {
            if candles[j].h >= cur.h {
                is_high = false;
            }
            if candles[j].l <= cur.l {
                is_low = false;
            }
        }

        let local_atr = atr.get(i).copied().unwrap_or(0.0);
        let min_prom = 0.35 * local_atr;

        if is_high {
            let local_min = candles[(i - k)..=(i + k)].iter().map(|c| c.l).fold(f64::INFINITY, f64::min);
            if cur.h - local_min >= min_prom {
                raw.push(Swing {
                    idx: i,
                    t: cur.t,
                    price: cur.h,
                    kind: SwingKind::High,
                    confirmed_at: i + k,
                });
            }
        }
        if is_low {
            let local_max = candles[(i - k)..=(i + k)].iter().map(|c| c.h).fold(f64::NEG_INFINITY, f64::max);
            if local_max - cur.l >= min_prom {
                raw.push(Swing {
                    idx: i,
                    t: cur.t,
                    price: cur.l,
                    kind: SwingKind::Low,
                    confirmed_at: i + k,
                });
            }
        }
    }

    // Consolidate consecutive same-kind swings by keeping the more extreme pivot
    // (preserving causality: only compare swings already confirmed).
    let mut cleaned: Vec<Swing> = Vec::with_capacity(raw.len());
    for sw in raw {
        if let Some(last) = cleaned.last_mut() {
            if last.kind == sw.kind {
                let replace = match sw.kind {
                    SwingKind::High => sw.price >= last.price,
                    SwingKind::Low => sw.price <= last.price,
                };
                if replace {
                    *last = sw;
                }
                continue;
            }
            // Filter negligible opposite swing (< 0.5 ATR from previous pivot).
            let local_atr = atr.get(sw.idx).copied().unwrap_or(0.0);
            if local_atr > 1e-12 && (sw.price - last.price).abs() < 0.5 * local_atr {
                continue;
            }
        }
        cleaned.push(sw);
    }

    cleaned
}

/// Analyze market structure strictly bar-by-bar from `candles` and `atr`.
pub fn analyze_structure(candles: &[Candle], atr: &[f64]) -> StructureRead {
    let n = candles.len();
    if n == 0 {
        return StructureRead {
            trend: Trend::Range,
            swings: Vec::new(),
            events: Vec::new(),
            last_event: None,
            protected_low: None,
            protected_high: None,
            dealing_range: None,
            displacement_bars: Vec::new(),
        };
    }

    let swings = detect_swings(candles, atr, DEFAULT_SWING_K);
    let mut displacement_bars = Vec::new();
    for i in 0..n {
        let a = atr.get(i).copied().unwrap_or(0.0);
        if is_displacement(&candles[i], a, Bias::Long, 1.25)
            || is_displacement(&candles[i], a, Bias::Short, 1.25)
        {
            displacement_bars.push(i);
        }
    }

    let mut trend = Trend::Range;
    let mut events: Vec<StructEvent> = Vec::new();
    let mut active_high: Option<Swing> = None;
    let mut active_low: Option<Swing> = None;
    let mut protected_low: Option<Swing> = None;
    let mut protected_high: Option<Swing> = None;
    let mut broken_high_idx: Option<usize> = None;
    let mut broken_low_idx: Option<usize> = None;

    // Track confirmed swings chronologically as each bar closes.
    let mut sw_cursor = 0usize;
    let mut confirmed_swings: Vec<Swing> = Vec::new();

    for i in 0..n {
        while sw_cursor < swings.len() && swings[sw_cursor].confirmed_at <= i {
            let sw = swings[sw_cursor];
            confirmed_swings.push(sw);
            match sw.kind {
                SwingKind::High => {
                    active_high = Some(sw);
                    if trend == Trend::Bear {
                        protected_high = Some(sw);
                    }
                }
                SwingKind::Low => {
                    active_low = Some(sw);
                    if trend == Trend::Bull {
                        protected_low = Some(sw);
                    }
                }
            }
            sw_cursor += 1;
        }

        let bar = &candles[i];
        let local_atr = atr.get(i).copied().unwrap_or(0.0);

        // Bullish structural break: candle closes above active swing high (or protected high in bear trend).
        let bull_target = if trend == Trend::Bear { protected_high.or(active_high) } else { active_high };
        if let Some(sh) = bull_target
            && broken_high_idx != Some(sh.idx)
            && bar.c > sh.price
        {
            let kind = match trend {
                Trend::Bear => StructEventKind::Choch,
                Trend::Bull | Trend::Range => StructEventKind::Bos,
            };
            let disp = is_displacement(bar, local_atr, Bias::Long, 1.15)
                || (i > 0 && is_displacement(&candles[i - 1], atr.get(i - 1).copied().unwrap_or(0.0), Bias::Long, 1.15));
            events.push(StructEvent {
                idx: i,
                t: bar.t,
                kind,
                dir: "long",
                broken_price: sh.price,
                broken_idx: sh.idx,
                close_price: bar.c,
                displacement: disp,
            });
            broken_high_idx = Some(sh.idx);
            trend = Trend::Bull;

            // Protected low becomes the lowest confirmed low (or raw bar low) between the broken high and this break.
            let origin = lowest_between(candles, &confirmed_swings, sh.idx, i);
            protected_low = Some(origin);
            protected_high = None;
        }

        // Bearish structural break: candle closes below active swing low (or protected low in bull trend).
        let bear_target = if trend == Trend::Bull { protected_low.or(active_low) } else { active_low };
        if let Some(sl) = bear_target
            && broken_low_idx != Some(sl.idx)
            && bar.c < sl.price
        {
            let kind = match trend {
                Trend::Bull => StructEventKind::Choch,
                Trend::Bear | Trend::Range => StructEventKind::Bos,
            };
            let disp = is_displacement(bar, local_atr, Bias::Short, 1.15)
                || (i > 0 && is_displacement(&candles[i - 1], atr.get(i - 1).copied().unwrap_or(0.0), Bias::Short, 1.15));
            events.push(StructEvent {
                idx: i,
                t: bar.t,
                kind,
                dir: "short",
                broken_price: sl.price,
                broken_idx: sl.idx,
                close_price: bar.c,
                displacement: disp,
            });
            broken_low_idx = Some(sl.idx);
            trend = Trend::Bear;

            let origin = highest_between(candles, &confirmed_swings, sl.idx, i);
            protected_high = Some(origin);
            protected_low = None;
        }
    }

    let last_event = events.last().copied();
    let dealing_range = compute_dealing_range(candles, trend, last_event, protected_low, protected_high, &swings);

    StructureRead {
        trend,
        swings,
        events,
        last_event,
        protected_low,
        protected_high,
        dealing_range,
        displacement_bars,
    }
}

fn lowest_between(candles: &[Candle], confirmed: &[Swing], start_idx: usize, end_idx: usize) -> Swing {
    if let Some(sw) = confirmed
        .iter()
        .filter(|s| s.kind == SwingKind::Low && s.idx >= start_idx && s.idx <= end_idx)
        .min_by(|a, b| a.price.total_cmp(&b.price))
    {
        return *sw;
    }
    let mut best_i = start_idx.min(end_idx);
    let mut best_l = candles[best_i].l;
    for (idx, c) in candles.iter().enumerate().take(end_idx + 1).skip(best_i) {
        if c.l < best_l {
            best_l = c.l;
            best_i = idx;
        }
    }
    Swing { idx: best_i, t: candles[best_i].t, price: best_l, kind: SwingKind::Low, confirmed_at: end_idx }
}

fn highest_between(candles: &[Candle], confirmed: &[Swing], start_idx: usize, end_idx: usize) -> Swing {
    if let Some(sw) = confirmed
        .iter()
        .filter(|s| s.kind == SwingKind::High && s.idx >= start_idx && s.idx <= end_idx)
        .max_by(|a, b| a.price.total_cmp(&b.price))
    {
        return *sw;
    }
    let mut best_i = start_idx.min(end_idx);
    let mut best_h = candles[best_i].h;
    for (idx, c) in candles.iter().enumerate().take(end_idx + 1).skip(best_i) {
        if c.h > best_h {
            best_h = c.h;
            best_i = idx;
        }
    }
    Swing { idx: best_i, t: candles[best_i].t, price: best_h, kind: SwingKind::High, confirmed_at: end_idx }
}

fn compute_dealing_range(
    candles: &[Candle],
    trend: Trend,
    last_event: Option<StructEvent>,
    protected_low: Option<Swing>,
    protected_high: Option<Swing>,
    swings: &[Swing],
) -> Option<DealingRange> {
    let n = candles.len();
    if n == 0 {
        return None;
    }
    let last_c = candles[n - 1].c;

    let (low, high, origin_idx, extreme_idx) = match (trend, last_event) {
        (Trend::Bull, Some(ev)) => {
            let origin = protected_low.map(|s| (s.price, s.idx)).unwrap_or_else(|| {
                let s = lowest_between(candles, swings, ev.broken_idx, ev.idx);
                (s.price, s.idx)
            });
            // Extreme is the highest high from the break bar onwards.
            let mut hi_idx = ev.idx;
            let mut hi = candles[ev.idx].h;
            for (idx, c) in candles.iter().enumerate().skip(ev.idx) {
                if c.h >= hi {
                    hi = c.h;
                    hi_idx = idx;
                }
            }
            (origin.0, hi, origin.1, hi_idx)
        }
        (Trend::Bear, Some(ev)) => {
            let origin = protected_high.map(|s| (s.price, s.idx)).unwrap_or_else(|| {
                let s = highest_between(candles, swings, ev.broken_idx, ev.idx);
                (s.price, s.idx)
            });
            let mut lo_idx = ev.idx;
            let mut lo = candles[ev.idx].l;
            for (idx, c) in candles.iter().enumerate().skip(ev.idx) {
                if c.l <= lo {
                    lo = c.l;
                    lo_idx = idx;
                }
            }
            (lo, origin.0, origin.1, lo_idx)
        }
        _ => {
            let last_hi = swings.iter().rev().find(|s| s.kind == SwingKind::High);
            let last_lo = swings.iter().rev().find(|s| s.kind == SwingKind::Low);
            match (last_lo, last_hi) {
                (Some(lo), Some(hi)) if hi.price > lo.price => (lo.price, hi.price, lo.idx, hi.idx),
                _ => {
                    let start = n.saturating_sub(20);
                    let hi = candles[start..].iter().map(|c| c.h).fold(f64::NEG_INFINITY, f64::max);
                    let lo = candles[start..].iter().map(|c| c.l).fold(f64::INFINITY, f64::min);
                    (lo, hi, start, n - 1)
                }
            }
        }
    };

    if !high.is_finite() || !low.is_finite() || high <= low {
        return None;
    }
    let span = high - low;
    let eq = low + 0.5 * span;
    let pos = ((last_c - low) / span).clamp(0.0, 1.0);
    // OTE for long = 62%–79% pullback from high => price in [low + 0.21*span, low + 0.38*span].
    // OTE for short = 62%–79% pullback from low => price in [low + 0.62*span, low + 0.79*span].
    let (ote_low, ote_high) = match trend {
        Trend::Bear => (low + 0.62 * span, low + 0.79 * span),
        _ => (low + 0.21 * span, low + 0.38 * span),
    };
    let in_ote_long = (0.21..=0.38).contains(&pos);
    let in_ote_short = (0.62..=0.79).contains(&pos);
    let zone_label = if pos < 0.45 {
        "discount"
    } else if pos > 0.55 {
        "premium"
    } else {
        "equilibrium"
    };

    Some(DealingRange {
        high,
        low,
        eq,
        ote_low,
        ote_high,
        pos,
        zone_label,
        in_ote_long,
        in_ote_short,
        origin_idx,
        extreme_idx,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analytics::atr_series;

    fn bar(i: usize, o: f64, h: f64, l: f64, c: f64) -> Candle {
        Candle { t: 1_790_000_000 + i as i64 * 3600, o, h, l, c, v: 1_000.0 }
    }

    #[test]
    fn swings_are_strictly_causal_and_never_look_ahead() {
        let mut candles = Vec::new();
        // Up to peak at idx 5, down to trough at idx 10, up to peak at idx 15, down to idx 20
        let closes = [
            100.0, 102.0, 104.0, 106.0, 108.0, 112.0, 109.0, 106.0, 103.0, 100.0,
            96.0, 99.0, 102.0, 106.0, 110.0, 116.0, 113.0, 110.0, 108.0, 105.0, 102.0,
        ];
        for (i, &c) in closes.iter().enumerate() {
            let prev = if i == 0 { c - 1.0 } else { closes[i - 1] };
            let wick_hi = if i == 5 || i == 15 { 1.0 } else { 0.3 };
            let wick_lo = if i == 10 { 1.0 } else { 0.3 };
            candles.push(bar(i, prev, c.max(prev) + wick_hi, c.min(prev) - wick_lo, c));
        }

        for t in 6..candles.len() {
            let prefix = &candles[..=t];
            let atr = atr_series(prefix, 14);
            let s_prefix = detect_swings(prefix, &atr, DEFAULT_SWING_K);
            for sw in &s_prefix {
                assert!(sw.confirmed_at <= t, "swing confirmed_at {} > prefix end {}", sw.confirmed_at, t);
            }
            // At t = 6 (only 1 bar after idx 5), swing high at 5 MUST NOT be confirmed yet.
            if t == 6 {
                assert!(s_prefix.iter().all(|s| s.idx != 5), "peak at 5 leaked before k=2 confirmation");
            }
            // At t = 7 (2 bars after idx 5), swing high at 5 IS confirmed.
            if t == 7 {
                assert!(s_prefix.iter().any(|s| s.idx == 5 && s.kind == SwingKind::High));
            }
        }
    }

    #[test]
    fn detects_bullish_bos_then_bearish_choch() {
        let prices = [
            100.0, 103.0, 106.0, 104.0, 102.0, // swing high @ 2 (~106.5)
            99.0, 101.0, 104.0,                // swing low @ 5 (~98.5)
            108.0, 112.0, 115.0,               // close > 106.5 -> Bullish BOS
            113.0, 110.0, 107.0,               // pullback -> swing high @ 10 (~115.5)
            105.0, 108.0, 111.0,               // swing low @ 14 (~104.5, protected low)
            109.0, 106.0, 101.0, 97.0,         // close < protected low -> Bearish CHoCH
        ];
        let mut candles = Vec::new();
        for (i, &c) in prices.iter().enumerate() {
            let o = if i == 0 { c - 0.5 } else { prices[i - 1] };
            candles.push(bar(i, o, o.max(c) + 0.5, o.min(c) - 0.5, c));
        }
        let atr = atr_series(&candles, 14);
        let read = analyze_structure(&candles, &atr);
        assert!(read.events.iter().any(|e| e.kind == StructEventKind::Bos && e.dir == "long"));
        assert!(read.events.iter().any(|e| e.kind == StructEventKind::Choch && e.dir == "short"));
        assert_eq!(read.trend, Trend::Bear);
        let dr = read.dealing_range.expect("dealing range exists");
        assert!(dr.high > dr.low);
    }
}
