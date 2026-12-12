//! Multi-asset daily radar (`GET /api/screener`) and standardized signal feed (`GET /api/feed.json`).
//! Combines Solana RWAs, Solana-ecosystem tokens, and global crypto majors under one deterministic
//! conviction ranking (`0–100`) with bounded concurrency and partial-failure resilience.
use std::collections::HashMap;

use futures::FutureExt;
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::{
    analytics::{
        ConvictionInput, ConvictionSummary, Factors, catalyst_sentiment_score, compute_conviction,
        crypto_context_score, rwa_context_score,
    },
    bulletin,
    catalog::{CoinChoice, load_catalog},
    cg::Cg,
    desk::map_pool,
    insights,
    news::load_news,
    sessiondesk::{ApiError, SessionAsset, build_session_desk_assets},
    snapshots::iso,
    tape::{Timeframe, load_tape, load_tape_with_rwa},
};

const ALL_PER_CRYPTO_CATEGORY: usize = 12;
const SINGLE_UNIVERSE_CRYPTO_LIMIT: usize = 15;
const SCREENER_CONCURRENCY: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Universe {
    All,
    Rwa,
    Solana,
    Majors,
}

impl Universe {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "" | "all" => Some(Self::All),
            "rwa" => Some(Self::Rwa),
            "solana" => Some(Self::Solana),
            "majors" => Some(Self::Majors),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Rwa => "rwa",
            Self::Solana => "solana",
            Self::Majors => "majors",
        }
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScreenerRow {
    pub id: String,
    pub ticker: String,
    pub name: String,
    pub asset_type: &'static str,
    pub universe: &'static str,
    pub kind: &'static str,
    pub image: Option<String>,
    pub coin_id: Option<String>,
    pub pool_address: Option<String>,
    pub source: &'static str,
    pub price: Option<f64>,
    pub gap_or_change_pct: Option<f64>,
    pub gap_pct: Option<f64>,
    pub change_24h: Option<f64>,
    pub side: Option<&'static str>,
    pub lean: &'static str,
    pub verdict: &'static str,
    pub conviction_label: &'static str,
    pub tape_score: u32,
    pub conviction_score: u32,
    pub conviction: ConvictionSummary,
    pub factors: Factors,
    pub entry: Option<f64>,
    pub level: Option<f64>,
    pub atr: Option<f64>,
    pub liquidity_usd: Option<f64>,
    pub volume_24h: Option<f64>,
    pub market_cap: Option<f64>,
    pub risk: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScreenerSummary {
    pub top_setup: Option<ScreenerRow>,
    pub largest_rwa_dislocation: Option<ScreenerRow>,
    pub top_solana_mover: Option<ScreenerRow>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScreenerResponse {
    pub source: &'static str,
    pub universe: &'static str,
    /// Timeframe the tape of every row was scored on (`1d` by default).
    pub tf: &'static str,
    pub fetched_at: String,
    pub partial: bool,
    pub summary: ScreenerSummary,
    pub rows: Vec<ScreenerRow>,
}

fn verdict_word(side: Option<&'static str>) -> &'static str {
    match side {
        Some("long") => "Long",
        Some("short") => "Short",
        _ => "Wait",
    }
}

fn summarize(rows: &[ScreenerRow]) -> ScreenerSummary {
    let top_setup = rows
        .iter()
        .find(|r| r.side.is_some())
        .or_else(|| rows.first())
        .cloned();
    let largest_rwa_dislocation = rows
        .iter()
        .filter(|r| r.universe == "rwa")
        .filter_map(|r| r.gap_pct.filter(|g| g.is_finite()).map(|g| (g.abs(), r)))
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .map(|(_, r)| r.clone());
    let top_solana_mover = rows
        .iter()
        .filter(|r| r.universe == "solana")
        .filter_map(|r| r.change_24h.filter(|c| c.is_finite()).map(|c| (c.abs(), r)))
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .map(|(_, r)| r.clone());
    ScreenerSummary {
        top_setup,
        largest_rwa_dislocation,
        top_solana_mover,
    }
}

fn sort_rows(rows: &mut [ScreenerRow]) {
    rows.sort_by(|a, b| {
        b.conviction_score
            .cmp(&a.conviction_score)
            .then_with(|| b.tape_score.cmp(&a.tape_score))
            .then_with(|| b.side.is_some().cmp(&a.side.is_some()))
            .then_with(|| a.id.cmp(&b.id))
    });
}

pub fn filter_response(all: &ScreenerResponse, universe: Universe) -> ScreenerResponse {
    if universe == Universe::All {
        return all.clone();
    }
    let key = universe.as_str();
    let rows: Vec<ScreenerRow> = all.rows.iter().filter(|r| r.universe == key).cloned().collect();
    let summary = summarize(&rows);
    ScreenerResponse {
        source: all.source,
        universe: key,
        tf: all.tf,
        fetched_at: all.fetched_at.clone(),
        partial: all.partial,
        summary,
        rows,
    }
}

async fn load_insight_counts(cg: &Cg) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    let Ok(res) = insights::load_insights(cg, None).await else {
        return counts;
    };
    for item in res.insights {
        for id in item.related_coin_ids {
            *counts.entry(id).or_default() += 1;
        }
    }
    counts
}

async fn score_rwa_row(cg: &Cg, asset: &SessionAsset, insight_counts: &HashMap<String, usize>, tf: Timeframe) -> ScreenerRow {
    let news_index = match asset.coin_id.as_deref() {
        Some(id) if !id.is_empty() => load_news(cg, id).await.mood.index,
        _ => 50.0,
    };
    let insight_hits = asset
        .coin_id
        .as_deref()
        .and_then(|id| insight_counts.get(id).copied())
        .unwrap_or(0)
        + insight_counts.get(&asset.id).copied().unwrap_or(0);

    type TapeFields = (&'static str, Option<&'static str>, &'static str, u32, bool, Factors, Option<f64>, Option<f64>, Option<f64>, String, bool);
    let unavailable = |risk: &str| -> TapeFields {
        ("unavailable", None, "neutral", 0, true, Factors::default(), None, None, None, risk.to_string(), false)
    };
    let (source, tape_side, lean, tape_score, guardrail_active, factors, entry, level, atr, risk, has_reading): TapeFields = if tf == Timeframe::Day {
        match &asset.tape {
            Some(card) => (
                card.source.unwrap_or("coingecko-onchain"),
                card.side,
                card.lean,
                card.score,
                card.side.is_none(),
                card.factors,
                card.entry,
                card.level,
                card.atr,
                card.risk.clone(),
                card.score > 0 || card.side.is_some(),
            ),
            None => unavailable("No Solana pool tape available."),
        }
    } else {
        // Intraday: score the pool (or the tokenized proxy) on the requested timeframe, never reuse the daily card.
        let pool = asset.pool.address.as_deref().unwrap_or("");
        match load_tape_with_rwa(cg, pool, "", &asset.id, tf, &asset.ticker).await {
            Ok(tape) => {
                let r = tape.reading;
                (tape.source, r.side, r.lean, r.score, r.side.is_none(), r.factors, r.entry, r.level, r.atr, r.risk, r.score > 0 || r.side.is_some())
            }
            Err(_) => unavailable("No intraday tape available."),
        }
    };

    let conviction = if has_reading {
        let align_side = tape_side.or((lean != "neutral").then_some(lean));
        let context_score = rwa_context_score(asset.gap, asset.parity_span, asset.pool.reserve_usd, align_side);
        let sentiment_score = catalyst_sentiment_score(news_index, insight_hits, align_side);
        compute_conviction(ConvictionInput {
            tape_side,
            tape_score,
            guardrail_active,
            is_rwa: true,
            context_score,
            sentiment_score,
        })
    } else {
        ConvictionSummary {
            score: 0,
            side: None,
            label: "Neutral / Wait",
            tape_component: 0,
            context_component: 0,
            sentiment_component: 0,
        }
    };

    ScreenerRow {
        id: asset.id.clone(),
        ticker: asset.ticker.clone(),
        name: asset.name.clone(),
        asset_type: "RWA",
        universe: "rwa",
        kind: asset.kind,
        image: asset.image.clone(),
        coin_id: asset.coin_id.clone(),
        pool_address: asset.pool.address.clone(),
        source,
        price: asset.price_now,
        gap_or_change_pct: asset.gap,
        gap_pct: asset.gap,
        change_24h: None,
        side: conviction.side,
        lean,
        verdict: verdict_word(conviction.side),
        conviction_label: conviction.label,
        tape_score,
        conviction_score: if has_reading { conviction.score } else { 0 },
        conviction,
        factors,
        entry,
        level,
        atr,
        liquidity_usd: asset.pool.reserve_usd,
        volume_24h: None,
        market_cap: None,
        risk,
    }
}

async fn score_crypto_row(cg: &Cg, coin: &CoinChoice, insight_counts: &HashMap<String, usize>, tf: Timeframe) -> (ScreenerRow, bool) {
    let universe = if coin.category == "solana" { "solana" } else { "majors" };
    let asset_type = if coin.category == "solana" { "Solana" } else { "Major" };
    let (tape_res, news) = tokio::join!(
        load_tape(cg, "", &coin.id, tf, &coin.ticker),
        load_news(cg, &coin.id),
    );
    let insight_hits = insight_counts.get(&coin.id).copied().unwrap_or(0);

    match tape_res {
        Ok(tape) => {
            let tape_side = tape.reading.side;
            let lean = tape.reading.lean;
            let tape_score = tape.reading.score;
            let guardrail_active = tape_side.is_none();
            let has_reading = tape_score > 0 || tape_side.is_some();
            let conviction = if has_reading {
                let align_side = tape_side.or((lean != "neutral").then_some(lean));
                let context_score = crypto_context_score(coin.volume_24h, coin.market_cap, coin.change_24h, None, align_side);
                let sentiment_score = catalyst_sentiment_score(news.mood.index, insight_hits, align_side);
                compute_conviction(ConvictionInput {
                    tape_side,
                    tape_score,
                    guardrail_active,
                    is_rwa: false,
                    context_score,
                    sentiment_score,
                })
            } else {
                ConvictionSummary {
                    score: 0,
                    side: None,
                    label: "Neutral / Wait",
                    tape_component: 0,
                    context_component: 0,
                    sentiment_component: 0,
                }
            };
            let pool_address = (!tape.address.is_empty()).then_some(tape.address);
            let row = ScreenerRow {
                id: coin.id.clone(),
                ticker: coin.ticker.clone(),
                name: coin.name.clone(),
                asset_type,
                universe,
                kind: "Crypto",
                image: coin.image.clone(),
                coin_id: Some(coin.id.clone()),
                pool_address,
                source: tape.source,
                price: coin.price.or_else(|| tape.candles.last().map(|c| c.c)),
                gap_or_change_pct: coin.change_24h.or(coin.change),
                gap_pct: None,
                change_24h: coin.change_24h.or(coin.change),
                side: conviction.side,
                lean,
                verdict: verdict_word(conviction.side),
                conviction_label: conviction.label,
                tape_score,
                conviction_score: if has_reading { conviction.score } else { 0 },
                conviction,
                factors: tape.reading.factors,
                entry: tape.reading.entry,
                level: tape.reading.level,
                atr: tape.reading.atr,
                liquidity_usd: coin.volume_24h,
                volume_24h: coin.volume_24h,
                market_cap: coin.market_cap,
                risk: tape.reading.risk,
            };
            (row, false)
        }
        Err(err) => {
            let conviction = ConvictionSummary {
                score: 0,
                side: None,
                label: "Neutral / Wait",
                tape_component: 0,
                context_component: 0,
                sentiment_component: 0,
            };
            let row = ScreenerRow {
                id: coin.id.clone(),
                ticker: coin.ticker.clone(),
                name: coin.name.clone(),
                asset_type,
                universe,
                kind: "Crypto",
                image: coin.image.clone(),
                coin_id: Some(coin.id.clone()),
                pool_address: None,
                source: "unavailable",
                price: coin.price,
                gap_or_change_pct: coin.change_24h.or(coin.change),
                gap_pct: None,
                change_24h: coin.change_24h.or(coin.change),
                side: None,
                lean: "neutral",
                verdict: "Wait",
                conviction_label: conviction.label,
                tape_score: 0,
                conviction_score: 0,
                conviction,
                factors: Factors::default(),
                entry: None,
                level: None,
                atr: None,
                liquidity_usd: coin.volume_24h,
                volume_24h: coin.volume_24h,
                market_cap: coin.market_cap,
                risk: format!("Tape unavailable: {}", err.message),
            };
            (row, true)
        }
    }
}

pub async fn build_screener(cg: &Cg, universe: Universe, tf: Timeframe) -> Result<ScreenerResponse, ApiError> {
    let need_rwa = matches!(universe, Universe::All | Universe::Rwa);
    let need_crypto = matches!(universe, Universe::All | Universe::Solana | Universe::Majors);

    let insight_counts_fut = load_insight_counts(cg);
    let rwa_fut = async {
        if need_rwa {
            Some(build_session_desk_assets(cg, &[]).await)
        } else {
            None
        }
    };
    let catalog_fut = async {
        if need_crypto {
            Some(load_catalog(cg).await)
        } else {
            None
        }
    };
    let (insight_counts, rwa_opt, catalog_opt) = tokio::join!(insight_counts_fut, rwa_fut, catalog_fut);

    let mut partial = false;
    let rwa_assets: Vec<SessionAsset> = match rwa_opt {
        Some(Ok((_, _, assets))) => assets,
        Some(Err(e)) if e.status == 503 || universe == Universe::Rwa => return Err(e),
        Some(Err(_)) => {
            partial = true;
            Vec::new()
        }
        None => Vec::new(),
    };

    let crypto_candidates: Vec<CoinChoice> = match catalog_opt {
        Some(Ok(cat)) => {
            let mut list = Vec::new();
            if matches!(universe, Universe::All | Universe::Solana) {
                let cap = if universe == Universe::Solana { SINGLE_UNIVERSE_CRYPTO_LIMIT } else { ALL_PER_CRYPTO_CATEGORY };
                list.extend(cat.cryptos.iter().filter(|c| c.category == "solana").take(cap).cloned());
            }
            if matches!(universe, Universe::All | Universe::Majors) {
                let cap = if universe == Universe::Majors { SINGLE_UNIVERSE_CRYPTO_LIMIT } else { ALL_PER_CRYPTO_CATEGORY };
                list.extend(cat.cryptos.iter().filter(|c| c.category == "major").take(cap).cloned());
            }
            list
        }
        Some(Err(e)) if e.status == 503 || universe != Universe::All => return Err(e),
        Some(Err(_)) => {
            partial = true;
            Vec::new()
        }
        None => Vec::new(),
    };

    if rwa_assets.is_empty() && crypto_candidates.is_empty() && partial {
        return Err(ApiError { status: 502, message: "Upstream screener sources failed.".into() });
    }

    let rwa_ref = &rwa_assets;
    let counts_ref = &insight_counts;
    let rwa_rows = map_pool(rwa_assets.len(), SCREENER_CONCURRENCY, |i| {
        async move { score_rwa_row(cg, &rwa_ref[i], counts_ref, tf).await }.boxed()
    })
    .await;

    let crypto_ref = &crypto_candidates;
    let crypto_results = map_pool(crypto_candidates.len(), SCREENER_CONCURRENCY, |i| {
        async move { score_crypto_row(cg, &crypto_ref[i], counts_ref, tf).await }.boxed()
    })
    .await;

    let mut rows = Vec::with_capacity(rwa_rows.len() + crypto_results.len());
    rows.extend(rwa_rows);
    for (row, failed) in crypto_results {
        if failed {
            partial = true;
        }
        rows.push(row);
    }
    sort_rows(&mut rows);
    let summary = summarize(&rows);

    Ok(ScreenerResponse {
        source: "coingecko",
        universe: universe.as_str(),
        tf: tf.label(),
        fetched_at: iso(cg.now_ts()),
        partial,
        summary,
        rows,
    })
}

pub fn build_feed(now_ms: i64, screener: Option<&ScreenerResponse>) -> Value {
    let mut bulletins = Map::new();
    for kind in ["open", "close", "weekend", "live"] {
        let value = bulletin::select(kind, now_ms)
            .map_or(Value::Null, |(cur, prev)| bulletin::generate(kind, &cur, prev.as_ref()));
        bulletins.insert(kind.to_string(), value);
    }
    let setups: Vec<ScreenerRow> = screener
        .map(|s| {
            s.rows
                .iter()
                .filter(|r| r.side.is_some() && (r.conviction_score >= 70 || r.tape_score >= 70))
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    let generated_at = iso(jiff::Timestamp::from_millisecond(now_ms).unwrap_or(jiff::Timestamp::UNIX_EPOCH));
    json!({
        "version": "1",
        "source": "coingecko",
        "attribution": "Data by CoinGecko API",
        "generatedAt": generated_at,
        "screenerOk": screener.is_some(),
        "bulletins": Value::Object(bulletins),
        "setups": setups,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{cg::CgError, session::et_instant};
    use std::sync::Arc;

    const ORIGIN: &str = "https://pro-api.coingecko.com/api/v3";

    fn ok(v: Value) -> Result<Arc<Value>, CgError> {
        Ok(Arc::new(v))
    }

    fn bullish_ohlcv_rows(start_sec: i64) -> Vec<Value> {
        let day = 86_400;
        let mut rows = Vec::with_capacity(20);
        for i in 0..14 {
            let b = 100.0 + (i as f64) * 0.25;
            rows.push(json!([start_sec + i as i64 * day, b, b + 1.1, b - 0.8, b + 0.2, 1_000.0]));
        }
        rows.push(json!([start_sec + 14 * day, 103.5, 104.5, 103.0, 104.2, 1_100.0]));
        rows.push(json!([start_sec + 15 * day, 104.3, 111.0, 104.0, 110.5, 2_100.0]));
        rows.push(json!([start_sec + 16 * day, 110.5, 116.0, 107.5, 115.0, 2_300.0]));
        rows.push(json!([start_sec + 17 * day, 115.0, 117.0, 112.0, 113.0, 1_300.0]));
        rows.push(json!([start_sec + 18 * day, 113.0, 113.5, 108.0, 108.5, 1_200.0]));
        rows.push(json!([start_sec + 19 * day, 107.5, 108.0, 99.5, 106.2, 2_800.0]));
        rows
    }

    fn bullish_spot_ohlc_rows(start_sec: i64) -> Value {
        let day = 86_400;
        let mut rows = Vec::with_capacity(20);
        for i in 0..14 {
            let b = 100.0 + (i as f64) * 0.25;
            rows.push(json!([(start_sec + i as i64 * day) * 1000, b, b + 1.1, b - 0.8, b + 0.2]));
        }
        rows.push(json!([(start_sec + 14 * day) * 1000, 103.5, 104.5, 103.0, 104.2]));
        rows.push(json!([(start_sec + 15 * day) * 1000, 104.3, 111.0, 104.0, 110.5]));
        rows.push(json!([(start_sec + 16 * day) * 1000, 110.5, 116.0, 107.5, 115.0]));
        rows.push(json!([(start_sec + 17 * day) * 1000, 115.0, 117.0, 112.0, 113.0]));
        rows.push(json!([(start_sec + 18 * day) * 1000, 113.0, 113.5, 108.0, 108.5]));
        rows.push(json!([(start_sec + 19 * day) * 1000, 107.5, 108.0, 99.5, 106.2]));
        Value::Array(rows)
    }

    fn spot_vols(start_sec: i64) -> Value {
        let day = 86_400;
        let mut vols = Vec::with_capacity(20);
        for i in 0..19 {
            vols.push(json!([(start_sec + i as i64 * day) * 1000, 1_000.0]));
        }
        vols.push(json!([(start_sec + 19 * day) * 1000, 2_800.0]));
        json!({"total_volumes": vols})
    }

    #[tokio::test]
    async fn screener_sorts_descending_by_conviction_and_survives_partial_asset_failure() {
        let now_ms = et_instant(2026, 12, 5, 12, 0);
        let start_sec = now_ms / 1000 - 25 * 86_400;
        let sol_mint = "So11111111111111111111111111111111111111112";
        let sol_pool = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";

        let mut r = HashMap::new();
        r.insert(
            "/rwas/markets?order=volume_desc&per_page=50&page=1&sparkline=false".into(),
            ok(json!([])),
        );
        r.insert(
            "/coins/markets?vs_currency=usd&category=solana-ecosystem&order=volume_desc&per_page=80&sparkline=false".into(),
            ok(json!([
                {"id": "solana", "symbol": "sol", "name": "Solana", "current_price": 106.2, "market_cap": 70e9, "total_volume": 9e9, "price_change_percentage_24h": 5.2},
            ])),
        );
        r.insert(
            "/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=60&sparkline=false".into(),
            ok(json!([
                {"id": "bitcoin", "symbol": "btc", "name": "Bitcoin", "current_price": 106.2, "market_cap": 1.8e12, "total_volume": 40e9, "price_change_percentage_24h": 2.1},
                {"id": "broken-coin", "symbol": "brk", "name": "Broken Coin", "current_price": 10.0, "market_cap": 1e8, "total_volume": 1e6, "price_change_percentage_24h": -1.5},
            ])),
        );
        r.insert(
            "/coins/solana?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "solana", "platforms": {}})),
        );
        r.insert(
            format!("/onchain/networks/solana/tokens/{sol_mint}/pools?page=1"),
            ok(json!({"data": [{"attributes": {"address": sol_pool, "name": "SOL / USDC", "reserve_in_usd": "450000"}, "relationships": {"base_token": {"data": {"id": format!("solana_{sol_mint}")}}}}]})),
        );
        r.insert(
            format!("/onchain/networks/solana/pools/{sol_pool}/ohlcv/day?aggregate=1&limit=240&currency=usd&token=base"),
            ok(json!({"data": {"attributes": {"ohlcv_list": bullish_ohlcv_rows(start_sec)}}})),
        );
        r.insert(
            "/coins/bitcoin?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "bitcoin", "platforms": {}})),
        );
        r.insert("/coins/bitcoin/ohlc?vs_currency=usd&days=180&interval=daily".into(), ok(bullish_spot_ohlc_rows(start_sec)));
        r.insert("/coins/bitcoin/market_chart?vs_currency=usd&days=90&interval=daily".into(), ok(spot_vols(start_sec)));
        // broken-coin has no mocked /coins/broken-coin endpoint -> partial failure must NOT abort screener!

        let cg = Cg::replay(r, now_ms, ORIGIN);
        let res = build_screener(&cg, Universe::All, Timeframe::Day).await.expect("screener survives partial failure");
        assert!(res.partial);
        assert_eq!(res.rows.len(), 3);
        assert!(res.rows[0].conviction_score >= res.rows[1].conviction_score);
        assert!(res.rows[1].conviction_score >= res.rows[2].conviction_score);
        assert!(res.rows[0].conviction_score >= 70);
        assert_eq!(res.rows[2].id, "broken-coin");
        assert_eq!(res.rows[2].verdict, "Wait");
        assert_eq!(res.rows[2].conviction_score, 0);
        assert_eq!(res.summary.top_solana_mover.as_ref().map(|r| r.id.as_str()), Some("solana"));

        let feed = build_feed(now_ms, Some(&res));
        let setups = feed["setups"].as_array().unwrap();
        assert!(!setups.is_empty());
        assert!(setups.iter().all(|s| s["convictionScore"].as_u64().unwrap() >= 70 || s["tapeScore"].as_u64().unwrap() >= 70));
        assert!(setups.iter().all(|s| s["id"] != "broken-coin"));
    }

    #[tokio::test]
    async fn range_or_low_margin_preserves_continuous_conviction_score_and_exposes_lean_and_atr() {
        let now_ms = et_instant(2026, 12, 5, 12, 0);
        let day = 86_400;
        let start_sec = now_ms / 1000 - 25 * day;

        let mut choppy_ohlc = Vec::new();
        for i in 0..22 {
            let dir = if i % 2 == 0 { 1.0 } else { -1.0 };
            let o = 100.0 - dir * 0.5;
            let c = 100.0 + dir * 0.5;
            choppy_ohlc.push(json!([(start_sec + i * day) * 1000, o, 102.0, 98.0, c]));
        }

        let mut r = HashMap::new();
        r.insert("/rwas/markets?order=volume_desc&per_page=50&page=1&sparkline=false".into(), ok(json!([])));
        r.insert("/coins/markets?vs_currency=usd&category=solana-ecosystem&order=volume_desc&per_page=80&sparkline=false".into(), ok(json!([])));
        r.insert(
            "/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=60&sparkline=false".into(),
            ok(json!([
                {"id": "ethereum", "symbol": "eth", "name": "Ethereum", "current_price": 3000.0, "market_cap": 3.5e11, "total_volume": 20e9, "price_change_percentage_24h": 0.4},
            ])),
        );
        r.insert(
            "/coins/ethereum?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false".into(),
            ok(json!({"id": "ethereum", "platforms": {}})),
        );
        r.insert("/coins/ethereum/ohlc?vs_currency=usd&days=180&interval=daily".into(), ok(Value::Array(choppy_ohlc)));
        r.insert("/coins/ethereum/market_chart?vs_currency=usd&days=90&interval=daily".into(), ok(spot_vols(start_sec)));

        let cg = Cg::replay(r, now_ms, ORIGIN);
        let res = build_screener(&cg, Universe::All, Timeframe::Day).await.expect("screener succeeds");
        assert_eq!(res.rows.len(), 1);
        let row = &res.rows[0];
        assert_eq!(row.side, None);
        assert_eq!(row.verdict, "Wait");
        assert!(row.tape_score > 0, "expected continuous tapeScore > 0");
        assert!(row.conviction_score > 0, "expected continuous convictionScore > 0, got 0");
        assert!(row.atr.is_some_and(|a| a > 0.0));
        assert!(matches!(row.lean, "long" | "short" | "neutral"));
    }
}
