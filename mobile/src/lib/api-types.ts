// Response shapes of api-rs (GET /screener, /tape, /weekend). Mirrors web/src/lib/api.ts, crypto.ts and data.ts.

export type Side = 'long' | 'short'
export type TapeTimeframe = '15m' | '1h' | '4h' | '1d' | '1w' | '1M'

export type Factors = {
  manipulation: number
  structure: number
  zone: number
  poi: number
  volume: number
}

export type PaintBox = {
  t: number
  kind: string
  side: string
  top: number
  bottom: number
}

export type PaintBand = {
  high: number
  low: number
  eq: number
}

export type Paint = {
  marks: { t: number; kind: string; side: string; price: number; score: number | null }[]
  boxes: PaintBox[]
  band: PaintBand | null
  shadow?: { label: string; points: { bars: number; price: number; up: number; down: number }[]; note: string }
}

export type ConvictionSummary = {
  score: number
  side: Side | null
  label: string
  tapeComponent: number
  contextComponent: number
  sentimentComponent: number
}

export type Universe = 'all' | 'rwa' | 'solana' | 'majors'

export type RowSource = 'coingecko-onchain' | 'coingecko-spot' | 'coingecko-rwa-proxy' | 'unavailable'

export type ScreenerRow = {
  id: string
  ticker: string
  name: string
  assetType: 'RWA' | 'Solana' | 'Major'
  universe: Exclude<Universe, 'all'>
  kind: 'Stock' | 'ETF' | 'Commodity' | 'Crypto'
  image: string | null
  coinId: string | null
  poolAddress: string | null
  source: RowSource
  price: number | null
  gapOrChangePct: number | null
  gapPct: number | null
  change24h: number | null
  side: Side | null
  lean?: 'long' | 'short' | 'neutral'
  verdict: 'Long' | 'Short' | 'Wait'
  convictionLabel: string
  tapeScore: number
  convictionScore: number
  conviction: ConvictionSummary
  factors: Factors
  entry: number | null
  level: number | null
  atr?: number | null
  liquidityUsd: number | null
  volume24h: number | null
  marketCap: number | null
  risk: string
}

export type ScreenerResponse = {
  source: string
  universe: Universe
  fetchedAt: string
  partial: boolean
  summary: {
    topSetup: ScreenerRow | null
    largestRwaDislocation: ScreenerRow | null
    topSolanaMover: ScreenerRow | null
  }
  rows: ScreenerRow[]
}

export type TapeReading = {
  side: Side | null
  lean?: 'long' | 'short' | 'neutral'
  score: number
  factors: Factors
  line: string
  risk: string
  entry: number | null
  level: number | null
  target?: number | null
  rr?: number | null
  atr?: number | null
  candleTime: number | null
  paint?: Paint
}

export type EngineV2Gate = {
  id: string
  label: string
  passed: boolean
  detail: string
}

export type EngineV2TradePlan = {
  side: Side
  entryZoneLow: number
  entryZoneHigh: number
  entry: number
  stop: number
  tp1: number
  tp1Label: string
  tp2: number | null
  tp2Label: string | null
  rr: number
  rrTp2: number | null
  counterTrend: boolean
}

export type EngineV2Wyckoff = {
  active: boolean
  schematic: 'accumulation' | 'distribution' | 're_accumulation' | 're_distribution'
  phase: 'A' | 'B' | 'C' | 'D' | 'E'
  rangeHigh: number
  rangeLow: number
  rangeBars: number
  volumeConfirmed: boolean
  effortResult: number | null
  causeTarget: number
  note: string
}

export type EngineV2Reading = {
  version: 'v2'
  state: 'idle' | 'liquidity_taken' | 'displacement_confirmed' | 'awaiting_retest' | 'in_zone' | 'triggered' | 'blocked'
  grade: 'A' | 'B' | 'WAIT'
  side: Side | null
  lean: 'long' | 'short' | 'neutral'
  qualityScore: number
  narrative: string
  guardrail: string | null
  atr: number | null
  candleTime: number | null
  htfBias: { tf: string; trend: 'bull' | 'bear' | 'range' } | null
  plan: EngineV2TradePlan | null
  gates: EngineV2Gate[]
  liquidity: {
    killzone: 'asia' | 'london' | 'ny_open' | 'ny_session' | 'off_hours'
    pdh: number | null
    pdl: number | null
  }
  wyckoff: EngineV2Wyckoff | null
}

export type TapeBody = {
  address: string
  label: string
  source: 'coingecko-onchain' | 'coingecko-spot' | 'coingecko-rwa-proxy'
  tf: TapeTimeframe
  step: number
  barSeconds?: number
  volumeQuality?: 'bar' | 'unavailable'
  note: string
  candles: { t: number; o: number; h: number; l: number; c: number; v: number }[]
  reading: TapeReading
  paint?: Paint
  engineV2?: EngineV2Reading | null
}

export type SafetyGrade = 'A' | 'B' | 'C' | 'D' | 'F'

export type TokenCheckResponse = {
  mint: string
  assetId: string
  coinId: string | null
  found: boolean
  symbol: string | null
  name: string | null
  image: string | null
  priceUsd: number | null
  priceChange24h: number | null
  fdvUsd: number | null
  marketCapUsd: number | null
  volume24hUsd: number | null
  liquidityUsd: number | null
  poolAddress: string | null
  poolPair: string | null
  poolCreatedAt: string | null
  poolAgeHours: number | null
  buys24h: number | null
  sells24h: number | null
  buyers24h: number | null
  sellers24h: number | null
  holderCount: number | null
  top10HolderPct: number | null
  gtScore: number | null
  mintAuthorityActive: boolean | null
  freezeAuthorityActive: boolean | null
  isHoneypot: boolean | null
  grade: SafetyGrade
  safetyScore: number
  highRisk: boolean
  reasons: string[]
  fetchedAt: string
  source: 'coingecko-onchain'
}

export type CatalogSearchCoin = {
  id: string
  ticker: string
  name: string
  image: string | null
  price: number | null
  change: number | null
  category: string
  marketCap: number | null
  volume24h: number | null
  change24h: number | null
}

export type CatalogSearchResponse = {
  query: string
  stocks: { id: string; ticker: string; name: string; kind: string; image: string | null }[]
  cryptos: CatalogSearchCoin[]
}

export type NewsHeadline = {
  title: string
  url: string
  source: string
  postedAt: string
  /** Present when CoinGecko sent an https image. */
  image?: string
  /** Present when CoinGecko sent a byline. */
  author?: string
}

export type NewsMood = {
  verdict: 'fomo' | 'fud' | 'neutral'
  index: number
  words: string[]
  up: number
  down: number
  total: number
}

export type NewsResponse = {
  headlines: NewsHeadline[]
  mood: NewsMood
}

export type SessionAsset = {
  id: string
  ticker: string
  name: string
  kind: 'Stock' | 'ETF' | 'Commodity'
  solanaMint: string | null
  sessionClose: number | null
  closeAt: string | null
  priceNow: number | null
  gap: number | null
  pool?: {
    address: string | null
    reserveUsd: number | null
    reserveAtClose: number | null
    liquidityRatio: number | null
  }
  trades?: {
    offHours: number | null
    session: number | null
    partial: boolean
  }
  issuers?: { name: string; price: number; parity: number }[]
  paritySpan: number | null
  image: string | null
  coinId?: string | null
}

/** `GET /weekend?ids=`: the live session desk (or the signed weekend file, which carries the same assets). */
export type SessionDeskResponse = {
  source: string
  fetchedAt: string
  closeAt?: string | null
  assets?: SessionAsset[]
}
