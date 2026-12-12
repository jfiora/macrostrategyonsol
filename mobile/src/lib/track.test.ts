import assert from 'node:assert/strict'
import { test } from 'node:test'

import { readStoredCall, type StoredCall } from './call.ts'
import { EMPTY } from './format.ts'
import { evidenceLines, formatHit, readBoard, readFeed } from './track.ts'

const memo = '247macro:v1:9c80662957cbbfad11ee5e41c82e284a5941e78806a365f1aeab9d3ffc2573e0'

function call(patch: Record<string, unknown>): StoredCall {
  return readStoredCall({
    id: 'ab'.repeat(16),
    address: 'Wallet',
    asset: 'bitcoin',
    side: 'long',
    price: 100,
    at: '2026-12-05T18:00:00.000Z',
    expiresAt: '2026-12-05T19:00:00.000Z',
    tx: 'sig',
    memo,
    cluster: 'devnet',
    paper: true,
    ...patch,
  })
}

test('an unresolved call has no evidence card', () => {
  assert.equal(evidenceLines(call({})), null)
})

test('a resolved card cites the call and the attribution, with no betting words', () => {
  const lines = evidenceLines(call({ result: 'win', resolvePrice: 110, price: 100, side: 'short', asset: 'ethereum' }))
  assert.ok(lines)
  assert.equal(lines[0], 'ethereum')
  assert.equal(lines[1], 'Down')
  assert.equal(lines[2], 'Confirmed')
  assert.match(lines[3], /100/)
  assert.match(lines[4], /110/)
  assert.ok(lines.includes('Data by CoinGecko API'))
  assert.ok(lines.some((line) => line.startsWith('Not financial advice')))
  const text = lines.join(' ')
  for (const word of ['Bet', 'Win', 'Loss', 'Long', 'Short']) {
    assert.equal(text.includes(word), false, word)
  }
})

test('a missing resolution price stays empty on the card', () => {
  const lines = evidenceLines(call({ result: 'flat', resolvePrice: null, price: null }))
  assert.ok(lines)
  assert.equal(lines[2], 'Flat')
  assert.ok(lines[3].includes(EMPTY))
  assert.ok(lines[4].includes(EMPTY))
  assert.equal(lines[3].includes('0'), false)
})

test('a hit rate is printed only together with N', () => {
  assert.equal(formatHit(0.5, 2), '50% · N=2')
  assert.equal(formatHit(1, 14), '100% · N=14')
  assert.equal(formatHit(0.5, 0), EMPTY)
  assert.equal(formatHit(null, 4), EMPTY)
  assert.equal(formatHit(0.5, null), EMPTY)
})

test('the feed drops unresolved calls and the board drops a rate without N', () => {
  const open = call({})
  const closed = call({ id: 'cd'.repeat(16), result: 'loss', resolvePrice: 90 })
  const feed = readFeed({ calls: [open, closed] })
  assert.equal(feed.length, 1)
  assert.equal(feed[0].result, 'loss')
  assert.deepEqual(readFeed({ calls: [] }), [])

  const board = readBoard({
    engine: { n: 0 },
    auditors: [
      { address: 'one', n: 3, wins: 2, hitRate: 2 / 3 },
      { address: 'empty', n: 0, hitRate: 1 },
    ],
  })
  assert.equal(board.engine.n, 0)
  assert.equal(board.engine.hitRate, null)
  assert.equal(formatHit(board.engine.hitRate, board.engine.n), EMPTY)
  assert.equal(board.auditors.length, 1)
  assert.equal(board.auditors[0].address, 'one')
  assert.match(formatHit(board.auditors[0].hitRate, board.auditors[0].n), /N=3/)
})
