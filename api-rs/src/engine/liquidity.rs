//! Liquidity map and sweep detection:
//! - Equal Highs / Equal Lows (`EQH` / `EQL`) from confirmed swings within `0.15 ATR`
//! - Previous Day High / Low (`PDH` / `PDL`)
//! - Session High / Low (`Asia`, `London`, `NY`) and Weekly Open
//! - Confirmed swing pools (BSL / SSL)
//! - Causal liquidity sweep detection (wick beyond level + reclaim inside within 1–3 bars)
//! - Current killzone / session classification

use std::collections::BTreeMap;

use serde::Serialize;

use crate::{
    analytics::Bias,
    engine::structure::{Swing, SwingKind},
    session::et_parts,
    tape::Candle,
};

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LiquidityKind {
    Eqh,
    Eql,
    Pdh,
    Pdl,
    AsiaHigh,
    AsiaLow,
    LondonHigh,
    LondonLow,
    NyOpenHigh,
    NyOpenLow,
    WeekOpen,
    SwingHigh,
    SwingLow,
}

impl LiquidityKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Eqh => "EQH",
            Self::Eql => "EQL",
            Self::Pdh => "PDH",
            Self::Pdl => "PDL",
            Self::AsiaHigh => "Asia High",
            Self::AsiaLow => "Asia Low",
            Self::LondonHigh => "London High",
            Self::LondonLow => "London Low",
            Self::NyOpenHigh => "NY Open High",
            Self::NyOpenLow => "NY Open Low",
            Self::WeekOpen => "Weekly Open",
            Self::SwingHigh => "Swing High (BSL)",
            Self::SwingLow => "Swing Low (SSL)",
        }
    }

    pub fn priority(self) -> u8 {
        match self {
            Self::Eqh | Self::Eql => 5,
            Self::Pdh | Self::Pdl => 4,
            Self::AsiaHigh | Self::AsiaLow | Self::LondonHigh | Self::LondonLow | Self::NyOpenHigh | Self::NyOpenLow => 3,
            Self::WeekOpen => 2,
            Self::SwingHigh | Self::SwingLow => 1,
        }
    }
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LiquiditySide {
    /// Buy-side liquidity resting above highs (targeted by longs / swept before shorts).
    BuySide,
    /// Sell-side liquidity resting below lows (targeted by shorts / swept before longs).
    SellSide,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiquidityLevel {
    pub price: f64,
    pub kind: LiquidityKind,
    pub side: LiquiditySide,
    pub formed_idx: usize,
    pub swept: bool,
    pub swept_idx: Option<usize>,
    pub touches: usize,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SweepEvent {
    /// Bar index where the reclaim closed back inside the level.
    pub idx: usize,
    pub t: i64,
    /// Trade direction implied by the sweep (`long` after SSL sweep, `short` after BSL sweep).
    pub dir: &'static str,
    pub level_kind: LiquidityKind,
    pub level_price: f64,
    /// Extreme wick reached during the sweep (natural invalidation anchor).
    pub extreme_price: f64,
    pub wick_ratio: f64,
}

impl SweepEvent {
    pub fn bias(&self) -> Bias {
        if self.dir == "long" { Bias::Long } else { Bias::Short }
    }
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Killzone {
    Asia,
    London,
    NyOpen,
    NySession,
    OffHours,
}

impl Killzone {
    pub fn label(self) -> &'static str {
        match self {
            Self::Asia => "Asia",
            Self::London => "London",
            Self::NyOpen => "NY Open",
            Self::NySession => "NY Session",
            Self::OffHours => "Off-Hours",
        }
    }

    pub fn is_active_window(self) -> bool {
        !matches!(self, Self::OffHours)
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiquidityMap {
    pub levels: Vec<LiquidityLevel>,
    pub recent_sweeps: Vec<SweepEvent>,
    pub last_sweep: Option<SweepEvent>,
    pub killzone: Killzone,
    pub pdh: Option<f64>,
    pub pdl: Option<f64>,
}

/// Classify a candle timestamp (seconds) into a trading session / killzone.
pub fn classify_killzone(ts_sec: i64) -> Killzone {
    let p = et_parts(ts_sec * 1000);
    let et_mins = p.hour * 60 + p.minute;
    let utc_hour = ((ts_sec.rem_euclid(86_400)) / 3_600) as u32;

    // NY Open Killzone: 08:30–11:00 ET (covers NYSE open 09:30 ET + ORB)
    if (8 * 60 + 30..11 * 60).contains(&et_mins) {
        return Killzone::NyOpen;
    }
    // NY regular session afternoon: 11:00–16:00 ET
    if (11 * 60..16 * 60).contains(&et_mins) {
        return Killzone::NySession;
    }
    // London Killzone: 07:00–11:00 UTC
    if (7..11).contains(&utc_hour) {
        return Killzone::London;
    }
    // Asia Range: 00:00–05:00 UTC
    if utc_hour < 5 {
        return Killzone::Asia;
    }
    Killzone::OffHours
}

/// Build the causal liquidity map and detect sweeps over the recent window.
pub fn analyze_liquidity(candles: &[Candle], swings: &[Swing], atr: &[f64]) -> LiquidityMap {
    let n = candles.len();
    if n == 0 {
        return LiquidityMap {
            levels: Vec::new(),
            recent_sweeps: Vec::new(),
            last_sweep: None,
            killzone: Killzone::OffHours,
            pdh: None,
            pdl: None,
        };
    }

    let atr_now = atr[n - 1].max(1e-12);
    let killzone = classify_killzone(candles[n - 1].t);
    let mut levels: Vec<LiquidityLevel> = Vec::new();

    // 1. Equal Highs (EQH) and Equal Lows (EQL) from confirmed swings.
    let eq_tol = 0.18 * atr_now;
    let highs: Vec<&Swing> = swings.iter().filter(|s| s.kind == SwingKind::High).collect();
    let lows: Vec<&Swing> = swings.iter().filter(|s| s.kind == SwingKind::Low).collect();

    collect_equal_clusters(&highs, eq_tol, LiquidityKind::Eqh, LiquiditySide::BuySide, &mut levels);
    collect_equal_clusters(&lows, eq_tol, LiquidityKind::Eql, LiquiditySide::SellSide, &mut levels);

    // 2. Confirmed swing pools (most recent 6 highs & 6 lows not already absorbed by EQH/EQL).
    for sw in highs.iter().rev().take(6) {
        if !levels.iter().any(|l| l.side == LiquiditySide::BuySide && (l.price - sw.price).abs() <= eq_tol) {
            levels.push(LiquidityLevel {
                price: sw.price,
                kind: LiquidityKind::SwingHigh,
                side: LiquiditySide::BuySide,
                formed_idx: sw.confirmed_at,
                swept: false,
                swept_idx: None,
                touches: 1,
            });
        }
    }
    for sw in lows.iter().rev().take(6) {
        if !levels.iter().any(|l| l.side == LiquiditySide::SellSide && (l.price - sw.price).abs() <= eq_tol) {
            levels.push(LiquidityLevel {
                price: sw.price,
                kind: LiquidityKind::SwingLow,
                side: LiquiditySide::SellSide,
                formed_idx: sw.confirmed_at,
                swept: false,
                swept_idx: None,
                touches: 1,
            });
        }
    }

    // 3. Previous Day High / Low (PDH / PDL) and Session High/Low (for intraday series).
    let bar_step = candles.windows(2).map(|w| w[1].t - w[0].t).filter(|d| *d > 0).min().unwrap_or(86_400);
    let (pdh, pdl) = collect_day_and_session_levels(candles, bar_step, &mut levels);

    // 4. Scan strictly forward from each level's formation index to mark sweeps.
    let mut sweeps: Vec<SweepEvent> = Vec::new();
    let recent_start = n.saturating_sub(25);

    for lvl in levels.iter_mut() {
        let scan_from = (lvl.formed_idx + 1).min(n);
        let mut i = scan_from;
        while i < n {
            let c = &candles[i];
            match lvl.side {
                LiquiditySide::SellSide => {
                    if c.l < lvl.price {
                        // Look for reclaim (close >= lvl.price) on bar i or up to i + 2.
                        let mut extreme = c.l;
                        let mut reclaimed_at: Option<usize> = None;
                        let end = (i + 2).min(n - 1);
                        for (j, bar) in candles.iter().enumerate().take(end + 1).skip(i) {
                            extreme = extreme.min(bar.l);
                            if bar.c >= lvl.price {
                                reclaimed_at = Some(j);
                                break;
                            }
                        }
                        lvl.swept = true;
                        lvl.swept_idx = Some(reclaimed_at.unwrap_or(i));
                        if let Some(r_idx) = reclaimed_at
                            && r_idx >= recent_start
                        {
                            let rb = &candles[r_idx];
                            let rng = (rb.h - rb.l).max(1e-12);
                            let wick_ratio = (rb.o.min(rb.c) - extreme).max(0.0) / rng;
                            sweeps.push(SweepEvent {
                                idx: r_idx,
                                t: rb.t,
                                dir: "long",
                                level_kind: lvl.kind,
                                level_price: lvl.price,
                                extreme_price: extreme,
                                wick_ratio,
                            });
                        }
                        break;
                    }
                }
                LiquiditySide::BuySide => {
                    if c.h > lvl.price {
                        let mut extreme = c.h;
                        let mut reclaimed_at: Option<usize> = None;
                        let end = (i + 2).min(n - 1);
                        for (j, bar) in candles.iter().enumerate().take(end + 1).skip(i) {
                            extreme = extreme.max(bar.h);
                            if bar.c <= lvl.price {
                                reclaimed_at = Some(j);
                                break;
                            }
                        }
                        lvl.swept = true;
                        lvl.swept_idx = Some(reclaimed_at.unwrap_or(i));
                        if let Some(r_idx) = reclaimed_at
                            && r_idx >= recent_start
                        {
                            let rb = &candles[r_idx];
                            let rng = (rb.h - rb.l).max(1e-12);
                            let wick_ratio = (extreme - rb.o.max(rb.c)).max(0.0) / rng;
                            sweeps.push(SweepEvent {
                                idx: r_idx,
                                t: rb.t,
                                dir: "short",
                                level_kind: lvl.kind,
                                level_price: lvl.price,
                                extreme_price: extreme,
                                wick_ratio,
                            });
                        }
                        break;
                    }
                }
            }
            i += 1;
        }
    }

    sweeps.sort_by(|a, b| a.idx.cmp(&b.idx).then_with(|| a.level_kind.priority().cmp(&b.level_kind.priority())));
    // Keep the highest-priority sweep per (idx, dir).
    let mut dedup_sweeps: Vec<SweepEvent> = Vec::new();
    for sw in sweeps {
        if let Some(last) = dedup_sweeps.last_mut()
            && last.idx == sw.idx
            && last.dir == sw.dir
        {
            if sw.level_kind.priority() >= last.level_kind.priority() {
                *last = sw;
            }
            continue;
        }
        dedup_sweeps.push(sw);
    }

    let last_sweep = dedup_sweeps.last().copied();
    LiquidityMap {
        levels,
        recent_sweeps: dedup_sweeps,
        last_sweep,
        killzone,
        pdh,
        pdl,
    }
}

fn collect_equal_clusters(
    swings: &[&Swing],
    tol: f64,
    kind: LiquidityKind,
    side: LiquiditySide,
    out: &mut Vec<LiquidityLevel>,
) {
    let mut used = vec![false; swings.len()];
    for i in 0..swings.len() {
        if used[i] {
            continue;
        }
        let mut cluster = vec![swings[i]];
        used[i] = true;
        for j in (i + 1)..swings.len() {
            if !used[j] && (swings[j].price - swings[i].price).abs() <= tol {
                cluster.push(swings[j]);
                used[j] = true;
            }
        }
        if cluster.len() >= 2 {
            let price = match side {
                LiquiditySide::BuySide => cluster.iter().map(|s| s.price).fold(f64::NEG_INFINITY, f64::max),
                LiquiditySide::SellSide => cluster.iter().map(|s| s.price).fold(f64::INFINITY, f64::min),
            };
            let formed_idx = cluster.iter().map(|s| s.confirmed_at).max().unwrap_or(0);
            out.push(LiquidityLevel {
                price,
                kind,
                side,
                formed_idx,
                swept: false,
                swept_idx: None,
                touches: cluster.len(),
            });
        }
    }
}

fn collect_day_and_session_levels(
    candles: &[Candle],
    bar_step: i64,
    out: &mut Vec<LiquidityLevel>,
) -> (Option<f64>, Option<f64>) {
    let n = candles.len();
    if n < 3 {
        return (None, None);
    }

    // Group bars by UTC day key (ts / 86400).
    let mut days: BTreeMap<i64, (f64, f64, usize)> = BTreeMap::new();
    for (idx, c) in candles.iter().enumerate() {
        let day_key = c.t.div_euclid(86_400);
        days.entry(day_key)
            .and_modify(|e| {
                e.0 = e.0.max(c.h);
                e.1 = e.1.min(c.l);
                e.2 = idx;
            })
            .or_insert((c.h, c.l, idx));
    }

    let last_day = candles[n - 1].t.div_euclid(86_400);
    let prev_day = days.range(..last_day).next_back().map(|(_, &v)| v);
    let (pdh, pdl) = if let Some((hi, lo, end_idx)) = prev_day {
        out.push(LiquidityLevel {
            price: hi,
            kind: LiquidityKind::Pdh,
            side: LiquiditySide::BuySide,
            formed_idx: end_idx,
            swept: false,
            swept_idx: None,
            touches: 1,
        });
        out.push(LiquidityLevel {
            price: lo,
            kind: LiquidityKind::Pdl,
            side: LiquiditySide::SellSide,
            formed_idx: end_idx,
            swept: false,
            swept_idx: None,
            touches: 1,
        });
        (Some(hi), Some(lo))
    } else {
        (None, None)
    };

    // Intraday session levels (Asia 00-05 UTC, London 07-11 UTC, NY Open 09:30-10:30 ET)
    if bar_step <= 4 * 3600 {
        add_completed_session(candles, last_day, |c| {
            let h = c.t.rem_euclid(86_400) / 3600;
            h < 5
        }, LiquidityKind::AsiaHigh, LiquidityKind::AsiaLow, out);

        add_completed_session(candles, last_day, |c| {
            let h = c.t.rem_euclid(86_400) / 3600;
            (7..11).contains(&h)
        }, LiquidityKind::LondonHigh, LiquidityKind::LondonLow, out);

        add_completed_session(candles, last_day, |c| {
            let p = et_parts(c.t * 1000);
            let mins = p.hour * 60 + p.minute;
            (9 * 60 + 30..10 * 60 + 30).contains(&mins)
        }, LiquidityKind::NyOpenHigh, LiquidityKind::NyOpenLow, out);
    }

    (pdh, pdl)
}

fn add_completed_session(
    candles: &[Candle],
    target_day: i64,
    in_session: impl Fn(&Candle) -> bool,
    hi_kind: LiquidityKind,
    lo_kind: LiquidityKind,
    out: &mut Vec<LiquidityLevel>,
) {
    let n = candles.len();
    let mut hi = f64::NEG_INFINITY;
    let mut lo = f64::INFINITY;
    let mut last_idx: Option<usize> = None;
    for (idx, c) in candles.iter().enumerate() {
        if c.t.div_euclid(86_400) == target_day && in_session(c) {
            hi = hi.max(c.h);
            lo = lo.min(c.l);
            last_idx = Some(idx);
        }
    }
    // Only publish the session range once at least one bar after the session has closed.
    if let Some(end_idx) = last_idx
        && end_idx + 1 < n
        && !in_session(&candles[n - 1])
        && hi > lo
    {
        out.push(LiquidityLevel {
            price: hi,
            kind: hi_kind,
            side: LiquiditySide::BuySide,
            formed_idx: end_idx,
            swept: false,
            swept_idx: None,
            touches: 1,
        });
        out.push(LiquidityLevel {
            price: lo,
            kind: lo_kind,
            side: LiquiditySide::SellSide,
            formed_idx: end_idx,
            swept: false,
            swept_idx: None,
            touches: 1,
        });
    }
}

/// Find the best opposing unswept liquidity targets above (for Long) or below (for Short) `entry`.
pub fn opposing_targets(map: &LiquidityMap, bias: Bias, entry: f64, min_dist: f64) -> Vec<LiquidityLevel> {
    let mut candidates: Vec<LiquidityLevel> = map
        .levels
        .iter()
        .copied()
        .filter(|l| !l.swept)
        .filter(|l| match bias {
            Bias::Long => l.side == LiquiditySide::BuySide && l.price >= entry + min_dist,
            Bias::Short => l.side == LiquiditySide::SellSide && l.price <= entry - min_dist,
        })
        .collect();
    candidates.sort_by(|a, b| match bias {
        Bias::Long => a.price.total_cmp(&b.price),
        Bias::Short => b.price.total_cmp(&a.price),
    });
    candidates
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analytics::atr_series;
    use crate::engine::structure::{DEFAULT_SWING_K, detect_swings};

    #[test]
    fn detects_equal_lows_and_reclaimed_sweep() {
        let mut candles = Vec::new();
        let base_t = 1_790_000_000i64;
        // Two equal swing lows around 95.0 at idx 4 and idx 12, then swept at idx 19 (wick 94.0, close 96.2)
        let lows = [
            100.0, 99.0, 98.0, 96.5, 95.0, 97.0, 99.0, 101.0,
            102.0, 100.0, 98.0, 96.5, 95.05, 97.5, 99.5, 101.5,
            100.0, 98.5, 96.8, 94.0,
        ];
        for (i, &l) in lows.iter().enumerate() {
            let (o, h, c) = if i == 19 {
                (96.5, 96.8, 96.2) // sweeps 95.0 to 94.0, reclaims above 95.0
            } else {
                (l + 1.0, l + 2.2, l + 1.2)
            };
            candles.push(Candle { t: base_t + i as i64 * 3600, o, h, l, c, v: 1_000.0 });
        }
        let atr = atr_series(&candles, 14);
        let swings = detect_swings(&candles, &atr, DEFAULT_SWING_K);
        let map = analyze_liquidity(&candles, &swings, &atr);
        assert!(map.levels.iter().any(|l| l.kind == LiquidityKind::Eql), "expected EQL cluster");
        let sw = map.last_sweep.expect("expected reclaimed SSL sweep");
        assert_eq!(sw.dir, "long");
        assert_eq!(sw.idx, 19);
        assert!((sw.extreme_price - 94.0).abs() < 1e-9);
    }
}
