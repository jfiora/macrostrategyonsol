// Deterministic verdict for one `GET /screener` row. No network, no React.
// Every cited number comes from that row. A missing number renders as "—", never as 0.
// Issuer divergence is not on this payload, so it is not cited.

import type { ScreenerResponse, ScreenerRow, TapeBody } from './api-types.ts'
import { EMPTY, compactUsd, reserveUsd, signed, usd } from './format.ts'
import type { MarketTf } from './timeframe.ts'

/** Same floor as `MIN_POOL_RESERVE_USD` in api-rs. Used only for RWA `liquidityUsd`. */
export const MIN_POOL_RESERVE_USD = 10_000

export type Stance = 'BULLISH' | 'BEARISH' | 'WAIT'
export type PlainSide = 'Up' | 'Down' | 'Flat'

export type Verdict = {
  stance: Stance
  /** Up, Down, or Flat. This is the word on the easy path. */
  plain: PlainSide
  /** The tape this read was scored on. */
  tf: MarketTf
  /** Plain side plus the tape and the liquidity / NYSE-gap state. */
  headline: string
  context: string
  /** At most two short facts for the easy card. */
  facts: string[]
  supports: string[]
  contradicts: string[]
  watchNow: string
}

export type VerdictOptions = {
  /** Closed-candle tape the sentence describes. Defaults to the daily read. */
  tf?: MarketTf
  /** Parent trend from `engineV2.htfBias`, when that tape has one. */
  htf?: { tf: string; trend: 'bull' | 'bear' | 'range' } | null
}

type Direction = 'long' | 'short'

function directionOf(row: Pick<ScreenerRow, 'side' | 'lean'>): { side: Direction | null; published: boolean } {
  if (row.side === 'long' || row.side === 'short') return { side: row.side, published: true }
  if (row.lean === 'long' || row.lean === 'short') return { side: row.lean, published: false }
  return { side: null, published: false }
}

const finite = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n)

export function stanceOf(row: Pick<ScreenerRow, 'side' | 'lean'>): Stance {
  const { side } = directionOf(row)
  if (side === 'long') return 'BULLISH'
  if (side === 'short') return 'BEARISH'
  return 'WAIT'
}

export function plainSide(stance: Stance): PlainSide {
  if (stance === 'BULLISH') return 'Up'
  if (stance === 'BEARISH') return 'Down'
  return 'Flat'
}

function leanLine(stance: Stance, tf: MarketTf, published: boolean): string {
  if (stance === 'BULLISH') {
    return published ? `The ${tf} read leans up.` : `The ${tf} candles lean up, without a full setup.`
  }
  if (stance === 'BEARISH') {
    return published ? `The ${tf} read leans down.` : `The ${tf} candles lean down, without a full setup.`
  }
  return `No clear side on the ${tf} tape. Flat is the call that matches this.`
}

function candleLine(stance: Stance, tape: boolean, score: number | null | undefined, tf: MarketTf): string {
  if (!tape || !finite(score) || score <= 0) return `No closed ${tf} candle read yet.`
  if (stance === 'WAIT') return `The closed ${tf} candles have no clear side.`
  const way = stance === 'BULLISH' ? 'up' : 'down'
  return `The last closed ${tf} candles lean ${way}.`
}

function htfLine(stance: Stance, tf: MarketTf, htf: VerdictOptions['htf']): { line: string; supports: boolean } | null {
  if (!htf || htf.tf === tf) return null
  const trendWord = htf.trend === 'bull' ? 'up' : htf.trend === 'bear' ? 'down' : 'flat'
  if (htf.trend === 'range' || stance === 'WAIT') {
    return { line: `The ${htf.tf} trend is ${trendWord}.`, supports: htf.trend === 'range' && stance === 'WAIT' }
  }
  const aligned = (stance === 'BULLISH' && htf.trend === 'bull') || (stance === 'BEARISH' && htf.trend === 'bear')
  if (aligned) return { line: `The ${htf.tf} trend is ${trendWord}, with this ${tf} read.`, supports: true }
  return { line: `The ${htf.tf} trend is ${trendWord}, against this ${tf} read.`, supports: false }
}

function hasTape(row: Pick<ScreenerRow, 'source'>): boolean {
  return row.source !== 'unavailable'
}

/** Crypto rows reuse `liquidityUsd` for 24h volume, so the pool floor applies to RWA only. */
function rwaReserve(row: Pick<ScreenerRow, 'universe' | 'liquidityUsd'>): number | null {
  if (row.universe !== 'rwa') return null
  return finite(row.liquidityUsd) && row.liquidityUsd > 0 ? row.liquidityUsd : null
}

/** Overlay a loaded tape onto a screener row when that tape is the selected timeframe. */
export function withTapeRead(
  row: ScreenerRow,
  tape: Pick<TapeBody, 'tf' | 'source' | 'reading'> | null | undefined,
  tf: MarketTf,
): ScreenerRow {
  if (!tape || tape.tf !== tf) return row
  return {
    ...row,
    source: tape.source,
    side: tape.reading.side,
    lean: tape.reading.lean ?? row.lean,
    tapeScore: tape.reading.score,
  }
}

