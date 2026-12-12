// ±1σ range from the same model as `build_shadow` in api-rs/src/analytics.rs.
// Last 20 closes, sample standard deviation of log returns, then √time.
// A missing or flat series returns null. This is historical vol, not a forecast.

export const SHADOW_HORIZONS = [
  { tf: '15m', seconds: 15 * 60 },
  { tf: '1h', seconds: 60 * 60 },
  { tf: '4h', seconds: 4 * 60 * 60 },
  { tf: '1d', seconds: 24 * 60 * 60 },
] as const

export type ShadowTf = (typeof SHADOW_HORIZONS)[number]['tf']

export type ShadowHorizon = {
  tf: ShadowTf
  seconds: number
  price: number
  /** Distance from the last close to the +1σ edge. */
  up: number
  /** Distance to the −1σ edge. Capped so the lower price stays above 1% of the close. */
  down: number
  pct: number
}

const WINDOW = 20

export function barSigma(closes: number[]): { sigma: number; price: number } | null {
  const window = closes.filter((c) => Number.isFinite(c) && c > 0).slice(-WINDOW)
  if (window.length < WINDOW) return null
  const returns: number[] = []
  for (let i = 1; i < window.length; i++) {
    const prev = window[i - 1]
    const next = window[i]
    if (prev > 0 && next > 0) returns.push(Math.log(next / prev))
  }
  if (returns.length < 2) return null
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1)
  const sigma = Math.sqrt(variance)
  if (!Number.isFinite(sigma) || sigma < 0) return null
  return { sigma, price: window[window.length - 1] }
}

function horizonsFromBar(price: number, sigma: number, barSeconds: number): ShadowHorizon[] {
  return SHADOW_HORIZONS.map((horizon) => {
    const bars = horizon.seconds / barSeconds
    const band = price * sigma * Math.sqrt(bars)
    return {
      tf: horizon.tf,
      seconds: horizon.seconds,
      price,
      up: band,
      down: Math.min(band, price * 0.99),
      pct: (band / price) * 100,
    }
  })
}

/** Four horizons from closed closes. `barSeconds` is the real width of one close in that series. */
export function shadowHorizons(closes: number[], barSeconds: number): ShadowHorizon[] | null {
  if (!(barSeconds > 0) || !Number.isFinite(barSeconds)) return null
  const stats = barSigma(closes)
  if (!stats || stats.sigma === 0) return null
  return horizonsFromBar(stats.price, stats.sigma, barSeconds)
}

/**
 * Scale the API's one-bar shadow (`paint.shadow.points` where `bars === 1`) onto 15m, 1h, 4h and 1d.
 * `oneBarBand` is the +1σ distance of a single bar of `barSeconds`.
 */
export function shadowHorizonsFromBand(price: number, oneBarBand: number, barSeconds: number): ShadowHorizon[] | null {
  if (!(price > 0) || !(oneBarBand > 0) || !(barSeconds > 0)) return null
  if (!Number.isFinite(price) || !Number.isFinite(oneBarBand) || !Number.isFinite(barSeconds)) return null
  return horizonsFromBar(price, oneBarBand / price, barSeconds)
}

export function shadowPctText(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return ''
  const digits = pct < 0.1 ? 2 : pct < 10 ? 1 : 0
  return `±${pct.toFixed(digits)}%`
}

export type ShadowStance = 'BULLISH' | 'BEARISH' | 'WAIT'

export type ShadowCandle = { h: number; l: number; c: number }

export type ShadowEstimate = {
  target: number | null
  /** The ±1σ edge in the setup direction. A structural tape target keeps this false. */
  targetFromShadow: boolean
  rr: number | null
  /** 14-bar average range for the selected horizon. Scaled by √time when the candles are wider. */
  atr: number | null
  /** Unscaled 14-bar range of `candles`. */
  atrBar: number | null
  atrScaled: boolean
}

/** Wilder ATR(14), same seeding as `atr_series` in api-rs. Null until 15 bars exist. */
export function atr14(candles: ShadowCandle[]): number | null {
  const bars = candles.filter(
    (candle) =>
      Number.isFinite(candle.h) &&
      Number.isFinite(candle.l) &&
      Number.isFinite(candle.c) &&
      candle.h > 0 &&
      candle.l > 0 &&
      candle.c > 0 &&
      candle.h >= candle.l,
  )
  const period = 14
  if (bars.length < period + 1) return null
  const tr = [Math.max(0, bars[0].h - bars[0].l)]
  for (let i = 1; i < bars.length; i++) {
    const hl = Math.max(0, bars[i].h - bars[i].l)
    const hc = Math.abs(bars[i].h - bars[i - 1].c)
    const lc = Math.abs(bars[i].l - bars[i - 1].c)
    tr.push(Math.max(hl, hc, lc))
  }
  let prev = tr.slice(0, period).reduce((sum, value) => sum + value, 0) / period
  for (let i = period; i < tr.length; i++) prev = (prev * (period - 1) + tr[i]) / period
  if (!Number.isFinite(prev) || prev <= 0) return null
  return prev
}

