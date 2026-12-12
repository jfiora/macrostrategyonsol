//! Causal Wyckoff trading-range analysis:
//! - Detects genuine horizontal trading ranges (minimum 18 bars, bounded ATR height,
//!   low net slope, at least 2 touches near support and 2 near resistance).
//! - Measures Effort vs. Result (relative volume vs. normalized bar spread) when
//!   per-bar volume is available; explicitly sets `volume_confirmed = false` when
//!   volume is unavailable/unreliable (never fabricates Wyckoff volume confirmation).
//! - Identifies schematic (`Accumulation`, `Distribution`, `ReAccumulation`,
//!   `ReDistribution`), phase (`A`–`E`), key events (`SC`/`BC`, `AR`, `ST`, `Spring`/
//!   `UTAD`, `SOS`/`SOW`, `LPS`/`LPSY`), and the Cause → Effect target projection.

use serde::Serialize;

use crate::{analytics::Bias, tape::Candle};

pub const MIN_WYCKOFF_BARS: usize = 18;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WyckoffSchematic {
    Accumulation,
    Distribution,
    ReAccumulation,
    ReDistribution,
}

impl WyckoffSchematic {
    pub fn bias(self) -> Bias {
        match self {
            Self::Accumulation | Self::ReAccumulation => Bias::Long,
            Self::Distribution | Self::ReDistribution => Bias::Short,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Accumulation => "Accumulation",
            Self::Distribution => "Distribution",
            Self::ReAccumulation => "Re-Accumulation",
            Self::ReDistribution => "Re-Distribution",
        }
    }
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
pub enum WyckoffPhase {
    A,
    B,
    C,
    D,
    E,
}

impl WyckoffPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::A => "A",
            Self::B => "B",
            Self::C => "C",
            Self::D => "D",
            Self::E => "E",
        }
    }
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum WyckoffEventKind {
    Sc,
    Bc,
    Ar,
    St,
    Spring,
    Utad,
    Sos,
    Sow,
    Lps,
    Lpsy,
}

