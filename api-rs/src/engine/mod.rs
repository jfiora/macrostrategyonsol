//! Engine v2: Unified SMC + Wyckoff AMD (Accumulation -> Manipulation -> Distribution)
//! structural analysis engine.
//!
//! Unlike v1 (`analytics::score_tape`), which sums independent candle-pattern points,
//! Engine v2 enforces strict market-structure causality, maps real liquidity pools,
//! tracks POI mitigation, classifies Wyckoff trading ranges honestly (never faking
//! volume confirmation), and requires a complete sequence + R:R gate before publishing
//! a directional TradePlan.

pub mod liquidity;
pub mod poi;
pub mod setup;
pub mod structure;
pub mod wyckoff;

use serde::Serialize;

use crate::{
    analytics::{atr_series, Band, Mark, Paint, PaintBox, Shadow},
    engine::{
        liquidity::{LiquidityMap, analyze_liquidity},
        poi::{Poi, PoiKind, analyze_pois},
        setup::{SetupEvaluation, evaluate_setup},
        structure::{StructureRead, StructEventKind, Trend, analyze_structure},
        wyckoff::{WyckoffRead, analyze_wyckoff},
    },
    tape::Candle,
};

#[derive(Debug, Clone, Copy, Default)]
pub struct EngineContext {
    pub reserve_usd: Option<f64>,
    pub gap_pct: Option<f64>,
    pub off_hours: bool,
    pub parity_span: Option<f64>,
    pub volume_unreliable: bool,
    pub htf_bias: Option<HtfBias>,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HtfBias {
    pub tf: &'static str,
    pub trend: Trend,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EngineV2Reading {
    pub version: &'static str,
    pub state: setup::SetupState,
    pub grade: setup::SetupGrade,
    pub side: Option<&'static str>,
    pub lean: &'static str,
    pub quality_score: u32,
    pub narrative: String,
    pub guardrail: Option<&'static str>,
    pub atr: Option<f64>,
    pub candle_time: Option<i64>,
    pub htf_bias: Option<HtfBias>,
    pub plan: Option<setup::TradePlan>,
    pub gates: Vec<setup::GateCheck>,
    pub structure: StructureRead,
    pub liquidity: LiquidityMap,
    pub pois: Vec<Poi>,
    pub wyckoff: Option<WyckoffRead>,
}

/// Compute Higher-Timeframe trend bias causally from an HTF candle slice (e.g., 4h or 1d).
pub fn analyze_htf_bias(candles: &[Candle], tf: &'static str) -> Option<HtfBias> {
    if candles.len() < 12 {
        return None;
    }
    let atr = atr_series(candles, 14);
    let st = analyze_structure(candles, &atr);
    Some(HtfBias { tf, trend: st.trend })
}

/// Run the full v2 SMC + Wyckoff structural analysis on closed `candles`.
pub fn analyze_v2(candles: &[Candle], ctx: EngineContext) -> EngineV2Reading {
    let n = candles.len();
    let atr = atr_series(candles, 14);
    let atr_now = atr.last().copied().unwrap_or(0.0);
    let candle_time = candles.last().map(|c| c.t);

    let structure = analyze_structure(candles, &atr);
    let liquidity = analyze_liquidity(candles, &structure.swings, &atr);
    let pois = analyze_pois(candles, &atr, &structure.events, structure.dealing_range);
    let wyckoff = analyze_wyckoff(candles, &atr, !ctx.volume_unreliable);

    let eval: SetupEvaluation = evaluate_setup(
        candles,
        atr_now,
        &structure,
        &liquidity,
        &pois,
        wyckoff.as_ref(),
        ctx.htf_bias,
        ctx,
    );

    EngineV2Reading {
        version: "v2",
        state: eval.state,
        grade: eval.grade,
        side: eval.side,
        lean: eval.lean,
        quality_score: eval.quality_score,
        narrative: eval.narrative,
        guardrail: eval.guardrail,
        atr: (n > 0 && atr_now.is_finite()).then_some(atr_now),
        candle_time,
        htf_bias: ctx.htf_bias,
        plan: eval.plan,
        gates: eval.gates,
        structure,
        liquidity,
        pois,
        wyckoff,
    }
}

/// Build chart-compatible `Paint` overlays from a v2 reading so existing charts
/// (mobile `SmcChartSvg` / web) render true structural marks & active POIs.
pub fn paint_from_v2(read: &EngineV2Reading, candles: &[Candle], shadow: Shadow) -> Paint {
    let mut marks = Vec::new();
    if let Some(sw) = read.liquidity.last_sweep {
        marks.push(Mark { t: sw.t, kind: "spring", side: sw.dir, price: sw.extreme_price, score: None });
    }
    if let Some(ev) = read.structure.last_event {
        let kind = if ev.kind == StructEventKind::Choch { "mss" } else { "sos" };
        marks.push(Mark { t: ev.t, kind, side: ev.dir, price: ev.broken_price, score: None });
    }
    if let Some(side) = read.side
        && let Some(last) = candles.last()
    {
        let price = if side == "long" { last.l } else { last.h };
        marks.push(Mark { t: last.t, kind: "signal", side, price, score: Some(read.quality_score) });
    }

    let mut boxes = Vec::new();
    for p in read.pois.iter().rev().take(3) {
        boxes.push(PaintBox {
            t: p.t,
            kind: if p.kind == PoiKind::Ob { "ob" } else { "fvg" },
            side: p.side,
            top: p.top,
            bottom: p.bottom,
        });
    }

    let band = read.structure.dealing_range.map(|dr| Band { high: dr.high, low: dr.low, eq: dr.eq });
    Paint { marks, boxes, band, shadow }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::setup::{SetupGrade, SetupState};

    fn bar(i: usize, o: f64, h: f64, l: f64, c: f64, v: f64) -> Candle {
        Candle { t: 1_790_000_000 + i as i64 * 3600, o, h, l, c, v }
    }

    /// Canonical bullish AMD sequence:
    /// 1) Prior swing lows forming EQL around 100.0 and prior high at 112.0 (BSL target)
    /// 2) Sweep of EQL to 98.2 and reclaim above 100.0
    /// 3) Strong bullish displacement breaking local swing high (105.0) -> CHoCH + Bullish OB + FVG
    /// 4) Pullback into Discount / OB+FVG followed by bullish rejection trigger candle
    fn canonical_bullish_amd() -> Vec<Candle> {
        vec![
            bar(0, 108.0, 110.0, 107.0, 109.0, 1000.0),
            bar(1, 109.0, 112.5, 108.5, 112.0, 1100.0), // high BSL ~112.5
            bar(2, 112.0, 112.2, 108.0, 108.5, 1000.0),
            bar(3, 108.5, 109.0, 104.0, 104.5, 1000.0),
            bar(4, 104.5, 105.0, 100.0, 101.0, 1100.0), // swing low #1 @ 100.0
            bar(5, 101.0, 103.5, 100.8, 103.0, 950.0),
            bar(6, 103.0, 106.5, 102.5, 106.0, 1050.0), // swing high @ 106.5
            bar(7, 106.0, 106.2, 103.5, 104.0, 900.0),
            bar(8, 104.0, 104.2, 101.5, 102.0, 900.0),
            bar(9, 102.0, 102.2, 100.05, 101.2, 1000.0), // swing low #2 @ 100.05 (EQL!)
            bar(10, 101.2, 103.8, 101.0, 103.2, 950.0),
            bar(11, 103.2, 105.0, 102.8, 104.5, 950.0), // swing high @ 105.0
            bar(12, 104.5, 104.7, 102.5, 103.0, 900.0),
            bar(13, 103.0, 103.2, 101.2, 101.8, 900.0),
            bar(14, 101.8, 102.0, 100.6, 101.0, 900.0),
            bar(15, 101.0, 101.5, 100.4, 100.8, 900.0),
            bar(16, 100.8, 101.2, 100.2, 100.5, 900.0),
            bar(17, 100.5, 101.0, 100.1, 100.4, 900.0),
            // Manipulation: Sweep EQL (100.0) down to 98.2 and reclaim to 101.0
            bar(18, 100.4, 101.2, 98.2, 101.0, 2200.0),
            // Last opposing bar = OB [100.2..101.1]
            bar(19, 101.0, 101.1, 100.2, 100.4, 1100.0),
            // Displacement leg breaking 105.0 (CHoCH / BOS) and leaving an FVG
            bar(20, 100.4, 106.2, 100.3, 105.9, 2800.0),
            bar(21, 105.9, 108.5, 104.8, 108.0, 2400.0),
            // Pullback into Discount & OB/FVG
            bar(22, 108.0, 108.2, 105.0, 105.5, 1000.0),
            bar(23, 105.5, 105.8, 102.2, 102.8, 950.0),
            // Retest of OB [100.2..101.1] + bullish rejection close
            bar(24, 102.8, 103.5, 100.8, 103.2, 1800.0),
        ]
    }

    #[test]
    fn canonical_amd_sequence_triggers_with_valid_plan_and_narrative() {
        let candles = canonical_bullish_amd();
        let ctx = EngineContext {
            reserve_usd: Some(500_000.0),
            htf_bias: Some(HtfBias { tf: "4h", trend: Trend::Bull }),
            ..Default::default()
        };
        let read = analyze_v2(&candles, ctx);
        assert_eq!(read.state, SetupState::Triggered, "narrative={} gates={:?}", read.narrative, read.gates);
        assert_eq!(read.side, Some("long"));
        assert!(matches!(read.grade, SetupGrade::A | SetupGrade::B));
        let plan = read.plan.expect("trade plan exists");
        assert!(plan.stop < plan.entry && plan.tp1 > plan.entry);
        assert!(plan.rr >= 1.5, "rr={}", plan.rr);
        assert!(read.narrative.contains("Swept") && read.narrative.contains("Target"));
    }

    #[test]
    fn strict_no_lookahead_property_across_prefixes() {
        let mut candles = canonical_bullish_amd();
        // Append extreme future move that MUST NOT retroactively change analysis at bar 24.
        let baseline = analyze_v2(&candles, EngineContext::default());
        candles.push(bar(25, 103.2, 150.0, 103.0, 149.0, 9999.0));
        candles.push(bar(26, 149.0, 151.0, 70.0, 72.0, 9999.0));

        let prefix_recomputed = analyze_v2(&candles[..25], EngineContext::default());
        assert_eq!(baseline, prefix_recomputed);
    }

    #[test]
    fn counter_trend_htf_caps_grade_at_b_and_flags_plan() {
        let candles = canonical_bullish_amd();
        let ctx = EngineContext {
            reserve_usd: Some(500_000.0),
            htf_bias: Some(HtfBias { tf: "4h", trend: Trend::Bear }),
            ..Default::default()
        };
        let read = analyze_v2(&candles, ctx);
        assert_eq!(read.state, SetupState::Triggered);
        assert_eq!(read.grade, SetupGrade::B);
        assert!(read.plan.unwrap().counter_trend);
    }
}
