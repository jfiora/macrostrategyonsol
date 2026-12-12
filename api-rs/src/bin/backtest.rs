//! Backtest CLI for comparing Engine v1, Engine v2 (SMC + Wyckoff AMD), and mechanical baselines.
//!
//! Examples:
//!   # Run offline against a cached OHLCV JSON or CoinGecko market_chart sample:
//!   cargo run --bin backtest -- --input ../data/samples/rwa-market-chart.json --asset RWA --tf 1h
//!
//!   # Fetch historical on-chain pool candles with before_timestamp paging and cache to data/backtest/:
//!   cargo run --bin backtest -- --pool <solana_pool_addr> --tf 1h --pages 2 --out ../data/backtest/report.json

use std::{fs, path::PathBuf, time::Duration};

use longtail_api::{
    backtest::{BacktestConfig, BacktestReport, run_backtest},
    cg::Cg,
    tape::{Candle, Timeframe, candles_from_market_chart, closed_candles, read_ohlcv_list},
};
use serde_json::Value;

fn arg_val(args: &[String], flag: &str) -> Option<String> {
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).cloned()
}

fn load_candles_from_file(path: &PathBuf, step_sec: i64) -> Result<Vec<Candle>, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let val: Value = serde_json::from_str(&raw).map_err(|e| format!("parse {}: {e}", path.display()))?;

    // 1. CoinGecko on-chain OHLCV payload (`data.attributes.ohlcv_list`)
    if let Ok(list) = read_ohlcv_list(&val)
        && !list.is_empty()
    {
        return Ok(list);
    }
    // 2. CoinGecko market_chart payload (`tokenized_prices` / `prices`)
    if val.get("tokenized_prices").is_some() || val.get("prices").is_some() {
        let now_ms = i64::MAX / 2;
        let list = candles_from_market_chart(&val, step_sec, now_ms);
        if !list.is_empty() {
            return Ok(list);
        }
    }
    // 3. Plain JSON array of Candle objects or `[t, o, h, l, c, v]` rows
    if let Some(arr) = val.as_array() {
        let mut out = Vec::new();
        for item in arr {
            if let Some(obj) = item.as_object() {
                let f = |k: &str| obj.get(k).and_then(Value::as_f64);
                if let (Some(t), Some(o), Some(h), Some(l), Some(c)) =
                    (obj.get("t").and_then(Value::as_i64), f("o"), f("h"), f("l"), f("c"))
                {
                    out.push(Candle { t, o, h, l, c, v: f("v").unwrap_or(0.0) });
                }
            } else if let Some(row) = item.as_array()
                && row.len() >= 5
            {
                let f = |i: usize| row[i].as_f64();
                if let (Some(t), Some(o), Some(h), Some(l), Some(c)) = (f(0), f(1), f(2), f(3), f(4)) {
                    let ts = if t > 10_000_000_000.0 { (t / 1000.0).floor() as i64 } else { t as i64 };
                    out.push(Candle { t: ts, o, h, l, c, v: row.get(5).and_then(Value::as_f64).unwrap_or(0.0) });
                }
            }
        }
        out.sort_by_key(|c| c.t);
        out.dedup_by_key(|c| c.t);
        if !out.is_empty() {
            return Ok(out);
        }
    }
    Err(format!("unsupported candle file format in {}", path.display()))
}

async fn fetch_pool_history(cg: &Cg, pool: &str, tf: Timeframe, pages: usize) -> Result<Vec<Candle>, String> {
    let (endpoint, agg) = match tf {
        Timeframe::Min15 => ("minute", 15),
        Timeframe::Hour1 => ("hour", 1),
        Timeframe::Hour4 => ("hour", 4),
        _ => ("day", 1),
    };
    let mut all: Vec<Candle> = Vec::new();
    let mut before_ts: Option<i64> = None;

    for _ in 0..pages.clamp(1, 8) {
        let mut path = format!(
            "/onchain/networks/solana/pools/{pool}/ohlcv/{endpoint}?aggregate={agg}&limit=1000&currency=usd&token=base&include_empty_intervals=true"
        );
        if let Some(bt) = before_ts {
            path.push_str(&format!("&before_timestamp={bt}"));
        }
        let body = cg.get(&path, Duration::ZERO).await.map_err(|e| e.message)?;
        let batch = read_ohlcv_list(&body)?;
        if batch.is_empty() {
            break;
        }
        let oldest = batch.first().map(|c| c.t).unwrap_or(0);
        all.extend(batch);
        if oldest <= 1 {
            break;
        }
        before_ts = Some(oldest - 1);
    }

    all.sort_by_key(|c| c.t);
    all.dedup_by_key(|c| c.t);
    Ok(closed_candles(all, cg.now_ms(), tf.step()))
}

