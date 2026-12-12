//! SMC + Wyckoff unified AMD (Accumulation -> Manipulation -> Distribution)
//! Setup State Machine, Hard Gates, Trade Plan (Entry Zone / SL / TP1 / TP2 / R:R),
//! and deterministic human-readable Narrative.

use serde::Serialize;

use crate::{
    analytics::{Bias, MIN_POOL_RESERVE_USD, fmt_price},
    engine::{
        EngineContext, HtfBias,
        liquidity::{LiquidityMap, SweepEvent, opposing_targets},
        poi::{Poi, PoiKind, best_poi_for},
        structure::{StructureRead, StructEvent, StructEventKind, Trend},
        wyckoff::{WyckoffEventKind, WyckoffPhase, WyckoffRead},
    },
    tape::Candle,
};

pub const MIN_V2_CANDLES: usize = 25;
pub const GRADE_A_MIN_RR: f64 = 2.0;
pub const GRADE_B_MIN_RR: f64 = 1.5;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SetupState {
    Idle,
    LiquidityTaken,
    DisplacementConfirmed,
    AwaitingRetest,
    InZone,
    Triggered,
    Blocked,
}

impl SetupState {
    pub fn label(self) -> &'static str {
        match self {
            Self::Idle => "Idle",
            Self::LiquidityTaken => "Liquidity Taken",
            Self::DisplacementConfirmed => "Displacement / CHoCH",
            Self::AwaitingRetest => "Awaiting Retest",
            Self::InZone => "In Zone (POI)",
            Self::Triggered => "Triggered",
            Self::Blocked => "Blocked (Guardrail)",
        }
    }
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum SetupGrade {
    A,
    B,
    Wait,
}

