import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ScreenerRow } from './api-types.ts'
import { EMPTY } from './format.ts'
import { briefRows, buildVerdict, stanceCounts, stanceOf, withTapeRead } from './verdict.ts'

const banned = /\b(buy|sell|bet|mirror|long|short|win|loss)\b/i

function row(over: Partial<ScreenerRow> = {}): ScreenerRow {
  return {
    id: 'x',
    ticker: 'X',
    name: 'Example',
    assetType: 'RWA',
    universe: 'rwa',
    kind: 'Stock',
    image: null,
    coinId: 'x',
    poolAddress: null,
    source: 'coingecko-onchain',
    price: 100,
    gapOrChangePct: null,
    gapPct: null,
    change24h: null,
    side: null,
    verdict: 'Wait',
    convictionLabel: 'Neutral / Wait',
    tapeScore: 0,
    convictionScore: 0,
    conviction: {
      score: 0,
      side: null,
      label: 'Neutral / Wait',
      tapeComponent: 0,
      contextComponent: 0,
      sentimentComponent: 0,
    },
    factors: { manipulation: 0, structure: 0, zone: 0, poi: 0, volume: 0 },
    entry: null,
    level: null,
    liquidityUsd: null,
    volume24h: null,
    marketCap: null,
    risk: '',
    ...over,
  }
}

