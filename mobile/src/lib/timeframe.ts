/** Timeframes the screener and the tape both accept. `1d` is the default read. */
export const MARKET_TFS = ['15m', '1h', '4h', '1d'] as const

export type MarketTf = (typeof MARKET_TFS)[number]

export function isMarketTf(value: string): value is MarketTf {
  return (MARKET_TFS as readonly string[]).includes(value)
}

/** A paper call expires on the clock that matches the tape it was read from. */
export function horizonForMarketTf(tf: MarketTf): '15m' | '1h' | '4h' | '24h' {
  if (tf === '1d') return '24h'
  return tf
}

export function marketTfForHorizon(horizon: '15m' | '1h' | '4h' | '24h'): MarketTf {
  if (horizon === '24h') return '1d'
  return horizon
}