impl SetupGrade {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::A => "A",
            Self::B => "B",
            Self::Wait => "WAIT",
        }
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GateCheck {
    pub id: &'static str,
    pub label: &'static str,
    pub passed: bool,
    pub detail: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TradePlan {
    pub side: &'static str,
    pub entry_zone_low: f64,
    pub entry_zone_high: f64,
    pub entry: f64,
    pub stop: f64,
    pub tp1: f64,
    pub tp1_label: String,
    pub tp2: Option<f64>,
    pub tp2_label: Option<String>,
    pub rr: f64,
    pub rr_tp2: Option<f64>,
    pub counter_trend: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SetupEvaluation {
    pub state: SetupState,
    pub grade: SetupGrade,
    pub side: Option<&'static str>,
    pub lean: &'static str,
    /// Ranking score (0–100) across valid setups; NOT a calibrated win probability.
    pub quality_score: u32,
    pub plan: Option<TradePlan>,
    pub gates: Vec<GateCheck>,
    pub narrative: String,
    pub guardrail: Option<&'static str>,
    pub active_poi: Option<Poi>,
}

/// Evaluate both long and short AMD sequences, pick the dominant candidate, apply
/// hard gates, and return the setup state, trade plan, and verifiable narrative.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_setup(
    candles: &[Candle],
    atr_now: f64,
    structure: &StructureRead,
    liquidity: &LiquidityMap,
    pois: &[Poi],
    wyckoff: Option<&WyckoffRead>,
    htf_bias: Option<HtfBias>,
    ctx: EngineContext,
) -> SetupEvaluation {
    let n = candles.len();
    if n < MIN_V2_CANDLES || !atr_now.is_finite() || atr_now <= 1e-12 {
        return blocked(
            SetupState::Blocked,
            Some("insufficient_candles"),
            format!("Need at least {MIN_V2_CANDLES} closed candles for structural v2 analysis (have {n})."),
            Vec::new(),
        );
    }

    // Hard safety guardrails (liquidity & off-hours issuer divergence).
    let thin_pool = ctx.reserve_usd.is_some_and(|r| !r.is_finite() || r < MIN_POOL_RESERVE_USD);
    if thin_pool {
        return blocked(
            SetupState::Blocked,
            Some("thin_liquidity"),
            "Blocked: thin pool liquidity (<$10k USD).".to_string(),
            vec![GateCheck {
                id: "liquidity_guardrail",
                label: "Pool liquidity",
                passed: false,
                detail: "< $10k USD reserve".into(),
            }],
        );
    }

    let wide_parity = ctx.off_hours && ctx.parity_span.is_some_and(|p| p.is_finite() && p >= 2.5);
    if wide_parity {
        let span = ctx.parity_span.unwrap_or(0.0);
        return blocked(
            SetupState::Blocked,
            Some("issuer_divergence"),
            format!("Blocked: off-hours issuer divergence ({span:.2}%)."),
            vec![GateCheck {
                id: "parity_guardrail",
                label: "Issuer parity",
                passed: false,
                detail: format!("{span:.2}% spread across issuers"),
            }],
        );
    }

    let long_cand = evaluate_direction(Bias::Long, candles, atr_now, structure, liquidity, pois, wyckoff, htf_bias);
    let short_cand = evaluate_direction(Bias::Short, candles, atr_now, structure, liquidity, pois, wyckoff, htf_bias);
    let (long_q, short_q) = (long_cand.quality_score, short_cand.quality_score);

    let winner = if long_cand.rank_tuple() >= short_cand.rank_tuple() {
        long_cand
    } else {
        short_cand
    };

    let lean = if let Some(s) = winner.side {
        s
    } else if long_q > short_q.saturating_add(5) {
        "long"
    } else if short_q > long_q.saturating_add(5) {
        "short"
    } else {
        match structure.trend {
            Trend::Bull => "long",
            Trend::Bear => "short",
            Trend::Range => "neutral",
        }
    };

    SetupEvaluation {
        state: winner.state,
        grade: winner.grade,
        side: winner.side,
        lean,
        quality_score: winner.quality_score,
        plan: winner.plan,
        gates: winner.gates,
        narrative: winner.narrative,
        guardrail: winner.guardrail,
        active_poi: winner.active_poi,
    }
}

struct DirCandidate {
    state: SetupState,
    grade: SetupGrade,
    side: Option<&'static str>,
    quality_score: u32,
    plan: Option<TradePlan>,
    gates: Vec<GateCheck>,
    narrative: String,
    guardrail: Option<&'static str>,
    active_poi: Option<Poi>,
}

impl DirCandidate {
    fn rank_tuple(&self) -> (u8, u32) {
        let tier = match self.grade {
            SetupGrade::A => 4,
            SetupGrade::B => 3,
            SetupGrade::Wait => match self.state {
                SetupState::InZone => 2,
                SetupState::AwaitingRetest | SetupState::DisplacementConfirmed | SetupState::LiquidityTaken => 1,
                _ => 0,
            },
        };
        (tier, self.quality_score)
    }
}

#[allow(clippy::too_many_arguments)]
fn evaluate_direction(
    bias: Bias,
    candles: &[Candle],
    atr_now: f64,
    structure: &StructureRead,
    liquidity: &LiquidityMap,
    pois: &[Poi],
    wyckoff: Option<&WyckoffRead>,
    htf_bias: Option<HtfBias>,
) -> DirCandidate {
    let n = candles.len();
    let last = &candles[n - 1];
    let dir_str = bias.as_str();
    let recent_cut = n.saturating_sub(22);

    // Step 1 (Manipulation / Wyckoff Phase C): recent sweep or Wyckoff Spring/UTAD/LPS in our direction.
    let sweep: Option<SweepEvent> = liquidity
        .recent_sweeps
        .iter()
        .rev()
        .find(|s| s.bias() == bias && s.idx >= recent_cut)
        .copied();

    let wyckoff_event = wyckoff.and_then(|w| {
        if w.schematic.bias() != bias {
            return None;
        }
        w.events
            .iter()
            .rev()
            .find(|e| {
                e.idx >= recent_cut
                    && matches!(
                        (bias, e.kind),
                        (Bias::Long, WyckoffEventKind::Spring | WyckoffEventKind::Sos | WyckoffEventKind::Lps)
                            | (Bias::Short, WyckoffEventKind::Utad | WyckoffEventKind::Sow | WyckoffEventKind::Lpsy)
                    )
            })
            .copied()
    });

    let manip_idx = match (sweep, wyckoff_event) {
        (Some(s), Some(w)) => Some(s.idx.max(w.idx)),
        (Some(s), None) => Some(s.idx),
        (None, Some(w)) => Some(w.idx),
        (None, None) => None,
    };
    let has_manipulation = manip_idx.is_some();

    // Step 2 (Structure shift / Displacement): BOS or CHoCH in our direction within the recent sequence.
    let struct_event: Option<StructEvent> = structure
        .events
        .iter()
        .rev()
        .find(|e| {
            e.bias() == bias
                && e.idx >= recent_cut
                // Must occur at or after manipulation if manipulation happened first,
                // OR be a fresh continuation BOS followed by a pullback sweep.
                && (manip_idx.is_none_or(|mi| e.idx + 12 >= mi))
        })
        .copied();

    let has_structure = struct_event.is_some()
        || wyckoff_event.is_some_and(|e| matches!(e.kind, WyckoffEventKind::Sos | WyckoffEventKind::Sow | WyckoffEventKind::Lps | WyckoffEventKind::Lpsy));

    // Step 3 (POI / Dealing Zone): active POI (OB or FVG) and whether price is currently testing it.
    let best_poi = best_poi_for(pois, candles, bias, atr_now);
    let active_poi = best_poi.map(|(p, _)| p);
    let testing_poi = best_poi.is_some_and(|(_, tested)| tested);

    let in_favorable_zone = structure.dealing_range.is_some_and(|dr| match bias {
        Bias::Long => dr.pos <= 0.52,
        Bias::Short => dr.pos >= 0.48,
    });
    let wyckoff_retest = wyckoff_event.is_some_and(|e| {
        matches!(e.kind, WyckoffEventKind::Spring | WyckoffEventKind::Utad | WyckoffEventKind::Lps | WyckoffEventKind::Lpsy)
            && n - 1 - e.idx <= 3
    });

    let in_zone = testing_poi || (wyckoff_retest && in_favorable_zone);

    // Trigger confirmation: latest closed bar shows rejection or directional close in our favor.
    let rng = (last.h - last.l).max(1e-12);
    let trigger_candle = match bias {
        Bias::Long => {
            let lower_wick = (last.o.min(last.c) - last.l).max(0.0) / rng;
            let close_pos = (last.c - last.l) / rng;
            (last.c > last.o && close_pos >= 0.55) || (lower_wick >= 0.35 && close_pos >= 0.50)
        }
        Bias::Short => {
            let upper_wick = (last.h - last.o.max(last.c)).max(0.0) / rng;
            let close_pos = (last.h - last.c) / rng;
            (last.c < last.o && close_pos >= 0.55) || (upper_wick >= 0.35 && close_pos >= 0.50)
        }
    };

    // HTF bias alignment
    let (htf_aligned, counter_trend, htf_detail) = match htf_bias {
        Some(hb) if hb.trend.matches_bias(bias) => (true, false, format!("HTF {} aligned ({})", hb.tf, hb.trend.as_str())),
        Some(hb) if hb.trend.opposes_bias(bias) => (false, true, format!("Counter-trend vs HTF {} ({})", hb.tf, hb.trend.as_str())),
        Some(hb) => (true, false, format!("HTF {} ranging", hb.tf)),
        None => (true, false, "HTF not provided (single-TF read)".into()),
    };

    // Build Trade Plan geometry (Entry Zone, Stop, TP1, TP2, R:R)
    let plan = build_trade_plan(
        bias,
        candles,
        atr_now,
        structure,
        liquidity,
        active_poi,
        sweep,
        wyckoff,
        counter_trend,
    );

    let rr = plan.as_ref().map(|p| p.rr).unwrap_or(0.0);
    let rr_ok = rr >= GRADE_B_MIN_RR;

    // Determine state in the finite state machine.
    let state = if has_manipulation && has_structure && in_zone && trigger_candle && rr_ok {
        SetupState::Triggered
    } else if has_manipulation && has_structure && in_zone {
        SetupState::InZone
    } else if has_manipulation && has_structure && active_poi.is_some() {
        SetupState::AwaitingRetest
    } else if has_structure && struct_event.is_some_and(|e| e.displacement) {
        SetupState::DisplacementConfirmed
    } else if has_manipulation {
        SetupState::LiquidityTaken
    } else {
        SetupState::Idle
    };

    // Quality ranking score (0–100) used to rank valid candidates against each other.
    let mut q = 0u32;
    if has_manipulation { q += 22; }
    if has_structure { q += 20; }
    if struct_event.is_some_and(|e| e.displacement) { q += 8; }
    if active_poi.is_some() { q += 10; }
    if testing_poi { q += 12; }
    if in_favorable_zone { q += 10; }
    if wyckoff.is_some_and(|w| w.schematic.bias() == bias && matches!(w.phase, WyckoffPhase::C | WyckoffPhase::D)) {
        q += if wyckoff.is_some_and(|w| w.volume_confirmed) { 10 } else { 5 };
    }
    if htf_aligned && !counter_trend { q += 8; }
    let quality_score = q.min(100);

    // Grade assignment strictly gated by sequence + R:R + HTF alignment.
    let (grade, side, guardrail) = if state == SetupState::Triggered {
        let g = if rr >= GRADE_A_MIN_RR
            && !counter_trend
            && in_favorable_zone
            && struct_event.is_some_and(|e| e.displacement)
        {
            SetupGrade::A
        } else {
            SetupGrade::B
        };
        (g, Some(dir_str), None)
    } else {
        let gr = if has_manipulation && has_structure && in_zone && trigger_candle && !rr_ok {
            Some("low_rr")
        } else {
            Some("incomplete_sequence")
        };
        (SetupGrade::Wait, None, gr)
    };

    // Build explicit hard-gate checklist for transparency.
    let gates = vec![
        GateCheck {
            id: "liquidity_manipulation",
            label: "Liquidity sweep / Wyckoff C",
            passed: has_manipulation,
            detail: match (sweep, wyckoff_event) {
                (Some(s), _) => format!("Swept {} ({})", s.level_kind.label(), fmt_price(s.level_price)),
                (None, Some(w)) => format!("Wyckoff {} @ {}", w.kind.label(), fmt_price(w.price)),
                (None, None) => "No recent sweep or Spring/UTAD".into(),
            },
        },
        GateCheck {
            id: "market_structure",
            label: "Structure break (BOS/CHoCH)",
            passed: has_structure,
            detail: match struct_event {
                Some(e) => format!(
                    "{} {} @ {}{}",
                    if e.kind == StructEventKind::Choch { "CHoCH" } else { "BOS" },
                    e.dir,
                    fmt_price(e.broken_price),
                    if e.displacement { " (displacement)" } else { "" }
                ),
                None => format!("Trend: {}", structure.trend.as_str()),
            },
        },
        GateCheck {
            id: "poi_retest",
            label: "Active POI / Zone retest",
            passed: in_zone,
            detail: match active_poi {
                Some(p) => format!(
                    "{} {}–{} ({})",
                    if p.kind == PoiKind::Ob { "OB" } else { "FVG" },
                    fmt_price(p.bottom),
                    fmt_price(p.top),
                    if testing_poi { "testing now" } else { "awaiting retest" }
                ),
                None => "No unmitigated POI in direction".into(),
            },
        },
        GateCheck {
            id: "dealing_zone",
            label: "Discount / Premium",
            passed: in_favorable_zone,
            detail: structure
                .dealing_range
                .map(|dr| format!("{} ({:.0}% of leg)", dr.zone_label, dr.pos * 100.0))
                .unwrap_or_else(|| "No active dealing range".into()),
        },
        GateCheck {
            id: "risk_reward",
            label: "Risk / Reward (≥1.5R)",
            passed: rr_ok,
            detail: match &plan {
                Some(p) => format!("{:.2}R to {} ({})", p.rr, p.tp1_label, fmt_price(p.tp1)),
                None => "No valid structural target".into(),
            },
        },
        GateCheck {
            id: "htf_alignment",
            label: "HTF Bias Alignment",
            passed: htf_aligned,
            detail: htf_detail,
        },
    ];

    // Verifiable step-by-step narrative.
    let narrative = build_narrative(
        bias,
        state,
        grade,
        sweep,
        struct_event,
        active_poi,
        testing_poi,
        wyckoff,
        plan.as_ref(),
        liquidity.killzone.label(),
    );

    DirCandidate {
        state,
        grade,
        side,
        quality_score,
        plan: if state == SetupState::Triggered || state == SetupState::InZone || state == SetupState::AwaitingRetest {
            plan
        } else {
            None
        },
        gates,
        narrative,
        guardrail,
        active_poi,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_trade_plan(
    bias: Bias,
    candles: &[Candle],
    atr_now: f64,
    structure: &StructureRead,
    liquidity: &LiquidityMap,
    active_poi: Option<Poi>,
    sweep: Option<SweepEvent>,
    wyckoff: Option<&WyckoffRead>,
    counter_trend: bool,
) -> Option<TradePlan> {
    let n = candles.len();
    let last_c = candles[n - 1].c;
    if !last_c.is_finite() || last_c <= 0.0 {
        return None;
    }

    let (entry_zone_low, entry_zone_high) = match active_poi {
        Some(p) => (p.bottom, p.top),
        None => (last_c - 0.25 * atr_now, last_c + 0.25 * atr_now),
    };
    let entry = last_c;
    let pad = (0.25 * atr_now).max(entry * 1e-4);

    // Stop loss anchored structurally beyond the sweep extreme OR POI far edge (whichever is cleaner).
    let stop = match bias {
        Bias::Long => {
            let anchor = match (sweep, active_poi) {
                (Some(s), Some(p)) => s.extreme_price.min(p.bottom),
                (Some(s), None) => s.extreme_price,
                (None, Some(p)) => p.bottom,
                (None, None) => candles[n.saturating_sub(5)..n].iter().map(|c| c.l).fold(f64::INFINITY, f64::min),
            };
            let candidate = anchor - pad;
            if candidate > 0.0 && candidate < entry { candidate } else { entry * 0.97 }
        }
        Bias::Short => {
            let anchor = match (sweep, active_poi) {
                (Some(s), Some(p)) => s.extreme_price.max(p.top),
                (Some(s), None) => s.extreme_price,
                (None, Some(p)) => p.top,
                (None, None) => candles[n.saturating_sub(5)..n].iter().map(|c| c.h).fold(f64::NEG_INFINITY, f64::max),
            };
            let candidate = anchor + pad;
            if candidate > entry { candidate } else { entry * 1.03 }
        }
    };

    let risk = (entry - stop).abs();
    if risk <= 1e-12 {
        return None;
    }

    // Targets: prefer unswept opposing liquidity pools, then dealing-range edge, then Wyckoff Cause target.
    let mut targets: Vec<(f64, String)> = opposing_targets(liquidity, bias, entry, 0.5 * risk)
        .into_iter()
        .map(|l| (l.price, l.kind.label().to_string()))
        .collect();

    if let Some(dr) = structure.dealing_range {
        match bias {
            Bias::Long if dr.high > entry + 0.5 * risk => targets.push((dr.high, "Range High".into())),
            Bias::Short if dr.low < entry - 0.5 * risk => targets.push((dr.low, "Range Low".into())),
            _ => {}
        }
    }
    if let Some(w) = wyckoff
        && w.schematic.bias() == bias
    {
        let ct = w.cause_target;
        match bias {
            Bias::Long if ct > entry + risk => targets.push((ct, "Wyckoff Cause Target".into())),
            Bias::Short if ct < entry - risk => targets.push((ct, "Wyckoff Cause Target".into())),
            _ => {}
        }
    }

    // Sort targets by distance from entry and deduplicate near-identical prices.
    targets.sort_by(|a, b| match bias {
        Bias::Long => a.0.total_cmp(&b.0),
        Bias::Short => b.0.total_cmp(&a.0),
    });
    let mut unique: Vec<(f64, String)> = Vec::new();
    for t in targets {
        if !unique.iter().any(|u| (u.0 - t.0).abs() <= 0.25 * atr_now) {
            unique.push(t);
        }
    }

    // Pick TP1 as the first target offering >= 1.5R (or the best available if none reaches 1.5R),
    // and TP2 as the next further liquidity pool.
    let tp1_idx = unique
        .iter()
        .position(|(p, _)| {
            let reward = match bias {
                Bias::Long => *p - entry,
                Bias::Short => entry - *p,
            };
            reward / risk >= GRADE_B_MIN_RR
        })
        .or_else(|| if unique.is_empty() { None } else { Some(unique.len() - 1) })?;

    let (tp1, tp1_label) = unique[tp1_idx].clone();
    let reward1 = match bias {
        Bias::Long => tp1 - entry,
        Bias::Short => entry - tp1,
    };
    let rr = (reward1 / risk).max(0.0);

    let (tp2, tp2_label, rr_tp2) = match unique.get(tp1_idx + 1) {
        Some((p2, l2)) => {
            let r2 = match bias {
                Bias::Long => (*p2 - entry) / risk,
                Bias::Short => (entry - *p2) / risk,
            };
            (Some(*p2), Some(l2.clone()), Some(r2))
        }
        None => (None, None, None),
    };

    Some(TradePlan {
        side: bias.as_str(),
        entry_zone_low,
        entry_zone_high,
        entry,
        stop,
        tp1,
        tp1_label,
        tp2,
        tp2_label,
        rr,
        rr_tp2,
        counter_trend,
    })
}

#[allow(clippy::too_many_arguments)]
fn build_narrative(
    bias: Bias,
    state: SetupState,
    grade: SetupGrade,
    sweep: Option<SweepEvent>,
    struct_ev: Option<StructEvent>,
    poi: Option<Poi>,
    testing_poi: bool,
    wyckoff: Option<&WyckoffRead>,
    plan: Option<&TradePlan>,
    killzone: &str,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(s) = sweep {
        parts.push(format!("Swept {} ({})", s.level_kind.label(), fmt_price(s.level_price)));
    } else if let Some(w) = wyckoff
        && w.schematic.bias() == bias
    {
        parts.push(format!("Wyckoff {} Phase {}", w.schematic.label(), w.phase.as_str()));
    }
    if let Some(e) = struct_ev {
        let tag = if e.kind == StructEventKind::Choch { "CHoCH" } else { "BOS" };
        parts.push(format!("{tag} {} ({})", e.dir, fmt_price(e.broken_price)));
    }
    if let Some(p) = poi {
        let kind = if p.kind == PoiKind::Ob { "OB" } else { "FVG" };
        let verb = if testing_poi { "Testing" } else { "Awaiting" };
        parts.push(format!("{verb} {kind} {}–{}", fmt_price(p.bottom), fmt_price(p.top)));
    }
    if let Some(pl) = plan {
        parts.push(format!("Target {} ({}, {:.1}R)", pl.tp1_label, fmt_price(pl.tp1), pl.rr));
    }

    if parts.is_empty() {
        return format!("{} ({killzone}): no complete SMC/Wyckoff sequence yet.", state.label());
    }
    let dir_word = if bias == Bias::Long { "Long" } else { "Short" };
    match grade {
        SetupGrade::A | SetupGrade::B => {
            format!("{dir_word} Grade {} · {} ({killzone})", grade.as_str(), parts.join(" → "))
        }
        SetupGrade::Wait => {
            format!("{} ({dir_word} bias, {killzone}) · {}", state.label(), parts.join(" → "))
        }
    }
}

fn blocked(
    state: SetupState,
    guardrail: Option<&'static str>,
    narrative: String,
    gates: Vec<GateCheck>,
) -> SetupEvaluation {
    SetupEvaluation {
        state,
        grade: SetupGrade::Wait,
        side: None,
        lean: "neutral",
        quality_score: 0,
        plan: None,
        gates,
        narrative,
        guardrail,
        active_poi: None,
    }
}
