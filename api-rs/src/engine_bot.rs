//! Engine Bot: periodically reads `GET /screener?universe=all`, selects top RWA & Solana
//! setups, seals canonical `247macro:v2` Memo transactions on Solana devnet, and submits
//! them to `POST /calls` so `Ranks` and `Feed` reflect live verifiable Engine performance.

use std::{collections::HashSet, time::Duration};

use jiff::{SignedDuration, Timestamp};
use serde_json::{Map, Value, json};

use crate::{
    canon, env, snapshots, social,
    solana::{self, Keypair, Rpc},
};

const DEFAULT_API_BASE: &str = "https://api-production-e29f050e.up.railway.app";
const DEFAULT_SOCIAL_BASE: &str = "https://social-production-b7aab98f.up.railway.app";
const DEFAULT_HORIZON: &str = "1h";
const DEFAULT_MAX_PER_CYCLE: usize = 4;
const DEFAULT_INTERVAL_SECS: u64 = 1800;
const MIN_BAND_PCT: f64 = 0.0035;
const MAX_BAND_PCT: f64 = 0.25;
const MIN_BALANCE_LAMPORTS: u64 = 50_000;

/// The timeframe the engine must read to take a call of the given horizon.
/// A call is judged at its expiry, so the signal has to come from a tape of comparable scale.
pub fn decision_tf(horizon: &str) -> &'static str {
    match horizon {
        "15m" => "15m",
        "1h" => "1h",
        "4h" => "4h",
        _ => "1d",
    }
}

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub api_base: String,
    pub social_base: String,
    pub horizon: String,
    pub max_per_cycle: usize,
    pub interval_secs: u64,
}

