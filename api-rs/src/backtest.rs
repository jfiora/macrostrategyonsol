//! Deterministic, zero-lookahead walk-forward backtest harness for comparing
//! Engine v1, Engine v2 (SMC + Wyckoff AMD), and mechanical baselines (EMA cross,
//! HTF trend) with path-aware SL/TP execution and explicit transaction costs.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    analytics::{TapeContext, atr_series, ema_series, score_tape},
    engine::{EngineContext, analyze_htf_bias, analyze_v2, structure::Trend},
    tape::Candle,
};

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BacktestConfig {
    /// Maximum bars a simulated position can remain open before time-expiry exit.
    pub max_hold_bars: usize,
    /// Round-trip trading cost in basis points (swap fees + slippage, e.g. 30.0 = 0.30%).
    pub round_trip_cost_bps: f64,
    /// Fraction of candles reserved for the chronological in-sample split (default 0.60).
    pub train_fraction: f64,
    /// Minimum bars before the first evaluation bar.
    pub warmup_bars: usize,
    /// True if candle volumes are missing or rolling 24h (disables volume-dependent scoring).
    pub volume_unreliable: bool,
    /// Minimum bars between consecutive entries in the same strategy (avoids overlapping spam).
    pub cooldown_bars: usize,
}

impl Default for BacktestConfig {
    fn default() -> Self {
        Self {
            max_hold_bars: 12,
            round_trip_cost_bps: 30.0,
            train_fraction: 0.60,
            warmup_bars: 30,
            volume_unreliable: false,
            cooldown_bars: 1,
        }
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TradeRecord {
    pub entry_idx: usize,
    pub exit_idx: usize,
    pub side: &'static str,
    pub grade: &'static str,
    pub entry: f64,
    pub stop: f64,
    pub target: f64,
    pub exit_price: f64,
    pub exit_reason: &'static str,
    pub r_gross: f64,
    pub r_net: f64,
    pub out_of_sample: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub trades: usize,
    pub wins: usize,
    pub losses: usize,
    pub hit_rate: f64,
    pub avg_r_net: f64,
    pub total_r_net: f64,
    pub profit_factor: Option<f64>,
    pub max_drawdown_r: f64,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StrategyReport {
    pub name: &'static str,
    pub overall: Metrics,
    pub in_sample: Metrics,
    pub out_of_sample: Metrics,
    pub trades: Vec<TradeRecord>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BacktestReport {
    pub asset: String,
    pub tf: String,
    pub total_bars: usize,
    pub split_idx: usize,
    pub config: BacktestConfig,
    pub strategies: Vec<StrategyReport>,
    pub sha256: String,
}

struct Signal {
    side: &'static str,
    grade: &'static str,
    entry: f64,
    stop: f64,
    target: f64,
}

/// Bucket `candles` into causal higher-timeframe bars (4× `base_step`) using only
/// already-closed candles up to the end of `candles`.
fn build_causal_htf(candles: &[Candle], base_step: i64) -> Vec<Candle> {
    let htf_step = (base_step * 4).max(3600);
    let mut out: Vec<Candle> = Vec::new();
    for c in candles {
        let bucket_t = c.t - c.t.rem_euclid(htf_step);
        if let Some(last) = out.last_mut().filter(|b| b.t == bucket_t) {
            last.h = last.h.max(c.h);
            last.l = last.l.min(c.l);
            last.c = c.c;
            last.v += c.v;
        } else {
            out.push(Candle { t: bucket_t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
        }
    }
    // Drop the currently forming (unclosed) HTF bar so there is zero intrabar leakage.
    if out.len() > 1 {
        out.pop();
    }
    out
}

/// Simulate a single position forward from `entry_idx` with conservative SL-before-TP tie breaking.
fn simulate_trade(
    candles: &[Candle],
    entry_idx: usize,
    sig: &Signal,
    cfg: BacktestConfig,
    out_of_sample: bool,
) -> Option<TradeRecord> {
    let risk = (sig.entry - sig.stop).abs();
    if !risk.is_finite() || risk <= 1e-12 || sig.entry <= 0.0 {
        return None;
    }

    let end = (entry_idx + cfg.max_hold_bars).min(candles.len() - 1);
    if end <= entry_idx {
        return None;
    }

    let mut exit_idx = end;
    let mut exit_price = candles[end].c;
    let mut exit_reason = "expiry";

    for (j, bar) in candles.iter().enumerate().take(end + 1).skip(entry_idx + 1) {
        if sig.side == "long" {
            let hit_sl = bar.l <= sig.stop;
            let hit_tp = bar.h >= sig.target;
            // Conservative tie-breaker: if both hit in the same bar, assume SL hit first.
            if hit_sl {
                exit_idx = j;
                exit_price = sig.stop;
                exit_reason = "stop";
                break;
            }
            if hit_tp {
                exit_idx = j;
                exit_price = sig.target;
                exit_reason = "target";
                break;
            }
        } else {
            let hit_sl = bar.h >= sig.stop;
            let hit_tp = bar.l <= sig.target;
            if hit_sl {
                exit_idx = j;
                exit_price = sig.stop;
                exit_reason = "stop";
                break;
            }
            if hit_tp {
                exit_idx = j;
                exit_price = sig.target;
                exit_reason = "target";
                break;
            }
        }
    }

    let pnl = if sig.side == "long" { exit_price - sig.entry } else { sig.entry - exit_price };
    let r_gross = pnl / risk;
    let cost_price = sig.entry * (cfg.round_trip_cost_bps / 10_000.0);
    let cost_r = cost_price / risk;
    let r_net = r_gross - cost_r;

    Some(TradeRecord {
        entry_idx,
        exit_idx,
        side: sig.side,
        grade: sig.grade,
        entry: sig.entry,
        stop: sig.stop,
        target: sig.target,
        exit_price,
        exit_reason,
        r_gross,
        r_net,
        out_of_sample,
    })
}

pub fn summarize_trades(trades: &[TradeRecord]) -> Metrics {
    let n = trades.len();
    if n == 0 {
        return Metrics::default();
    }
    let mut wins = 0usize;
    let mut losses = 0usize;
    let mut gross_win = 0.0f64;
    let mut gross_loss = 0.0f64;
    let mut total_r = 0.0f64;
    let mut equity = 0.0f64;
    let mut peak = 0.0f64;
    let mut max_dd = 0.0f64;

    for t in trades {
        total_r += t.r_net;
        equity += t.r_net;
        peak = peak.max(equity);
        max_dd = max_dd.max(peak - equity);
        if t.r_net > 0.0 {
            wins += 1;
            gross_win += t.r_net;
        } else {
            losses += 1;
            gross_loss += t.r_net.abs();
        }
    }

    let profit_factor = if gross_loss > 1e-12 {
        Some(gross_win / gross_loss)
    } else if gross_win > 0.0 {
        Some(f64::INFINITY)
    } else {
        None
    };

    Metrics {
        trades: n,
        wins,
        losses,
        hit_rate: wins as f64 / n as f64,
        avg_r_net: total_r / n as f64,
        total_r_net: total_r,
        profit_factor: profit_factor.filter(|pf| pf.is_finite()),
        max_drawdown_r: max_dd,
    }
}

fn run_strategy(
    name: &'static str,
    candles: &[Candle],
    cfg: BacktestConfig,
    split_idx: usize,
    mut signal_at: impl FnMut(&[Candle]) -> Option<Signal>,
) -> StrategyReport {
    let n = candles.len();
    let start = cfg.warmup_bars.min(n);
    let mut trades = Vec::new();
    let mut next_allowed = start;

    for i in start..n.saturating_sub(1) {
        if i < next_allowed {
            continue;
        }
        let prefix = &candles[..=i];
        if let Some(sig) = signal_at(prefix)
            && let Some(rec) = simulate_trade(candles, i, &sig, cfg, i >= split_idx)
        {
            next_allowed = rec.exit_idx + cfg.cooldown_bars.max(1);
            trades.push(rec);
        }
    }

    let is_trades: Vec<TradeRecord> = trades.iter().filter(|t| !t.out_of_sample).cloned().collect();
    let oos_trades: Vec<TradeRecord> = trades.iter().filter(|t| t.out_of_sample).cloned().collect();

    StrategyReport {
        name,
        overall: summarize_trades(&trades),
        in_sample: summarize_trades(&is_trades),
        out_of_sample: summarize_trades(&oos_trades),
        trades,
    }
}

/// Run the full comparative walk-forward backtest (v1, v2, EMA cross, HTF trend)
/// over `candles` with zero look-ahead and deterministic SHA-256 report hashing.
pub fn run_backtest(asset: &str, tf: &str, candles: &[Candle], cfg: BacktestConfig) -> BacktestReport {
    let n = candles.len();
    let split_idx = ((n as f64) * cfg.train_fraction.clamp(0.2, 0.85)).round() as usize;
    let base_step = candles.windows(2).map(|w| w[1].t - w[0].t).filter(|d| *d > 0).min().unwrap_or(3600);

    // 1. Engine v1 baseline
    let v1 = run_strategy("engine_v1", candles, cfg, split_idx, |prefix| {
        let r = score_tape(
            prefix,
            TapeContext {
                reserve_usd: Some(500_000.0),
                volume_unreliable: cfg.volume_unreliable,
                ..Default::default()
            },
        );
        let (side, entry, stop, target) = (r.side?, r.entry?, r.level?, r.target?);
        Some(Signal { side, grade: if r.score >= 75 { "A+" } else { "B" }, entry, stop, target })
    });

    // 2. Engine v2 (SMC + Wyckoff AMD + causal HTF bias)
    let v2 = run_strategy("engine_v2", candles, cfg, split_idx, |prefix| {
        let htf = build_causal_htf(prefix, base_step);
        let htf_bias = analyze_htf_bias(&htf, "4x");
        let r = analyze_v2(
            prefix,
            EngineContext {
                reserve_usd: Some(500_000.0),
                volume_unreliable: cfg.volume_unreliable,
                htf_bias,
                ..Default::default()
            },
        );
        let side = r.side?;
        let plan = r.plan?;
        Some(Signal {
            side,
            grade: r.grade.as_str(),
            entry: plan.entry,
            stop: plan.stop,
            target: plan.tp1,
        })
    });

    // 3. Mechanical baseline: EMA 8/21 crossover (1.5 ATR SL / 2.25 ATR TP = 1.5R)
    let ema_cross = run_strategy("baseline_ema_cross", candles, cfg, split_idx, |prefix| {
        if prefix.len() < 25 {
            return None;
        }
        let closes: Vec<f64> = prefix.iter().map(|c| c.c).collect();
        let e8 = ema_series(&closes, 8);
        let e21 = ema_series(&closes, 21);
        let atr = atr_series(prefix, 14);
        let k = prefix.len() - 1;
        let a = atr[k];
        if a <= 1e-12 {
            return None;
        }
        let entry = prefix[k].c;
        if e8[k - 1] <= e21[k - 1] && e8[k] > e21[k] {
            Some(Signal { side: "long", grade: "BASE", entry, stop: entry - 1.5 * a, target: entry + 2.25 * a })
        } else if e8[k - 1] >= e21[k - 1] && e8[k] < e21[k] {
            Some(Signal { side: "short", grade: "BASE", entry, stop: entry + 1.5 * a, target: entry - 2.25 * a })
        } else {
            None
        }
    });

    // 4. Mechanical baseline: always follow causal HTF structure trend (1.5 ATR SL / 2.25 ATR TP)
    let htf_trend = run_strategy("baseline_htf_trend", candles, cfg, split_idx, |prefix| {
        let htf = build_causal_htf(prefix, base_step);
        let bias = analyze_htf_bias(&htf, "4x")?;
        let atr = atr_series(prefix, 14);
        let a = *atr.last()?;
        let entry = prefix.last()?.c;
        if a <= 1e-12 {
            return None;
        }
        match bias.trend {
            Trend::Bull => Some(Signal { side: "long", grade: "BASE", entry, stop: entry - 1.5 * a, target: entry + 2.25 * a }),
            Trend::Bear => Some(Signal { side: "short", grade: "BASE", entry, stop: entry + 1.5 * a, target: entry - 2.25 * a }),
            Trend::Range => None,
        }
    });

    let strategies = vec![v1, v2, ema_cross, htf_trend];

    let mut report = BacktestReport {
        asset: asset.to_string(),
        tf: tf.to_string(),
        total_bars: n,
        split_idx,
        config: cfg,
        strategies,
        sha256: String::new(),
    };

    if let Ok(bytes) = serde_json::to_vec(&report) {
        let mut h = Sha256::new();
        h.update(&bytes);
        report.sha256 = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    }

    report
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_series(len: usize) -> Vec<Candle> {
        let mut out = Vec::with_capacity(len);
        let mut price = 100.0f64;
        for i in 0..len {
            let wave = ((i as f64) * 0.35).sin() * 2.5 + ((i as f64) * 0.08).cos() * 4.0;
            let next = (100.0 + (i as f64) * 0.06 + wave).max(20.0);
            let hi = price.max(next) + 0.8 + ((i % 5) as f64) * 0.15;
            let lo = price.min(next) - 0.8 - ((i % 4) as f64) * 0.15;
            let vol = 1_000.0 + ((i % 7) as f64) * 220.0;
            out.push(Candle { t: 1_790_000_000 + i as i64 * 3600, o: price, h: hi, l: lo, c: next, v: vol });
            price = next;
        }
        out
    }

    #[test]
    fn backtest_is_deterministic_and_reports_same_hash_on_repeat() {
        let candles = synthetic_series(140);
        let cfg = BacktestConfig::default();
        let a = run_backtest("SYNTH", "1h", &candles, cfg);
        let b = run_backtest("SYNTH", "1h", &candles, cfg);
        assert_eq!(a.sha256, b.sha256);
        assert_eq!(a.sha256.len(), 64);
        assert_eq!(a.strategies.len(), 4);
    }

    #[test]
    fn conservative_tie_breaker_marks_stop_when_sl_and_tp_hit_same_bar() {
        let candles = vec![
            Candle { t: 0, o: 100.0, h: 101.0, l: 99.0, c: 100.0, v: 1000.0 },
            // Both stop (98) and target (104) are inside [97, 106]
            Candle { t: 3600, o: 100.0, h: 106.0, l: 97.0, c: 105.0, v: 1000.0 },
        ];
        let sig = Signal { side: "long", grade: "A", entry: 100.0, stop: 98.0, target: 104.0 };
        let rec = simulate_trade(&candles, 0, &sig, BacktestConfig { round_trip_cost_bps: 0.0, ..Default::default() }, false).unwrap();
        assert_eq!(rec.exit_reason, "stop");
        assert!((rec.r_net - (-1.0)).abs() < 1e-9);
    }
}