test('stance follows side, and the headline names the liquidity or NYSE state', () => {
  assert.equal(stanceOf(row({ side: 'long' })), 'BULLISH')
  assert.equal(stanceOf(row({ side: 'short' })), 'BEARISH')
  assert.equal(stanceOf(row({ side: null })), 'WAIT')

  const bullish = buildVerdict(
    row({ side: 'long', verdict: 'Long', tapeScore: 72, gapPct: -1.5, liquidityUsd: 50_000, price: 182.4 }),
  )
  assert.equal(bullish.headline, 'Up · 1d · Off-hours NYSE')
  assert.equal(bullish.plain, 'Up')
  assert.equal(bullish.tf, '1d')
  assert.match(bullish.watchNow, /1\.50% below Friday's close, at \$182\.40/)
  assert.match(bullish.watchNow, /The 1d read leans up/)
  assert.ok(bullish.supports.some((line) => line.includes('The last closed 1d candles lean up')))
  assert.ok(bullish.supports.some((line) => line.includes('-1.50% versus Friday')))
  assert.ok(bullish.supports.some((line) => line.includes('The pool holds')))
})

test('a thin RWA pool with a missing tape never renders 0', () => {
  const verdict = buildVerdict(
    row({
      side: 'short',
      verdict: 'Short',
      source: 'unavailable',
      tapeScore: 0,
      convictionScore: 0,
      liquidityUsd: 0,
      price: null,
      gapPct: null,
    }),
  )
  const blob = JSON.stringify(verdict)
  assert.equal(verdict.headline, 'Down · 1d · Thin pool · No tape')
  assert.match(verdict.watchNow, /pool is under \$10,000/)
  assert.match(verdict.watchNow, /no closed 1d candle read/)
  assert.match(blob, new RegExp(EMPTY))
  assert.equal(blob.includes('0/100'), false)
  assert.equal(blob.includes('$0'), false)
  assert.equal(blob.includes('Tape score 0'), false)
  assert.ok(verdict.contradicts.some((line) => line.startsWith(`Move versus Friday's close ${EMPTY}`)))
  assert.ok(verdict.contradicts.some((line) => line.startsWith(`Pool ${EMPTY}`)))
})

test('crypto cites the 24h change and volume, and does not call volume a pool reserve', () => {
  const verdict = buildVerdict(
    row({
      universe: 'solana',
      assetType: 'Solana',
      kind: 'Crypto',
      side: 'long',
      verdict: 'Long',
      source: 'coingecko-onchain',
      tapeScore: 80,
      price: 2.5,
      change24h: 3.25,
      gapPct: null,
      liquidityUsd: 4_000_000,
      volume24h: 4_000_000,
    }),
  )
  assert.equal(verdict.headline, 'Up · 1d · On-chain')
  assert.match(verdict.watchNow, /24h change \+3\.25%/)
  assert.match(verdict.watchNow, /The 1d read leans up/)
  assert.ok(verdict.supports.some((line) => line.includes('24h change +3.25%')))
  assert.ok(verdict.supports.some((line) => line.includes('24h volume')))
  assert.equal(JSON.stringify(verdict).includes('Pool'), false)
  assert.equal(JSON.stringify(verdict).includes('issuer'), false)
})

test('a spot proxy and a missing 24h change stay empty, and the watch line names the proxy', () => {
  const verdict = buildVerdict(
    row({
      universe: 'majors',
      assetType: 'Major',
      kind: 'Crypto',
      side: null,
      verdict: 'Wait',
      source: 'coingecko-spot',
      tapeScore: 40,
      price: null,
      change24h: null,
      volume24h: null,
      liquidityUsd: null,
    }),
  )
  assert.equal(verdict.headline, 'Flat · 1d · Spot proxy')
  assert.match(verdict.watchNow, /not a Solana pool/)
  assert.ok(verdict.contradicts.some((line) => line.includes(`24h change ${EMPTY}`)))
  assert.ok(verdict.contradicts.some((line) => line.includes(`24h volume ${EMPTY}`)))
  assert.ok(verdict.contradicts.some((line) => line.includes('not a Solana pool')))
})

test('an extended gap in the direction of the read is the risk, and a $10,000 reserve is not thin', () => {
  const extended = buildVerdict(
    row({ side: 'long', verdict: 'Long', tapeScore: 70, gapPct: 1.2, liquidityUsd: 10_000 }),
  )
  assert.ok(extended.supports.some((line) => line.includes('+1.20% versus Friday')))
  assert.ok(extended.contradicts.some((line) => line.includes('snap-back')))
  assert.equal(extended.context.includes('Thin pool'), false)
  assert.ok(extended.supports.some((line) => line.includes('The pool holds')))

  const thin = buildVerdict(row({ side: 'long', verdict: 'Long', tapeScore: 70, gapPct: -2, liquidityUsd: 9_999 }))
  assert.equal(thin.headline, 'Up · 1d · Thin pool · Off-hours NYSE')
  assert.match(thin.watchNow, /pool is under \$10,000/)
})

test('the same row always returns the same verdict, with no trading copy', () => {
  const sample = row({ side: 'short', verdict: 'Short', tapeScore: 64, gapPct: 2.8, liquidityUsd: 80_000, price: 410 })
  assert.deepEqual(buildVerdict(sample), buildVerdict(sample))
  const blob = JSON.stringify(buildVerdict(sample))
  assert.equal(banned.test(blob), false)
})

test('brief cards come from the summary slots, deduped and filtered', () => {
  const rwa = row({ id: 'nvda', universe: 'rwa' })
  const sol = row({ id: 'jup', universe: 'solana', assetType: 'Solana', kind: 'Crypto' })
  const summary = { topSetup: rwa, largestRwaDislocation: rwa, topSolanaMover: sol }
  assert.deepEqual(
    briefRows(summary, 'all').map((item) => item.id),
    ['nvda', 'jup'],
  )
  assert.deepEqual(
    briefRows(summary, 'solana').map((item) => item.id),
    ['jup'],
  )
  assert.deepEqual(briefRows({ topSetup: null, largestRwaDislocation: null, topSolanaMover: null }, 'all'), [])
})

test('the sentence names the selected tape, and a parent trend sits with or against it', () => {
  const leaned = row({
    side: null,
    lean: 'long',
    tapeScore: 48,
    universe: 'solana',
    assetType: 'Solana',
    kind: 'Crypto',
    change24h: 1.2,
    volume24h: 1_000_000,
    price: 10,
  })
  const hour = buildVerdict(leaned, { tf: '1h' })
  const day = buildVerdict(leaned, { tf: '1d' })
  assert.equal(hour.stance, 'BULLISH')
  assert.equal(hour.plain, 'Up')
  assert.match(hour.watchNow, /The 1h candles lean up, without a full setup/)
  assert.match(day.watchNow, /The 1d candles lean up, without a full setup/)
  assert.equal(hour.watchNow === day.watchNow, false)

  const against = buildVerdict(
    row({ side: 'long', verdict: 'Long', tapeScore: 70, gapPct: -1, liquidityUsd: 50_000, price: 10 }),
    { tf: '1h', htf: { tf: '4h', trend: 'bear' } },
  )
  assert.ok(against.contradicts.some((line) => line.includes('The 4h trend is down, against this 1h read')))
  assert.match(against.watchNow, /against this 1h read/)

  const aligned = buildVerdict(
    row({ side: 'short', verdict: 'Short', tapeScore: 70, gapPct: -1, liquidityUsd: 50_000, price: 10 }),
    { tf: '4h', htf: { tf: '1d', trend: 'bear' } },
  )
  assert.ok(aligned.supports.some((line) => line.includes('The 1d trend is down, with this 4h read')))
  assert.equal(JSON.stringify(aligned).match(banned), null)
})

test('withTapeRead applies only the tape of the selected timeframe', () => {
  const base = row({ side: 'long', lean: 'long', tapeScore: 80 })
  const reading = {
    side: 'short' as const,
    lean: 'short' as const,
    score: 61,
    factors: base.factors,
    line: '',
    risk: '',
    entry: null,
    level: null,
    candleTime: null,
  }
  const matched = withTapeRead(base, { tf: '15m', source: 'coingecko-onchain', reading }, '15m')
  assert.equal(matched.side, 'short')
  assert.equal(matched.tapeScore, 61)
  const other = withTapeRead(base, { tf: '1d', source: 'coingecko-onchain', reading }, '15m')
  assert.equal(other, base)
})

test('stance counts use the readable labels', () => {
  assert.deepEqual(
    stanceCounts([row({ side: 'long' }), row({ side: 'short' }), row({ side: null }), row({ side: null })]),
    { BULLISH: 1, BEARISH: 1, WAIT: 2 },
  )
})