fn print_summary(report: &BacktestReport) {
    println!(
        "=== Backtest: {} ({}) | bars={} | split={} | cost={}bps | sha256={} ===",
        report.asset,
        report.tf,
        report.total_bars,
        report.split_idx,
        report.config.round_trip_cost_bps,
        &report.sha256[..12]
    );
    println!(
        "{:<22} {:>5} {:>7} {:>8} {:>8} {:>7} {:>8} | {:>5} {:>8}",
        "Strategy", "N", "Hit%", "AvgR", "TotR", "PF", "MaxDD", "OOS_N", "OOS_AvgR"
    );
    for s in &report.strategies {
        let m = &s.overall;
        let oos = &s.out_of_sample;
        let pf = m.profit_factor.map(|v| format!("{v:.2}")).unwrap_or_else(|| "—".into());
        println!(
            "{:<22} {:>5} {:>6.1}% {:>+8.2} {:>+8.2} {:>7} {:>7.2}R | {:>5} {:>+8.2}",
            s.name,
            m.trades,
            m.hit_rate * 100.0,
            m.avg_r_net,
            m.total_r_net,
            pf,
            m.max_drawdown_r,
            oos.trades,
            oos.avg_r_net
        );
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let tf_str = arg_val(&args, "--tf").unwrap_or_else(|| "1h".into());
    let tf = Timeframe::parse(&tf_str).unwrap_or(Timeframe::Hour1);
    let asset = arg_val(&args, "--asset").unwrap_or_else(|| "ASSET".into());
    let cost_bps = arg_val(&args, "--cost-bps")
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(30.0);
    let max_hold = arg_val(&args, "--max-hold")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(12);

    let (candles, vol_unreliable) = if let Some(input) = arg_val(&args, "--input") {
        let path = PathBuf::from(&input);
        match load_candles_from_file(&path, tf.step()) {
            Ok(c) => {
                let no_vol = c.iter().all(|b| b.v <= 0.0);
                (c, no_vol)
            }
            Err(e) => {
                eprintln!("backtest: {e}");
                std::process::exit(1);
            }
        }
    } else if let Some(pool) = arg_val(&args, "--pool") {
        let pages = arg_val(&args, "--pages").and_then(|s| s.parse().ok()).unwrap_or(2);
        let cg = Cg::live();
        match fetch_pool_history(&cg, &pool, tf, pages).await {
            Ok(c) => (c, false),
            Err(e) => {
                eprintln!("backtest: fetch failed: {e}");
                std::process::exit(1);
            }
        }
    } else {
        eprintln!("Usage: backtest --input <file.json> [--asset NAME] [--tf 1h] | --pool <addr> [--tf 1h] [--pages 2] [--out report.json]");
        std::process::exit(2);
    };

    let cfg = BacktestConfig {
        max_hold_bars: max_hold,
        round_trip_cost_bps: cost_bps,
        volume_unreliable: vol_unreliable,
        ..Default::default()
    };
    let report = run_backtest(&asset, tf.label(), &candles, cfg);
    print_summary(&report);

    if let Some(out) = arg_val(&args, "--out") {
        let path = PathBuf::from(&out);
        if let Some(dir) = path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let json = serde_json::to_string_pretty(&report).expect("serialize report");
        if let Err(e) = fs::write(&path, format!("{json}\n")) {
            eprintln!("backtest: failed writing {}: {e}", path.display());
            std::process::exit(1);
        }
        println!("wrote {}", path.display());
    }
}