function positive(n: number | null | undefined): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0
}

function rewardRisk(
  stance: ShadowStance,
  entry: number | null,
  level: number | null,
  target: number | null,
): number | null {
  if (stance === 'WAIT' || entry == null || level == null || target == null) return null
  if (!Number.isFinite(entry) || !Number.isFinite(level) || !Number.isFinite(target)) return null
  const risk = Math.abs(entry - level)
  if (!(risk > 1e-12)) return null
  const reward = stance === 'BULLISH' ? target - entry : entry - target
  const levelOk = stance === 'BULLISH' ? level < entry : level > entry
  if (!levelOk || !(reward > 0)) return null
  return reward / risk
}

/**
 * Target, reward/risk and ATR for one horizon.
 * A structural tape target on the setup side wins. Otherwise the target is the ±1σ edge.
 * ATR is Wilder 14. It is scaled by √time only when the candles belong to a wider bar.
 */
export function shadowEstimate(input: {
  stance: ShadowStance
  entry: number | null
  level: number | null
  tapeTarget: number | null
  tapeRr: number | null
  tapeAtr: number | null
  horizon: { price: number; up: number; down: number } | null
  candles: ShadowCandle[]
  barSeconds: number
  horizonSeconds: number
  sameBar: boolean
}): ShadowEstimate {
  const computed = atr14(input.candles)
  const tapeAtr = positive(input.tapeAtr) ? input.tapeAtr : null
  const atrBar = input.sameBar && tapeAtr ? tapeAtr : (computed ?? tapeAtr)
  let atr = atrBar
  let atrScaled = false
  if (
    atrBar &&
    !input.sameBar &&
    input.barSeconds > 0 &&
    input.horizonSeconds > 0 &&
    input.horizonSeconds !== input.barSeconds
  ) {
    atr = atrBar * Math.sqrt(input.horizonSeconds / input.barSeconds)
    atrScaled = Number.isFinite(atr) && atr > 0
    if (!atrScaled) atr = null
  }

  const entry = positive(input.entry) ? input.entry : positive(input.horizon?.price) ? input.horizon.price : null
  const tapeTarget = positive(input.tapeTarget) ? input.tapeTarget : null
  const structural =
    input.stance !== 'WAIT' &&
    tapeTarget != null &&
    (entry == null || (input.stance === 'BULLISH' ? tapeTarget > entry : tapeTarget < entry))

  if (structural && tapeTarget != null) {
    const tapeRr =
      typeof input.tapeRr === 'number' && Number.isFinite(input.tapeRr) && input.tapeRr > 0 ? input.tapeRr : null
    return {
      atr,
      atrBar,
      atrScaled,
      rr: tapeRr ?? rewardRisk(input.stance, entry, input.level, tapeTarget),
      target: tapeTarget,
      targetFromShadow: false,
    }
  }

  if (input.stance === 'WAIT' || !input.horizon || entry == null) {
    return { atr, atrBar, atrScaled, rr: null, target: null, targetFromShadow: false }
  }

  const distance = input.stance === 'BULLISH' ? input.horizon.up : input.horizon.down
  if (!(distance > 0) || !Number.isFinite(distance)) {
    return { atr, atrBar, atrScaled, rr: null, target: null, targetFromShadow: false }
  }
  const raw = input.stance === 'BULLISH' ? entry + distance : entry - distance
  const target = Math.max(entry * 0.01, raw)
  const onSide = input.stance === 'BULLISH' ? target > entry : target < entry
  return {
    atr,
    atrBar,
    atrScaled,
    rr: onSide ? rewardRisk(input.stance, entry, input.level, target) : null,
    target: onSide ? target : null,
    targetFromShadow: onSide,
  }
}

/** Median positive gap between candle times. Falls back when the tape omits `barSeconds`. */
export function inferBarSeconds(times: number[], fallback: number): number {
  const deltas: number[] = []
  for (let i = 1; i < times.length; i++) {
    const delta = times[i] - times[i - 1]
    if (Number.isFinite(delta) && delta > 0) deltas.push(delta)
  }
  if (deltas.length === 0) return fallback
  deltas.sort((a, b) => a - b)
  return deltas[Math.floor(deltas.length / 2)]
}