export function buildVerdict(row: ScreenerRow, options?: VerdictOptions): Verdict {
  const tf: MarketTf = options?.tf ?? '1d'
  const directed = directionOf(row)
  const stance = stanceOf(row)
  const rwa = row.universe === 'rwa'
  const tape = hasTape(row)
  const spot = row.source === 'coingecko-spot'
  const reserve = rwaReserve(row)
  const thin = rwa && (reserve == null || reserve < MIN_POOL_RESERVE_USD)
  const gap = rwa && finite(row.gapPct) ? row.gapPct : null
  const change = !rwa && finite(row.change24h) ? row.change24h : null

  const flags: string[] = []
  if (thin) flags.push('Thin pool')
  if (gap != null) flags.push('Off-hours NYSE')
  if (spot) flags.push('Spot proxy')
  if (!tape) flags.push('No tape')
  if (flags.length === 0) flags.push(rwa && reserve != null ? 'Pool confirmed' : 'On-chain')
  const context = flags.join(' · ')
  const plain = plainSide(stance)
  const price = usd(row.price)
  const candles = candleLine(stance, tape, row.tapeScore, tf)

  const supports: string[] = []
  const contradicts: string[] = []
  const facts: string[] = []

  if (!tape || !finite(row.tapeScore) || row.tapeScore <= 0 || stance === 'WAIT') {
    contradicts.push(candles)
  } else {
    supports.push(candles)
  }

  let moveSentence = ''
  if (rwa) {
    const poolText = reserveUsd(thin ? row.liquidityUsd : reserve)
    if (gap == null) {
      const line = `Move versus Friday's close ${EMPTY}. Solana price ${price}. This is not the NYSE quote.`
      contradicts.push(line)
      facts.push(`Versus Friday ${EMPTY}`)
    } else {
      const where = gap > 0 ? 'above' : gap < 0 ? 'below' : 'in line with'
      const magnitude = Math.abs(gap).toFixed(2)
      const line = `${signed(gap)} versus Friday's close. Solana price ${price}. This is not the NYSE quote.`
      supports.push(line)
      facts.push(`${signed(gap)} since Friday`)
      moveSentence =
        gap === 0 ? `In line with Friday's close, at ${price}.` : `${magnitude}% ${where} Friday's close, at ${price}.`
      const extended = (stance === 'BULLISH' && gap >= 0.5) || (stance === 'BEARISH' && gap <= -0.5)
      if (extended) {
        contradicts.push("The move is already past Friday's close, so a snap-back is the risk.")
      }
    }
    if (reserve != null && reserve >= MIN_POOL_RESERVE_USD) {
      supports.push(`The pool holds ${reserveUsd(reserve)}. Thick enough to read.`)
    } else {
      contradicts.push(`Pool ${poolText}, under $10,000.`)
    }
    facts.push(`Pool ${poolText}`)
  } else {
    if (change == null) {
      contradicts.push(`24h change ${EMPTY} · price ${price}`)
      facts.push(`24h change ${EMPTY}`)
    } else {
      const line = `24h change ${signed(change)} · price ${price}`
      supports.push(line)
      facts.push(`24h change ${signed(change)}`)
      const where = change > 0 ? 'up' : change < 0 ? 'down' : 'flat'
      moveSentence = `24h change ${signed(change)}, ${where} at ${price}.`
    }
    if (finite(row.volume24h) && row.volume24h > 0) {
      supports.push(`24h volume ${compactUsd(row.volume24h)}`)
      facts.push(`24h volume ${compactUsd(row.volume24h)}`)
    } else {
      contradicts.push(`24h volume ${EMPTY}`)
      facts.push(`24h volume ${EMPTY}`)
    }
    if (spot) contradicts.push("This is CoinGecko's global price, not a Solana pool.")
  }

  const watchParts: string[] = []
  if (spot) watchParts.push("This is CoinGecko's global price, not a Solana pool.")
  if (thin) watchParts.push('The pool is under $10,000, so this print is thin.')
  if (!tape) watchParts.push(`There is no closed ${tf} candle read yet.`)
  if (moveSentence) watchParts.push(moveSentence)
  const parent = htfLine(stance, tf, options?.htf)
  if (parent) {
    if (parent.supports) supports.push(parent.line)
    else contradicts.push(parent.line)
  }
  if (!thin && tape) watchParts.push(leanLine(stance, tf, directed.published))
  if (parent) watchParts.push(parent.line)
  const watchNow = watchParts.join(' ')

  return {
    stance,
    plain,
    tf,
    headline: `${plain} · ${tf} · ${context}`,
    context,
    facts: facts.slice(0, 2),
    supports,
    contradicts,
    watchNow,
  }
}

export function stanceCounts(rows: ScreenerRow[]): Record<Stance, number> {
  const out: Record<Stance, number> = { BULLISH: 0, BEARISH: 0, WAIT: 0 }
  for (const row of rows) out[stanceOf(row)] += 1
  return out
}

/** Daily Brief cards: the three summary slots, deduped, then filtered to the active universe. */
export function briefRows(
  summary: ScreenerResponse['summary'] | null | undefined,
  universe: ScreenerRow['universe'] | 'all',
): ScreenerRow[] {
  if (!summary) return []
  const seen = new Set<string>()
  const out: ScreenerRow[] = []
  for (const row of [summary.topSetup, summary.largestRwaDislocation, summary.topSolanaMover]) {
    if (!row) continue
    if (universe !== 'all' && row.universe !== universe) continue
    const key = `${row.universe}:${row.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}
