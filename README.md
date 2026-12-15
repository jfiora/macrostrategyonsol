# MacroStrategy

> **24/7 Wall Street & Solana Conviction Desk — Native Android App for Solana Seeker**  
> *Verify the noise. Seal the thesis. Zero deletes.*

MacroStrategy is a native Android application built for **Solana Mobile Seeker** (`Expo` + `React Native` + `Mobile Wallet Adapter`) backed by a single stateless Rust API (`api-rs`) that keeps the CoinGecko API key strictly server-side.

Every visible figure comes from a real CoinGecko API field. Missing data is rendered as `—`, never `0`. Off-hours tokenized equity prints are explicitly labeled as proxies. Attribution is shown across every data screen and exported share card: **`Data by CoinGecko API`**.

---

## Track Deliverables & What Was Built (Dec 1 – Dec 15, 2026)

- **Track:** *Long Tail: Seeker Mobile Apps with CoinGecko Data* (CoinGecko API × Superteam × Solana Mobile)
- **Before Dec 1, 2026:** The Rust backend (`api-rs/`), desktop prototype (`web/`), snapshot recorder, and devnet Weekend Oracle (`oracle`).
- **Built from Dec 1 – Dec 15, 2026 (Hackathon Scope):**
  - The native Android Seeker app in [`mobile/`](mobile/) scaffolded from `npx solana-mobile@latest create` (`expo-kit-wallet`).
  - **Operational Brain (3-tab native UX):**
    1. **`Tape`** — 24/7 RWA Weekend Gap monitor (tokenized stocks, ETFs, and gold vs. Friday 16:00 ET NYSE close), live Solana Screener, universal CoinGecko search, and **native Camera QR Scanner + 3-Second SPL Safety Grade (`A–F`)**.
    2. **`Brief`** — Gesture-driven obsidian-crimson swipe deck (horizontal swipe between assets, vertical swipe up for the full-screen multi-timeframe SMC/Wyckoff dossier and CoinGecko news wire).
    3. **`Calls`** — Serverless on-chain receipt ledger stored locally in MMKV: seal **Long**, **Short**, or **Wait (Range)** calls on any timeframe (`15m`, `1h`, `4h`, `24h`) via a **single MWA Memo v2 transaction on Solana Devnet**, auto-resolve against live CoinGecko prices at expiry with animated haptic stamp (`VerdictStamp`), and **share Form 8-K proof cards (PNG + scannable Explorer QR) directly to X**.
  - **Real Execution Escape Hatch:** Direct **Trade on Jupiter** link on asset detail screens for real spot swaps outside the app (with clear mainnet disclaimer; MacroStrategy itself remains devnet-only and non-custodial).
  - **Zero-Database Free Production Stack:** Stateless Rust `api` binary (`api-rs/Dockerfile` + [`render.yaml`](render.yaml)) deployable for $0 on Render, Hugging Face Spaces, or Google Cloud Run.
  - **Solana dApp Store Ready:** Icon, feature banner, preview screenshots ([`mobile/assets/dapp-store/`](mobile/assets/dapp-store/)), `.skr` domain reverse resolution, and verified HTTPS-only release APK preflight.

---

## Visual Preview

| 1. Tape & Weekend Gaps | 2. Operational Brief | 3. 3s Check & Seal | 4. Share Card to X |
| :---: | :---: | :---: | :---: |
| ![Tape](mobile/assets/dapp-store/previews/preview-01-tape.png) | ![Brief](mobile/assets/dapp-store/previews/preview-02-brief.png) | ![Check and Call](mobile/assets/dapp-store/previews/preview-03-check-and-call.png) | ![Share Card](mobile/assets/dapp-store/previews/preview-04-share-card.png) |

---

## Installable Release APK & Demo