impl EngineConfig {
    pub fn from_env() -> Result<Self, String> {
        let api_base = env::var("ENGINE_API_URL")
            .or_else(|| env::var("API_BASE_URL"))
            .unwrap_or_else(|| DEFAULT_API_BASE.to_string())
            .trim_end_matches('/')
            .to_string();
        let social_base = env::var("ENGINE_SOCIAL_URL")
            .or_else(|| env::var("SOCIAL_BASE_URL"))
            .unwrap_or_else(|| DEFAULT_SOCIAL_BASE.to_string())
            .trim_end_matches('/')
            .to_string();
        let horizon = env::var("ENGINE_HORIZON").unwrap_or_else(|| DEFAULT_HORIZON.to_string());
        if social::horizon_secs(&horizon).is_none() {
            return Err(format!("invalid ENGINE_HORIZON: {horizon}"));
        }
        let max_per_cycle = env::var("ENGINE_MAX_PER_CYCLE")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(DEFAULT_MAX_PER_CYCLE)
            .clamp(1, 10);
        let interval_secs = env::var("ENGINE_INTERVAL_SECS")
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(DEFAULT_INTERVAL_SECS)
            .clamp(60, 86_400);
        Ok(Self {
            api_base,
            social_base,
            horizon,
            max_per_cycle,
            interval_secs,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Candidate {
    pub asset: String,
    pub kind: String,
    pub universe: String,
    pub side: String,
    pub band_pct: Option<f64>,
    pub price: f64,
    pub conviction_score: u64,
    pub directional: bool,
}

/// Select top non-duplicate candidates from `/screener`, balancing RWAs and Solana/Majors.
pub fn pick_candidates(
    screener: &Value,
    open_assets: &HashSet<String>,
    max: usize,
) -> Vec<Candidate> {
    let Some(rows) = screener.get("rows").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut pool: Vec<Candidate> = rows
        .iter()
        .filter_map(|row| candidate_from_row(row, open_assets))
        .collect();
    pool.sort_by(|a, b| {
        b.directional
            .cmp(&a.directional)
            .then_with(|| b.conviction_score.cmp(&a.conviction_score))
            .then_with(|| a.asset.cmp(&b.asset))
    });

    let rwa_cap = max.div_ceil(2);
    let crypto_cap = max / 2;
    let mut picked = Vec::with_capacity(max);
    let mut used = HashSet::new();

    for cand in pool.iter().filter(|c| c.universe == "rwa").take(rwa_cap) {
        used.insert(cand.asset.clone());
        picked.push(cand.clone());
    }
    for cand in pool.iter().filter(|c| c.universe != "rwa").take(crypto_cap) {
        if used.insert(cand.asset.clone()) {
            picked.push(cand.clone());
        }
    }
    for cand in &pool {
        if picked.len() >= max {
            break;
        }
        if used.insert(cand.asset.clone()) {
            picked.push(cand.clone());
        }
    }
    picked
}

fn candidate_from_row(row: &Value, open_assets: &HashSet<String>) -> Option<Candidate> {
    let asset = row.get("id").and_then(Value::as_str)?.trim();
    if asset.is_empty() || asset.len() > 80 || open_assets.contains(asset) {
        return None;
    }
    let price = row
        .get("price")
        .and_then(Value::as_f64)
        .filter(|p| p.is_finite() && *p > 0.0)?;
    let conviction_score = row
        .get("convictionScore")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if conviction_score == 0 {
        return None;
    }
    let kind = match row.get("kind").and_then(Value::as_str) {
        Some("rwa") => "rwa".to_string(),
        _ => "crypto".to_string(),
    };
    let universe = row
        .get("universe")
        .and_then(Value::as_str)
        .unwrap_or("solana")
        .to_string();

    let raw_side = row.get("side").and_then(Value::as_str);
    let (side, band_pct, directional) = match raw_side {
        Some("long") => ("long".to_string(), None, true),
        Some("short") => ("short".to_string(), None, true),
        _ => {
            let atr = row
                .get("atr")
                .and_then(Value::as_f64)
                .filter(|a| a.is_finite() && *a > 0.0)?;
            let ratio = (atr / price).clamp(MIN_BAND_PCT, MAX_BAND_PCT);
            let rounded = ((ratio * 10_000.0).round() / 10_000.0).max(MIN_BAND_PCT);
            ("range".to_string(), Some(rounded), false)
        }
    };

    Some(Candidate {
        asset: asset.to_string(),
        kind,
        universe,
        side,
        band_pct,
        price,
        conviction_score,
        directional,
    })
}

/// Build the `247macro:v2` Memo string and unsigned `payload` object (add `"tx"` and `"v": 2` before POST).
pub fn build_call_terms(
    candidate: &Candidate,
    horizon: &str,
    nonce: &str,
    now: Timestamp,
) -> Result<(String, Map<String, Value>), String> {
    let ttl = social::horizon_secs(horizon).ok_or_else(|| format!("unsupported horizon: {horizon}"))?;
    let expires = now
        .checked_add(SignedDuration::from_secs(ttl))
        .map_err(|e| e.to_string())?;
    let mut terms = Map::new();
    terms.insert("asset".into(), json!(candidate.asset));
    terms.insert("at".into(), json!(snapshots::iso(now)));
    if let Some(band) = candidate.band_pct {
        terms.insert("bandPct".into(), json!(band));
    }
    terms.insert("engine".into(), json!(candidate.side));
    terms.insert("exp".into(), json!(now.as_second() + 300));
    terms.insert("expiresAt".into(), json!(snapshots::iso(expires)));
    terms.insert("horizon".into(), json!(horizon));
    terms.insert("kind".into(), json!(candidate.kind));
    terms.insert("nonce".into(), json!(nonce));
    terms.insert("price".into(), json!(candidate.price));
    terms.insert("side".into(), json!(candidate.side));

    let hash = canon::hash_value(&Value::Object(terms.clone()));
    let memo = format!("247macro:v2:{hash}");
    Ok((memo, terms))
}

fn new_nonce() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

async fn ensure_devnet_balance(rpc: &Rpc, pubkey: &str) -> Result<(), String> {
    let bal = rpc.balance(pubkey).await?;
    if bal >= MIN_BALANCE_LAMPORTS {
        return Ok(());
    }
    eprintln!("engine-bot: devnet balance low ({bal} lamports), requesting airdrop");
    if let Err(err) = rpc.airdrop(pubkey, 1_000_000_000).await {
        eprintln!("engine-bot: airdrop request failed ({err})");
    } else {
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    let after = rpc.balance(pubkey).await?;
    if after < 10_000 {
        return Err(format!("insufficient devnet balance ({after} lamports) for {pubkey}"));
    }
    Ok(())
}

async fn fetch_open_assets(
    http: &reqwest::Client,
    social_base: &str,
    pubkey: &str,
) -> Result<HashSet<String>, String> {
    let url = format!("{social_base}/calls?address={pubkey}&status=open&limit=200");
    let resp = http
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("failed to query social open calls: {}", e.without_url()))?;
    if !resp.status().is_success() {
        return Err(format!("social open calls returned {}", resp.status()));
    }
    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    let open = body
        .get("calls")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|c| c.get("asset").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    Ok(open)
}

pub async fn run_cycle(kp: &Keypair, rpc: &Rpc, cfg: &EngineConfig) -> Result<usize, String> {
    let pubkey = kp.pubkey();
    ensure_devnet_balance(rpc, &pubkey).await?;

    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;

    let screener_url = format!("{}/screener?universe=all&tf={}", cfg.api_base, decision_tf(&cfg.horizon));
    let screener_resp = http
        .get(&screener_url)
        .send()
        .await
        .map_err(|e| format!("failed to fetch screener: {}", e.without_url()))?;
    if !screener_resp.status().is_success() {
        return Err(format!("screener returned {}", screener_resp.status()));
    }
    let screener: Value = screener_resp.json().await.map_err(|e| e.to_string())?;

    let open_assets = fetch_open_assets(&http, &cfg.social_base, &pubkey).await?;
    let candidates = pick_candidates(&screener, &open_assets, cfg.max_per_cycle);
    if candidates.is_empty() {
        println!("engine-bot: no new candidates (open={})", open_assets.len());
        return Ok(0);
    }

    let mut sealed = 0usize;
    for (idx, cand) in candidates.iter().enumerate() {
        if idx > 0 {
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        let nonce = new_nonce()?;
        let now = Timestamp::now();
        let (memo, mut payload) = build_call_terms(cand, &cfg.horizon, &nonce, now)?;
        let blockhash = match rpc.latest_blockhash().await {
            Ok(bh) => bh,
            Err(err) => {
                eprintln!("engine-bot: blockhash failed for {}: {err}", cand.asset);
                continue;
            }
        };
        let tx_bytes = solana::memo_transaction(kp, blockhash, &memo);
        let tx_sig = match rpc.send(&tx_bytes).await {
            Ok(sig) => sig,
            Err(err) => {
                eprintln!("engine-bot: send failed for {}: {err}", cand.asset);
                continue;
            }
        };
        if let Err(err) = rpc.confirm(&tx_sig, Duration::from_secs(45)).await {
            eprintln!("engine-bot: confirm failed for {} ({tx_sig}): {err}", cand.asset);
            continue;
        }
        payload.insert("tx".into(), json!(tx_sig));
        payload.insert("v".into(), json!(2));
        let post_url = format!("{}/calls", cfg.social_base);
        let req_body = json!({
            "address": pubkey,
            "payload": Value::Object(payload),
        });
        match http.post(&post_url).json(&req_body).send().await {
            Ok(resp) if resp.status().is_success() => {
                let body: Value = resp.json().await.unwrap_or(Value::Null);
                let id = body["call"]["id"].as_str().unwrap_or("?");
                println!(
                    "engine-bot: sealed {} {} ({}) tx={} id={}",
                    cand.asset, cand.side, cfg.horizon, tx_sig, id
                );
                sealed += 1;
            }
            Ok(resp) => {
                let status = resp.status();
                let txt = resp.text().await.unwrap_or_default();
                eprintln!("engine-bot: social rejected {} ({status}): {txt}", cand.asset);
            }
            Err(err) => {
                eprintln!("engine-bot: post failed for {}: {}", cand.asset, err.without_url());
            }
        }
    }
    Ok(sealed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_balanced_rwa_and_crypto_candidates_and_skips_open_or_zero() {
        let screener = json!({
            "rows": [
                { "id": "bitcoin", "kind": "crypto", "universe": "majors", "side": "long", "price": 90000.0, "convictionScore": 78, "atr": 1200.0 },
                { "id": "solana", "kind": "crypto", "universe": "solana", "side": "short", "price": 180.0, "convictionScore": 72, "atr": 5.0 },
                { "id": "nvidia-2", "kind": "rwa", "universe": "rwa", "side": null, "price": 130.0, "convictionScore": 55, "atr": 1.3 },
                { "id": "tesla-2", "kind": "rwa", "universe": "rwa", "side": "long", "price": 350.0, "convictionScore": 68, "atr": 7.0 },
                { "id": "dead-coin", "kind": "crypto", "universe": "solana", "side": null, "price": 1.0, "convictionScore": 0, "atr": 0.1 },
                { "id": "already-open", "kind": "rwa", "universe": "rwa", "side": "long", "price": 50.0, "convictionScore": 90, "atr": 1.0 }
            ]
        });
        let open = HashSet::from(["already-open".to_string()]);
        let picked = pick_candidates(&screener, &open, 4);
        assert_eq!(picked.len(), 4);
        let assets: Vec<&str> = picked.iter().map(|c| c.asset.as_str()).collect();
        assert!(assets.contains(&"tesla-2"));
        assert!(assets.contains(&"nvidia-2"));
        assert!(assets.contains(&"bitcoin"));
        assert!(assets.contains(&"solana"));
        assert!(!assets.contains(&"dead-coin"));
        assert!(!assets.contains(&"already-open"));

        let nvda = picked.iter().find(|c| c.asset == "nvidia-2").unwrap();
        assert_eq!(nvda.side, "range");
        assert_eq!(nvda.band_pct, Some(0.01));
    }

    #[test]
    fn build_call_terms_creates_v2_memo_matching_canonical_hash() {
        let now: Timestamp = "2026-12-05T18:00:00Z".parse().unwrap();
        let cand = Candidate {
            asset: "nvidia-2".into(),
            kind: "rwa".into(),
            universe: "rwa".into(),
            side: "range".into(),
            band_pct: Some(0.01),
            price: 130.0,
            conviction_score: 55,
            directional: false,
        };
        let (memo, payload) = build_call_terms(&cand, "15m", "0123456789abcdef0123456789abcdef", now).unwrap();
        assert!(memo.starts_with("247macro:v2:"));
        assert_eq!(payload["expiresAt"], "2026-12-05T18:15:00.000Z");
        assert_eq!(payload["bandPct"], json!(0.01));
        assert_eq!(payload["engine"], "range");
        assert_eq!(memo, format!("247macro:v2:{}", canon::hash_value(&Value::Object(payload))));
    }

    #[tokio::test]
    async fn run_cycle_end_to_end_with_mock_rpc_screener_and_social() {
        use std::sync::{Arc, Mutex};
        use axum::{Json, Router, extract::State, routing::{get, post}};

        #[derive(Default)]
        struct Seen {
            posted: Mutex<Vec<Value>>,
        }

        let seen = Arc::new(Seen::default());
        let kp = Keypair::from_json(&serde_json::to_string(&{
            let sk = ed25519_dalek::SigningKey::from_bytes(&[5u8; 32]);
            let mut b = vec![5u8; 32];
            b.extend_from_slice(&sk.verifying_key().to_bytes());
            b
        }).unwrap()).unwrap();
        let expected_sig = bs58::encode([9u8; 64]).into_string();
        let blockhash = bs58::encode([4u8; 32]).into_string();

        let app = Router::new()
            .route("/screener", get(|| async {
                Json(json!({
                    "rows": [
                        { "id": "nvidia-2", "kind": "rwa", "universe": "rwa", "side": "long", "price": 132.5, "convictionScore": 74, "atr": 1.2 },
                        { "id": "solana", "kind": "crypto", "universe": "solana", "side": null, "price": 180.0, "convictionScore": 52, "atr": 1.8 }
                    ]
                }))
            }))
            .route("/calls", get(|| async {
                Json(json!({ "calls": [] }))
            }).post({
                let sig_copy = expected_sig.clone();
                move |State(state): State<Arc<Seen>>, Json(body): Json<Value>| {
                    let sig_copy = sig_copy.clone();
                    async move {
                        assert_eq!(body["payload"]["v"], json!(2));
                        assert_eq!(body["payload"]["horizon"], "15m");
                        assert_eq!(body["payload"]["tx"], sig_copy);
                        state.posted.lock().unwrap().push(body);
                        (axum::http::StatusCode::CREATED, Json(json!({ "call": { "id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } })))
                    }
                }
            }))
            .route("/rpc", post({
                let sig_copy = expected_sig.clone();
                let bh = blockhash.clone();
                move |Json(req): Json<Value>| {
                    let sig_copy = sig_copy.clone();
                    let bh = bh.clone();
                    async move {
                        let method = req["method"].as_str().unwrap_or("");
                        let result = match method {
                            "getBalance" => json!({ "value": 1_000_000_000_u64 }),
                            "getLatestBlockhash" => json!({ "value": { "blockhash": bh } }),
                            "sendTransaction" => json!(sig_copy),
                            "getSignatureStatuses" => json!({ "value": [{ "confirmationStatus": "confirmed", "err": null, "slot": 1 }] }),
                            _ => json!(null),
                        };
                        Json(json!({ "jsonrpc": "2.0", "id": 1, "result": result }))
                    }
                }
            }))
            .with_state(seen.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let base = format!("http://{addr}");
        let rpc = Rpc::new(&format!("{base}/rpc"));
        let cfg = EngineConfig {
            api_base: base.clone(),
            social_base: base,
            horizon: "15m".into(),
            max_per_cycle: 2,
            interval_secs: 60,
        };
        let count = run_cycle(&kp, &rpc, &cfg).await.unwrap();
        assert_eq!(count, 2);
        let posted = seen.posted.lock().unwrap();
        assert_eq!(posted.len(), 2);
        task.abort();
    }

    #[test]
    fn the_decision_timeframe_matches_the_call_horizon() {
        assert_eq!(decision_tf("15m"), "15m");
        assert_eq!(decision_tf("1h"), "1h");
        assert_eq!(decision_tf("4h"), "4h");
        assert_eq!(decision_tf("24h"), "1d");
    }
}