impl WyckoffEventKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Sc => "SC",
            Self::Bc => "BC",
            Self::Ar => "AR",
            Self::St => "ST",
            Self::Spring => "Spring",
            Self::Utad => "UTAD",
            Self::Sos => "SOS",
            Self::Sow => "SOW",
            Self::Lps => "LPS",
            Self::Lpsy => "LPSY",
        }
    }
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WyckoffEvent {
    pub kind: WyckoffEventKind,
    pub idx: usize,
    pub t: i64,
    pub price: f64,
    pub rvol: Option<f64>,
    pub effort_result: Option<f64>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WyckoffRead {
    pub active: bool,
    pub schematic: WyckoffSchematic,
    pub phase: WyckoffPhase,
    pub range_start_idx: usize,
    pub range_high: f64,
    pub range_low: f64,
    pub range_bars: usize,
    pub events: Vec<WyckoffEvent>,
    /// True only when real per-bar volume confirmed climax/absorption/breakout.
    pub volume_confirmed: bool,
    /// Latest Effort/Result index (> 1.4 = high effort for narrow spread = absorption).
    pub effort_result: Option<f64>,
    /// Conservative 1x Cause → Effect target projected from the breakout edge.
    pub cause_target: f64,
    pub note: String,
}

/// Analyze whether `candles` contain an active Wyckoff trading range and classify its phase.
pub fn analyze_wyckoff(candles: &[Candle], atr: &[f64], volume_reliable: bool) -> Option<WyckoffRead> {
    let n = candles.len();
    if n < MIN_WYCKOFF_BARS + 4 {
        return None;
    }

    let atr_now = atr[n - 1];
    if !atr_now.is_finite() || atr_now <= 1e-12 {
        return None;
    }

    // Look for a consolidation box over the recent 20..50 bars (excluding the latest 6 bars
    // when computing the core box boundaries so Phase C/D/E excursions stand out clearly).
    let window_len = n.min(48);
    let win_start = n - window_len;
    let core_end = n.saturating_sub(4).max(win_start + MIN_WYCKOFF_BARS - 4);
    if core_end <= win_start + 10 {
        return None;
    }

    // Estimate core trading range using 10th / 90th percentile of lows / highs so a single
    // spring or UTAD wick does not distort the horizontal support/resistance boundaries.
    let mut core_highs: Vec<f64> = candles[win_start..core_end].iter().map(|c| c.h).collect();
    let mut core_lows: Vec<f64> = candles[win_start..core_end].iter().map(|c| c.l).collect();
    core_highs.sort_by(|a, b| a.total_cmp(b));
    core_lows.sort_by(|a, b| a.total_cmp(b));

    let hi_idx = ((core_highs.len() as f64) * 0.90).floor() as usize;
    let lo_idx = ((core_lows.len() as f64) * 0.10).floor() as usize;
    let range_high = core_highs[hi_idx.min(core_highs.len() - 1)];
    let range_low = core_lows[lo_idx.min(core_lows.len() - 1)];
    let height = range_high - range_low;

    if height <= 1.2 * atr_now || height > 9.0 * atr_now {
        return None;
    }

    // Validate horizontal range behavior: at least 2 touches near support and 2 near resistance,
    // and modest net drift across the core box (not a straight runaway trend).
    let edge_band = (0.18 * height).max(0.35 * atr_now);
    let sup_touches = candles[win_start..core_end]
        .iter()
        .filter(|c| c.l <= range_low + edge_band)
        .count();
    let res_touches = candles[win_start..core_end]
        .iter()
        .filter(|c| c.h >= range_high - edge_band)
        .count();
    if sup_touches < 2 || res_touches < 2 {
        return None;
    }

    let core_drift = (candles[core_end - 1].c - candles[win_start].c).abs();
    if core_drift > 1.35 * height {
        return None;
    }

    // Prior context before the trading range determines Accumulation vs. Re-Accumulation (and mirror).
    let prior_move = if win_start >= 6 {
        candles[win_start].c - candles[win_start - 6].c
    } else {
        candles[win_start + 3].c - candles[win_start].c
    };

    // Average volume across the range window (only meaningful when volume_reliable).
    let avg_vol = if volume_reliable {
        let sum: f64 = candles[win_start..n].iter().map(|c| c.v.max(0.0)).sum();
        let mean = sum / (n - win_start) as f64;
        (mean > 0.0).then_some(mean)
    } else {
        None
    };

    let bar_rvol = |idx: usize| -> Option<f64> {
        avg_vol.map(|av| candles[idx].v.max(0.0) / av)
    };
    let bar_er = |idx: usize| -> Option<f64> {
        let rvol = bar_rvol(idx)?;
        let spread = ((candles[idx].h - candles[idx].l) / atr[idx].max(1e-12)).max(0.25);
        Some(rvol / spread)
    };

    let mut events: Vec<WyckoffEvent> = Vec::new();
    let mut vol_confirmed = false;

    // Detect Phase A Climax (SC / BC) in the first half of the range window.
    let first_half_end = win_start + (core_end - win_start) / 2 + 2;
    let mut best_sc: Option<(usize, f64)> = None;
    let mut best_bc: Option<(usize, f64)> = None;
    for i in win_start..first_half_end.min(n) {
        let c = &candles[i];
        let spread = (c.h - c.l) / atr[i].max(1e-12);
        let rv = bar_rvol(i).unwrap_or(1.0);
        let climax_ok = if avg_vol.is_some() { spread >= 1.5 && rv >= 1.5 } else { spread >= 1.8 };
        if climax_ok {
            if c.c < c.o && c.l <= range_low + edge_band && best_sc.is_none_or(|(_, s)| spread > s) {
                best_sc = Some((i, spread));
            }
            if c.c > c.o && c.h >= range_high - edge_band && best_bc.is_none_or(|(_, s)| spread > s) {
                best_bc = Some((i, spread));
            }
        }
    }

    // Scan the second half + tail for Phase C (Spring / UTAD) and Phase D/E (SOS / SOW / LPS / LPSY).
    let scan_start = (win_start + 6).min(n - 1);
    let mut last_spring: Option<WyckoffEvent> = None;
    let mut last_utad: Option<WyckoffEvent> = None;
    let mut last_sos: Option<WyckoffEvent> = None;
    let mut last_sow: Option<WyckoffEvent> = None;
    let mut last_lps: Option<WyckoffEvent> = None;
    let mut last_lpsy: Option<WyckoffEvent> = None;

    for i in scan_start..n {
        let c = &candles[i];
        let rv = bar_rvol(i);
        let er = bar_er(i);
        let rng = (c.h - c.l).max(1e-12);
        let lower_wick = (c.o.min(c.c) - c.l).max(0.0) / rng;
        let upper_wick = (c.h - c.o.max(c.c)).max(0.0) / rng;

        // Spring: breaks below range_low and closes back inside range (with absorption wick or 2-bar reclaim).
        if c.l < range_low - 0.1 * atr_now && c.c >= range_low && lower_wick >= 0.30 {
            if rv.is_some_and(|v| v >= 1.2) {
                vol_confirmed = true;
            }
            last_spring = Some(WyckoffEvent { kind: WyckoffEventKind::Spring, idx: i, t: c.t, price: c.l, rvol: rv, effort_result: er });
        }

        // UTAD: breaks above range_high and closes back inside range.
        if c.h > range_high + 0.1 * atr_now && c.c <= range_high && upper_wick >= 0.30 {
            if rv.is_some_and(|v| v >= 1.2) {
                vol_confirmed = true;
            }
            last_utad = Some(WyckoffEvent { kind: WyckoffEventKind::Utad, idx: i, t: c.t, price: c.h, rvol: rv, effort_result: er });
        }

        // SOS: strong close above range_high.
        if c.c > range_high + 0.15 * atr_now && c.c > c.o {
            let vol_ok = rv.is_none_or(|v| v >= 1.15);
            if vol_ok {
                if rv.is_some() {
                    vol_confirmed = true;
                }
                last_sos = Some(WyckoffEvent { kind: WyckoffEventKind::Sos, idx: i, t: c.t, price: c.c, rvol: rv, effort_result: er });
            }
        }

        // SOW: strong close below range_low.
        if c.c < range_low - 0.15 * atr_now && c.c < c.o {
            let vol_ok = rv.is_none_or(|v| v >= 1.15);
            if vol_ok {
                if rv.is_some() {
                    vol_confirmed = true;
                }
                last_sow = Some(WyckoffEvent { kind: WyckoffEventKind::Sow, idx: i, t: c.t, price: c.c, rvol: rv, effort_result: er });
            }
        }
    }

    // LPS: pullback after SOS toward range_high holding support with contracting volume (when available).
    if let Some(sos) = last_sos {
        for i in (sos.idx + 1)..n {
            let c = &candles[i];
            let rv = bar_rvol(i);
            let er = bar_er(i);
            if c.l <= range_high + 0.45 * atr_now && c.c >= range_high - 0.15 * atr_now {
                if rv.is_some_and(|v| v <= 0.95) {
                    vol_confirmed = true;
                }
                last_lps = Some(WyckoffEvent { kind: WyckoffEventKind::Lps, idx: i, t: c.t, price: c.l, rvol: rv, effort_result: er });
            }
        }
    }
    if let Some(sow) = last_sow {
        for i in (sow.idx + 1)..n {
            let c = &candles[i];
            let rv = bar_rvol(i);
            let er = bar_er(i);
            if c.h >= range_low - 0.45 * atr_now && c.c <= range_low + 0.15 * atr_now {
                if rv.is_some_and(|v| v <= 0.95) {
                    vol_confirmed = true;
                }
                last_lpsy = Some(WyckoffEvent { kind: WyckoffEventKind::Lpsy, idx: i, t: c.t, price: c.h, rvol: rv, effort_result: er });
            }
        }
    }

    // Score Accumulation vs Distribution evidence to choose the active schematic.
    let mut bull_ev = 0i32;
    let mut bear_ev = 0i32;
    if best_sc.is_some() { bull_ev += 1; }
    if best_bc.is_some() { bear_ev += 1; }
    if last_spring.is_some() { bull_ev += 3; }
    if last_utad.is_some() { bear_ev += 3; }
    if last_sos.is_some() { bull_ev += 3; }
    if last_sow.is_some() { bear_ev += 3; }
    if last_lps.is_some() { bull_ev += 2; }
    if last_lpsy.is_some() { bear_ev += 2; }

    // If neither side has any Phase A/C/D event, check if price is cleanly sitting in Phase B.
    let last_c = candles[n - 1].c;
    let mid = (range_high + range_low) / 2.0;
    if bull_ev == 0 && bear_ev == 0 {
        if last_c <= mid { bull_ev += 1; } else { bear_ev += 1; }
    }

    let is_bull = bull_ev >= bear_ev;
    let schematic = match (is_bull, prior_move >= 0.0) {
        (true, false) => WyckoffSchematic::Accumulation,
        (true, true) => WyckoffSchematic::ReAccumulation,
        (false, true) => WyckoffSchematic::Distribution,
        (false, false) => WyckoffSchematic::ReDistribution,
    };

    // Populate chronological events for the chosen schematic.
    if is_bull {
        if let Some((i, _)) = best_sc {
            events.push(WyckoffEvent { kind: WyckoffEventKind::Sc, idx: i, t: candles[i].t, price: candles[i].l, rvol: bar_rvol(i), effort_result: bar_er(i) });
            if let Some((ar_i, ar_bar)) = candles[(i + 1)..core_end].iter().enumerate().max_by(|a, b| a.1.h.total_cmp(&b.1.h)) {
                let idx = i + 1 + ar_i;
                events.push(WyckoffEvent { kind: WyckoffEventKind::Ar, idx, t: ar_bar.t, price: ar_bar.h, rvol: bar_rvol(idx), effort_result: bar_er(idx) });
            }
        }
        if let Some(ev) = last_spring { events.push(ev); }
        if let Some(ev) = last_sos { events.push(ev); }
        if let Some(ev) = last_lps { events.push(ev); }
    } else {
        if let Some((i, _)) = best_bc {
            events.push(WyckoffEvent { kind: WyckoffEventKind::Bc, idx: i, t: candles[i].t, price: candles[i].h, rvol: bar_rvol(i), effort_result: bar_er(i) });
            if let Some((ar_i, ar_bar)) = candles[(i + 1)..core_end].iter().enumerate().min_by(|a, b| a.1.l.total_cmp(&b.1.l)) {
                let idx = i + 1 + ar_i;
                events.push(WyckoffEvent { kind: WyckoffEventKind::Ar, idx, t: ar_bar.t, price: ar_bar.l, rvol: bar_rvol(idx), effort_result: bar_er(idx) });
            }
        }
        if let Some(ev) = last_utad { events.push(ev); }
        if let Some(ev) = last_sow { events.push(ev); }
        if let Some(ev) = last_lpsy { events.push(ev); }
    }

    events.sort_by_key(|e| e.idx);

    let phase = if is_bull {
        if last_sos.is_some() && last_c > range_high + 0.5 * height {
            WyckoffPhase::E
        } else if last_lps.is_some() || last_sos.is_some() {
            WyckoffPhase::D
        } else if last_spring.is_some() {
            WyckoffPhase::C
        } else if best_sc.is_some() && (n - win_start) < 22 {
            WyckoffPhase::A
        } else {
            WyckoffPhase::B
        }
    } else if last_sow.is_some() && last_c < range_low - 0.5 * height {
        WyckoffPhase::E
    } else if last_lpsy.is_some() || last_sow.is_some() {
        WyckoffPhase::D
    } else if last_utad.is_some() {
        WyckoffPhase::C
    } else if best_bc.is_some() && (n - win_start) < 22 {
        WyckoffPhase::A
    } else {
        WyckoffPhase::B
    };

    let cause_target = if is_bull { range_high + height } else { (range_low - height).max(range_low * 0.1) };
    let effort_result = bar_er(n - 1);
    let vol_note = if volume_reliable {
        if vol_confirmed { "volume-confirmed" } else { "per-bar volume present (neutral)" }
    } else {
        "price-structure only (no per-bar volume on source)"
    };
    let note = format!("{} Phase {} ({} bars, {vol_note}).", schematic.label(), phase.as_str(), n - win_start);

    Some(WyckoffRead {
        active: true,
        schematic,
        phase,
        range_start_idx: win_start,
        range_high,
        range_low,
        range_bars: n - win_start,
        events,
        volume_confirmed: volume_reliable && vol_confirmed,
        effort_result,
        cause_target,
        note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analytics::atr_series;

    #[test]
    fn detects_accumulation_spring_and_respects_volume_reliability() {
        let mut candles = Vec::new();
        let t0 = 1_790_000_000i64;
        // Prior downtrend (6 bars: 120 -> 102)
        for i in 0..6 {
            let o = 120.0 - i as f64 * 3.0;
            candles.push(Candle { t: t0 + i as i64 * 3600, o, h: o + 0.8, l: o - 3.5, c: o - 3.0, v: 1_200.0 });
        }
        // Horizontal range between 98 and 106 for 22 bars
        for j in 0..22 {
            let idx = 6 + j;
            let phase = j % 4;
            let (o, h, l, c, v) = match phase {
                0 => (101.0, 102.0, 98.1, 99.5, if j == 0 { 3_000.0 } else { 1_000.0 }),
                1 => (99.5, 105.8, 99.2, 104.8, 1_100.0),
                2 => (104.8, 105.9, 101.5, 102.0, 900.0),
                _ => (102.0, 102.5, 98.2, 100.5, 950.0),
            };
            candles.push(Candle { t: t0 + idx as i64 * 3600, o, h, l, c, v });
        }
        // Phase C Spring bar: wicks down to 95.5 below 98, reclaims to 100.2 on 2.4x volume
        candles.push(Candle { t: t0 + 28 * 3600, o: 99.5, h: 100.6, l: 95.5, c: 100.2, v: 2_600.0 });

        let atr = atr_series(&candles, 14);
        let with_vol = analyze_wyckoff(&candles, &atr, true).expect("wyckoff range detected");
        assert_eq!(with_vol.schematic, WyckoffSchematic::Accumulation);
        assert_eq!(with_vol.phase, WyckoffPhase::C);
        assert!(with_vol.volume_confirmed);
        assert!(with_vol.events.iter().any(|e| e.kind == WyckoffEventKind::Spring));

        // Same candles when volume is unreliable -> must never claim volume confirmation
        let no_vol = analyze_wyckoff(&candles, &atr, false).expect("range still detected");
        assert!(!no_vol.volume_confirmed);
        assert!(no_vol.note.contains("no per-bar volume"));
    }
}
