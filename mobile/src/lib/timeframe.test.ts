import assert from 'node:assert/strict'
import { test } from 'node:test'

import { horizonForMarketTf, isMarketTf, marketTfForHorizon } from './timeframe.ts'

test('the call clock matches the selected tape', () => {
  assert.equal(horizonForMarketTf('15m'), '15m')
  assert.equal(horizonForMarketTf('1h'), '1h')
  assert.equal(horizonForMarketTf('4h'), '4h')
  assert.equal(horizonForMarketTf('1d'), '24h')
  assert.equal(marketTfForHorizon('24h'), '1d')
  assert.equal(marketTfForHorizon('4h'), '4h')
  assert.equal(isMarketTf('1w'), false)
  assert.equal(isMarketTf('1h'), true)
})