- **Website:** https://macrostrategyapp.com
- **Live Read-Only API (Render):** https://macrostrategy-api.onrender.com/health
- **Release APK (`v1.0.0`):** Download from [GitHub Releases](https://github.com/jfiora/macrostrategyonsol/releases/latest) *(built via `./scripts/release-apk.sh` against `https://macrostrategy-api.onrender.com`; contains zero API keys)*.
- **Demo Video (≤ 3 min):** *Add YouTube / Loom / X link once recorded.*

---

## How CoinGecko API Is Used

The CoinGecko API key (`x-cg-pro-api-key` or `x-cg-demo-api-key`, selected via `COINGECKO_API_PLAN`) lives **exclusively inside `api-rs`**. It is never placed in URLs, never bundled into the APK, and never exposed to the client.

| Surface | CoinGecko API Endpoints (via `api-rs`) | Purpose |
|---|---|---|
| **24/7 Tokenized RWAs** | `GET /rwas/markets`, `GET /rwas/{id}?tokens=true`, `GET /rwas/{id}/market_chart` | Tokenized stocks/ETFs/gold vs. NYSE close, multi-issuer parity spreads, off-hours `tokenized_prices` proxy series. |
| **Solana Onchain Long-Tail** | `GET /onchain/networks/solana/tokens/{mint}`, `.../pools`, `.../trades`, `.../info`, `.../top_holders`, `.../pools/{pool}/ohlcv/{minute\|hour\|day}` | **3-Second Safety Grade (`A–F`)** for any scanned/pasted SPL mint, real USD pool liquidity, buy/sell flow, and multi-timeframe closed candles (`15m`, `1h`, `4h`, `1d`). |
| **Universal Discovery & Spot** | `GET /coins/markets`, `GET /coins/{id}`, `GET /coins/{id}/ohlc`, `GET /search` | Solana ecosystem & global majors screener, universal long-tail catalog search, and spot OHLC fallback. |
| **Catalysts & News** | `GET /news`, `GET /insights` | Live headlines and market mood in the Brief dossier and Live Setups feed. |

- **Caching & Speed:** `api-rs` pre-warms `/screener` and `/weekend` at boot and serves them stale-while-revalidate from memory.
- **Public Surface:** Read-only (`GET`/`HEAD` only; all other HTTP methods return `405`).
- **Attribution:** `Data by CoinGecko API` and `Not financial advice. Market data for informational verification only.` on data screens and exported share cards.

---

## How Solana Mobile Is Used

- **Official Scaffold:** Created with `npx solana-mobile@latest create` (`expo-kit-wallet`). Runs as a native Android build (`expo run:android` / release APK — not Expo Go or a WebView).
- **Mobile Wallet Adapter (MWA):** Uses `@wallet-ui/react-native-kit` + `@solana/kit` + `@solana-program/memo`. Works with **Seeker Seed Vault**, Phantom, Solflare, and Fake Wallet on Android emulators.
- **1-Signature Onchain Memo v2 Proof (Devnet):**
  - Canonical call terms `{asset, at, expiresAt, horizon, price, side, bandPct?, nonce, exp, kind, engine}` are SHA-256 hashed into `247macro:v2:<sha256>`.
  - A single MWA approval signs and sends a Memo transaction (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) on **Solana Devnet**. No funds move (only the devnet memo fee; an in-app **Devnet SOL Faucet** button is built into the wallet modal and call card for fresh wallets).
  - Every receipt embeds a **real scannable QR code** and deep link to Solana Explorer (`?cluster=devnet`) plus 1-tap **Share PNG** and **Post on X**.
- **Native Hardware & Seeker Polish:**
  - **Camera QR Scanner (`expo-camera`)** with torch toggle and haptic detection parsing raw base58 mints, `solana:` URIs, and Jupiter/DexScreener/Birdeye/Pump links.
  - **`.skr` Domain Resolution** via `@solana-mobile/skr-domain` in the wallet header and modal.
  - **Tactile Haptics & Local Notifications** (`expo-haptics`, `expo-notifications`) on scans, seals, expiries, and verdict stamps.

---

## Setup & Deployment

### 1. Environment Variables (No Real Keys Committed)

Copy the example files before running locally:

```bash
cp .env.example .env
cp mobile/.env.example mobile/.env
```

- Root [`.env.example`](.env.example): `COINGECKO_API_KEY`, `COINGECKO_API_PLAN` (`pro` or `demo`).
- Mobile [`mobile/.env.example`](mobile/.env.example): `EXPO_PUBLIC_API_URL` (public HTTPS URL of `api-rs`, never a CoinGecko key).

### 2. Free Production Deploy of `api-rs` (Render Blueprint)

The mobile app only requires the single stateless Rust `api` binary. [`render.yaml`](render.yaml) configures a $0 Docker Web Service on Render using [`api-rs/Dockerfile.api`](api-rs/Dockerfile.api) (single-binary release build without LTO to fit free-tier build memory):

1. Connect this repository in Render (**New + → Blueprint** or **Web Service → Docker** with Root Directory `api-rs` and Dockerfile Path `./Dockerfile.api`).
2. Set `COINGECKO_API_KEY` and `COINGECKO_API_PLAN` (`pro` or `demo`) in Render Environment Variables.
3. Point a free 10-minute cron ping (e.g. `cron-job.org`) at `GET https://<your-service>.onrender.com/health` to keep the in-memory screener warm.

### 3. Run Locally (Android Emulator + Local `api-rs`)

```bash
# Start stateless Rust API on http://127.0.0.1:8787
docker compose up -d --build api

# Check Android toolchain and launch emulator + dev client
./run-mobile.sh --check
./run-mobile.sh --local
```

### 4. Build the Release APK

`scripts/release-apk.sh` enforces HTTPS-only public origins (rejecting `localhost`, LAN IPs, emulator loopback, and query strings):

```bash
EXPO_PUBLIC_API_URL="https://<your-api-host>" ./scripts/release-apk.sh
```

The signed/unsigned Android release APK is generated under `mobile/android/app/build/outputs/apk/release/`.

---

## Verification & Security

```bash
# Rust backend tests
cd api-rs && cargo test --locked

# Mobile typecheck, lint, unit tests & audit
cd mobile && npm ci && npm run typecheck && npm run lint:check && npm test && npm audit

# Release URL preflight tests
node --test scripts/release-urls.test.mjs
```

- Zero secrets in git or the APK bundle.
- Solana transactions in-app are **devnet only** (paper calls); external Jupiter link clearly warns that real swaps happen outside the app on mainnet.
