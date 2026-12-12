import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  atr14,
  inferBarSeconds,
  shadowEstimate,
  shadowHorizons,
  shadowHorizonsFromBand,
  shadowPctText,
} from './shadow.ts'

const DAY = 86_400

test('a one-bar band scales with the square root of time', () => {
  const horizons = shadowHorizonsFromBand(100, 2, DAY)
  assert.ok(horizons)
  const day = horizons.find((item) => item.tf === '1d')
  const hour = horizons.find((item) => item.tf === '1h')
  const quarter = horizons.find((item) => item.tf === '15m')
  const four = horizons.find((item) => item.tf === '4h')
  assert.equal(day?.up, 2)
  assert.equal(day?.pct, 2)
  assert.ok(hour && Math.abs(hour.up - 2 / Math.sqrt(24)) < 1e-12)
  assert.ok(quarter && Math.abs(quarter.up - 2 / Math.sqrt(96)) < 1e-12)
  assert.ok(four && Math.abs(four.up - 2 / Math.sqrt(6)) < 1e-12)
  assert.ok(hour && hour.up < four!.up && four!.up < day!.up)
})

test('the lower edge stays above 1% of price when vol is extreme', () => {
  const day = shadowHorizonsFromBand(100, 150, DAY)?.find((item) => item.tf === '1d')
  assert.equal(day?.up, 150)
  assert.equal(day?.down, 99)
})

test('fewer than 20 closes, a flat series, or a bad bar width produce no shadow', () => {
  assert.equal(shadowHorizons([100, 101, 102], DAY), null)
  assert.equal(
    shadowHorizons(
      Array.from({ length: 20 }, () => 50),
      DAY,
    ),
    null,
  )
  assert.equal(shadowHorizonsFromBand(100, 2, 0), null)
  assert.equal(shadowHorizonsFromBand(0, 2, DAY), null)
})

test('sample log-return vol matches the 20-bar window', () => {
  const closes = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 100 : 110))
  const horizons = shadowHorizons(closes, DAY)
  assert.ok(horizons)
  const returns = Array.from({ length: 19 }, (_, i) => Math.log(closes[i + 1] / closes[i]))
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1)
  const expected = 110 * Math.sqrt(variance)
  const day = horizons.find((item) => item.tf === '1d')
  assert.equal(day?.price, 110)
  assert.ok(day && Math.abs(day.up - expected) < 1e-9)
})

test('ATR(14) is the Wilder average, and a short series stays empty', () => {
  const flat = Array.from({ length: 20 }, () => ({ h: 105, l: 95, c: 100 }))
  assert.equal(atr14(flat), 10)
  assert.equal(atr14(flat.slice(0, 14)), null)
})

test('a missing structural target becomes the ±1σ edge, with reward over the invalidation', () => {
  const candles = Array.from({ length: 20 }, () => ({ h: 105, l: 95, c: 100 }))
  const horizon = { down: 1.05, price: 142.32, up: 1.06 }
  const bear = shadowEstimate({
    barSeconds: DAY,
    candles,
    entry: 142.32,
    horizon,
    horizonSeconds: 3600,
    level: 149.27,
    sameBar: false,
    stance: 'BEARISH',
    tapeAtr: null,
    tapeRr: null,
    tapeTarget: null,
  })
  assert.ok(bear.target != null && Math.abs(bear.target - (142.32 - 1.05)) < 1e-9)
  assert.equal(bear.targetFromShadow, true)
  assert.ok(bear.rr != null && Math.abs(bear.rr - 1.05 / (149.27 - 142.32)) < 1e-9)
  assert.equal(bear.atrBar, 10)
  assert.equal(bear.atrScaled, true)
  assert.ok(bear.atr != null && Math.abs(bear.atr - 10 / Math.sqrt(24)) < 1e-12)

  const structural = shadowEstimate({
    barSeconds: DAY,
    candles,
    entry: 100,
    horizon,
    horizonSeconds: DAY,
    level: 90,
    sameBar: true,
    stance: 'BULLISH',
    tapeAtr: 4,
    tapeRr: 2.5,
    tapeTarget: 110,
  })
  assert.equal(structural.target, 110)
  assert.equal(structural.targetFromShadow, false)
  assert.equal(structural.rr, 2.5)
  assert.equal(structural.atr, 4)
  assert.equal(structural.atrScaled, false)

  const wrongSide = shadowEstimate({
    barSeconds: DAY,
    candles,
    entry: 100,
    horizon: { down: 2, price: 100, up: 2 },
    horizonSeconds: DAY,
    level: 90,
    sameBar: true,
    stance: 'BULLISH',
    tapeAtr: null,
    tapeRr: null,
    tapeTarget: 80,
  })
  assert.equal(wrongSide.target, 102)
  assert.equal(wrongSide.targetFromShadow, true)

  const wait = shadowEstimate({
    barSeconds: DAY,
    candles,
    entry: 100,
    horizon,
    horizonSeconds: DAY,
    level: 90,
    sameBar: true,
    stance: 'WAIT',
    tapeAtr: null,
    tapeRr: null,
    tapeTarget: 110,
  })
  assert.equal(wait.target, null)
  assert.equal(wait.rr, null)
  assert.equal(wait.atr, 10)
})

test('percent text stays a range, and bar width falls back to the median gap', () => {
  assert.equal(shadowPctText(0.084), '±0.08%')
  assert.equal(shadowPctText(1.26), '±1.3%')
  assert.equal(shadowPctText(12.4), '±12%')
  assert.equal(shadowPctText(0), '')
  assert.equal(inferBarSeconds([0, 3600, 7200, 10_800], DAY), 3600)
  assert.equal(inferBarSeconds([], DAY), DAY)
})
