//! Points of Interest (Order Blocks & Fair Value Gaps) with strict SMC validation
//! and mitigation lifecycle tracking (`fresh`, `tested`, `mitigated`).
//!
//! Rules:
//! - An **FVG** must have a real imbalance gap >= `0.20 * ATR` (filters 1-tick dust).
//! - An **Order Block** is the last opposing candle immediately before a displacement
//!   leg that *actually produced a structural break* (`BOS` or `CHoCH`), optionally
//!   leaving an FVG in the same impulse.
//! - Mitigation is scanned causally after formation:
//!   - `Fresh`: untouched since formation
//!   - `Tested`: price wicked into the zone and held on close
//!   - `Mitigated`: a subsequent bar closed completely through the far boundary

use serde::Serialize;

use crate::{
    analytics::Bias,
    engine::structure::{DealingRange, StructEvent, is_displacement},
    tape::Candle,
};

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PoiKind {
    Ob,
    Fvg,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ZoneState {
    Fresh,
    Tested,
    Mitigated,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Poi {
    pub kind: PoiKind,
    pub side: &'static str,
    pub top: f64,
    pub bottom: f64,
    pub born_idx: usize,
    pub t: i64,
    pub state: ZoneState,
    pub caused_bos: bool,
    pub has_fvg: bool,
    pub in_dealing_zone: bool,
    pub touches: usize,
}

impl Poi {
    pub fn bias(&self) -> Bias {
        if self.side == "long" { Bias::Long } else { Bias::Short }
    }

    pub fn mid(&self) -> f64 {
        (self.top + self.bottom) / 2.0
    }

    /// True if `candle` is actively testing this POI (high/low overlaps `[bottom, top]`
    /// with a small `tol` buffer and does not invalidate the far edge on close).
    pub fn is_tested_by(&self, candle: &Candle, tol: f64) -> bool {
        match self.bias() {
            Bias::Long => candle.l <= self.top + tol && candle.c >= self.bottom - tol,
            Bias::Short => candle.h >= self.bottom - tol && candle.c <= self.top + tol,
        }
    }
}

/// Detect active (`Fresh` or `Tested`) FVGs and structurally-backed Order Blocks.
pub fn analyze_pois(
    candles: &[Candle],
    atr: &[f64],
    events: &[StructEvent],
    dealing_range: Option<DealingRange>,
) -> Vec<Poi> {
    let n = candles.len();
    if n < 5 {
        return Vec::new();
    }

    let lookback_start = n.saturating_sub(60);
    let mut pois: Vec<Poi> = Vec::new();

    // 1. Fair Value Gaps (3-candle imbalance >= 0.20 * ATR)
    for i in (lookback_start + 2)..n {
        let local_atr = atr[i - 1].max(atr[i]);
        if local_atr <= 1e-12 {
            continue;
        }
        let (a, b, c) = (&candles[i - 2], &candles[i - 1], &candles[i]);
        let min_gap = 0.20 * local_atr;

        if c.l - a.h >= min_gap {
            let (bottom, top) = (a.h, c.l);
            let (state, touches) = track_mitigation(candles, i + 1, Bias::Long, bottom, top);
            if state != ZoneState::Mitigated {
                let caused_bos = events.iter().any(|e| e.dir == "long" && e.idx >= i - 1 && e.idx <= i + 2);
                pois.push(Poi {
                    kind: PoiKind::Fvg,
                    side: "long",
                    top,
                    bottom,
                    born_idx: i - 1,
                    t: b.t,
                    state,
                    caused_bos,
                    has_fvg: true,
                    in_dealing_zone: in_favorable_zone(Bias::Long, (top + bottom) / 2.0, dealing_range),
                    touches,
                });
            }
        } else if a.l - c.h >= min_gap {
            let (bottom, top) = (c.h, a.l);
            let (state, touches) = track_mitigation(candles, i + 1, Bias::Short, bottom, top);
            if state != ZoneState::Mitigated {
                let caused_bos = events.iter().any(|e| e.dir == "short" && e.idx >= i - 1 && e.idx <= i + 2);
                pois.push(Poi {
                    kind: PoiKind::Fvg,
                    side: "short",
                    top,
                    bottom,
                    born_idx: i - 1,
                    t: b.t,
                    state,
                    caused_bos,
                    has_fvg: true,
                    in_dealing_zone: in_favorable_zone(Bias::Short, (top + bottom) / 2.0, dealing_range),
                    touches,
                });
            }
        }
    }

    // 2. Structurally-backed Order Blocks: origin candle of each BOS / CHoCH impulse leg.
    for ev in events.iter().filter(|e| e.idx >= lookback_start) {
        let bias = ev.bias();
        let search_lo = ev.idx.saturating_sub(6).max(1);
        // Find the last opposing candle before the break bar (or the start of the displacement leg).
        let ob_idx = match bias {
            Bias::Long => (search_lo..=ev.idx).rev().find(|&idx| candles[idx].c < candles[idx].o),
            Bias::Short => (search_lo..=ev.idx).rev().find(|&idx| candles[idx].c > candles[idx].o),
        };
        let Some(ob_i) = ob_idx else {
            continue;
        };

        // Confirm there was actual displacement leaving this OB.
        let disp_end = (ev.idx + 1).min(n - 1);
        let has_disp = ((ob_i + 1)..=disp_end).any(|j| {
            let a = atr.get(j).copied().unwrap_or(0.0);
            is_displacement(&candles[j], a, bias, 1.1)
        });
        if !has_disp && !ev.displacement {
            continue;
        }

        let ob_bar = &candles[ob_i];
        let (bottom, top) = (ob_bar.l, ob_bar.h);
        if top <= bottom {
            continue;
        }
        let scan_start = (ev.idx + 1).min(n);
        let (state, touches) = track_mitigation(candles, scan_start, bias, bottom, top);
        if state == ZoneState::Mitigated {
            continue;
        }
        let has_fvg = pois.iter().any(|p| {
            p.kind == PoiKind::Fvg
                && p.side == ev.dir
                && p.born_idx >= ob_i
                && p.born_idx <= ev.idx + 2
        });

        // Deduplicate if same bar already added.
        if !pois.iter().any(|p| p.kind == PoiKind::Ob && p.born_idx == ob_i && p.side == ev.dir) {
            pois.push(Poi {
                kind: PoiKind::Ob,
                side: ev.dir,
                top,
                bottom,
                born_idx: ob_i,
                t: ob_bar.t,
                state,
                caused_bos: true,
                has_fvg,
                in_dealing_zone: in_favorable_zone(bias, (top + bottom) / 2.0, dealing_range),
                touches,
            });
        }
    }

    pois.sort_by(|a, b| a.born_idx.cmp(&b.born_idx));
    pois
}

/// Scan bars from `from_idx..n` to determine whether a zone is `Fresh`, `Tested`, or `Mitigated`.
/// Note: we stop before the final bar (`n - 1`) for mitigation? No — if the final closed bar
/// already closed completely through the far edge, the zone IS mitigated!
fn track_mitigation(candles: &[Candle], from_idx: usize, bias: Bias, bottom: f64, top: f64) -> (ZoneState, usize) {
    let mut touches = 0usize;
    for c in candles.iter().skip(from_idx) {
        match bias {
            Bias::Long => {
                if c.c < bottom {
                    return (ZoneState::Mitigated, touches);
                }
                if c.l <= top {
                    touches += 1;
                }
            }
            Bias::Short => {
                if c.c > top {
                    return (ZoneState::Mitigated, touches);
                }
                if c.h >= bottom {
                    touches += 1;
                }
            }
        }
    }
    if touches > 0 {
        (ZoneState::Tested, touches)
    } else {
        (ZoneState::Fresh, 0)
    }
}

fn in_favorable_zone(bias: Bias, price: f64, dealing_range: Option<DealingRange>) -> bool {
    let Some(dr) = dealing_range else {
        return true;
    };
    match bias {
        Bias::Long => price <= dr.eq,
        Bias::Short => price >= dr.eq,
    }
}

/// Pick the best active POI for `bias`: prioritizes zones actively tested by the latest
/// 2 bars, fresh/first-test zones, OB+FVG confluence, and zones in discount/premium.
pub fn best_poi_for(pois: &[Poi], candles: &[Candle], bias: Bias, atr_now: f64) -> Option<(Poi, bool)> {
    let n = candles.len();
    if n == 0 || atr_now <= 1e-12 {
        return None;
    }
    let last = &candles[n - 1];
    let prev = candles.get(n.saturating_sub(2)).unwrap_or(last);
    let tol = 0.25 * atr_now;

    let mut best: Option<(i32, f64, Poi, bool)> = None;
    for &p in pois.iter().filter(|p| p.bias() == bias && p.state != ZoneState::Mitigated) {
        let active_test = p.is_tested_by(last, tol) || p.is_tested_by(prev, tol);
        let dist = (last.c - p.mid()).abs() / atr_now;

        let mut rank = 0i32;
        if active_test {
            rank += 40;
        }
        if p.caused_bos {
            rank += 20;
        }
        if p.has_fvg {
            rank += 10;
        }
        if p.in_dealing_zone {
            rank += 15;
        }
        if p.state == ZoneState::Fresh || p.touches <= 2 {
            rank += 10;
        }
        if p.kind == PoiKind::Ob {
            rank += 5;
        }

        let replace = match best {
            None => true,
            Some((br, bd, _, _)) => rank > br || (rank == br && dist < bd),
        };
        if replace {
            best = Some((rank, dist, p, active_test));
        }
    }

    best.map(|(_, _, p, tested)| (p, tested))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analytics::atr_series;
    use crate::engine::structure::analyze_structure;

    fn bar(i: usize, o: f64, h: f64, l: f64, c: f64) -> Candle {
        Candle { t: 1_790_000_000 + i as i64 * 3600, o, h, l, c, v: 1_000.0 }
    }

    #[test]
    fn order_block_requires_structural_break_and_tracks_mitigation() {
        let mut candles = vec![
            bar(0, 100.0, 102.0, 99.0, 101.0),
            bar(1, 101.0, 104.0, 100.5, 103.5),
            bar(2, 103.5, 106.0, 103.0, 105.0), // swing high @ 2
            bar(3, 105.0, 105.2, 102.0, 102.5),
            bar(4, 102.5, 103.0, 100.0, 100.5), // swing low @ 4
            bar(5, 100.5, 102.0, 100.2, 101.8),
            bar(6, 101.8, 102.5, 100.5, 100.8), // last down candle = OB [100.5..102.5]
            bar(7, 100.8, 108.5, 100.7, 108.0), // big displacement BOS above 106.0
            bar(8, 108.0, 111.0, 107.5, 110.0), // leaves FVG [102.5..107.5]
            bar(9, 110.0, 110.5, 106.0, 107.0), // tests FVG
            bar(10, 107.0, 107.2, 102.0, 104.0), // tests OB [100.5..102.5] and holds
        ];
        let atr = atr_series(&candles, 14);
        let st = analyze_structure(&candles, &atr);
        let pois = analyze_pois(&candles, &atr, &st.events, st.dealing_range);
        assert!(pois.iter().any(|p| p.kind == PoiKind::Ob && p.side == "long" && p.state == ZoneState::Tested));
        assert!(pois.iter().any(|p| p.kind == PoiKind::Fvg && p.side == "long"));

        // Now add a bar that closes completely below the OB bottom (100.5) -> OB mitigated and dropped
        candles.push(bar(11, 104.0, 104.2, 98.0, 99.0));
        let atr2 = atr_series(&candles, 14);
        let st2 = analyze_structure(&candles, &atr2);
        let pois2 = analyze_pois(&candles, &atr2, &st2.events, st2.dealing_range);
        assert!(!pois2.iter().any(|p| p.kind == PoiKind::Ob && p.born_idx == 6));
    }
}
