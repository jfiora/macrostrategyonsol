import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildXShareText,
  computeRangeBandPct,
  createLocalCall,
  draftCall,
  fetchAddressCalls,
  fetchCall,
  isCallExpired,
  isDevnetRpc,
  judgeCall,
  memoForTerms,
  memoV2ForTerms,
  MIN_BAND_PCT,
  randomNonce,
  readStoredCall,
  requestDevnetAirdrop,
  resolutionRuleText,
  resolveLocalCall,
  resultLabel,
  shownPrice,
  sideLabel,
  signedPayload,
  submitCall,
  termsJson,
  tfToHorizon,
  v2CallRequest,
  waitForConfirmation,
  whenText,
  SocialError,
} from './call.ts'
import { EMPTY } from './format.ts'
import { canonical } from './verify.ts'

const at = Date.parse('2026-12-05T18:00:00.000Z')
const termsText =
  '{"asset":"bitcoin","at":"2026-12-05T18:00:00.000Z","expiresAt":"2026-12-05T19:00:00.000Z","price":106.2,"side":"long"}'
const memo = '247macro:v1:9c80662957cbbfad11ee5e41c82e284a5941e78806a365f1aeab9d3ffc2573e0'

test('a missing price is not sealed and does not become 0', () => {
  for (const price of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    assert.equal(draftCall({ asset: 'bitcoin', side: 'long', price, nowMs: at }), null)
  }
  assert.equal(shownPrice(null), EMPTY)
  assert.equal(shownPrice(undefined), EMPTY)
  assert.equal(shownPrice(0), EMPTY)
  assert.equal(shownPrice(Number.NaN), EMPTY)
  assert.match(shownPrice(106.2), /106/)
})

test('the sealed terms hash matches the Rust vector', async () => {
  const terms = draftCall({ asset: 'bitcoin', side: 'long', price: 106.2, nowMs: at })
  assert.ok(terms)
  assert.equal(terms.expiresAt, '2026-12-05T19:00:00.000Z')
  assert.equal(canonical(termsJson(terms)), termsText)
  assert.equal(await memoForTerms(terms), memo)
})

test('the signed payload keeps the nonce and the expiry', () => {
  const terms = draftCall({ asset: 'bitcoin', side: 'wait', price: 1.5, nowMs: at })
  assert.ok(terms)
  const payload = signedPayload(terms, {
    nonce: '0123456789abcdef0123456789abcdef',
    exp: 1764950700,
    tx: 'sig',
  })
  assert.equal(
    canonical(payload),
    '{"asset":"bitcoin","at":"2026-12-05T18:00:00.000Z","exp":1764950700,"expiresAt":"2026-12-05T19:00:00.000Z","nonce":"0123456789abcdef0123456789abcdef","price":1.5,"side":"wait","tx":"sig","v":1}',
  )
})

test('a signed rwa payload names the kind and leaves the memo terms alone', () => {
  const terms = draftCall({ asset: 'nvidia-2', side: 'long', price: 106.2, nowMs: at })
  assert.ok(terms)
  const payload = signedPayload(terms, {
    nonce: '0123456789abcdef0123456789abcdef',
    exp: 1764950700,
    tx: 'sig',
    kind: 'rwa',
  })
  assert.equal(
    canonical(payload),
    '{"asset":"nvidia-2","at":"2026-12-05T18:00:00.000Z","exp":1764950700,"expiresAt":"2026-12-05T19:00:00.000Z","kind":"rwa","nonce":"0123456789abcdef0123456789abcdef","price":106.2,"side":"long","tx":"sig","v":1}',
  )
  const withEngine = signedPayload(terms, {
    nonce: '0123456789abcdef0123456789abcdef',
    exp: 1764950700,
    tx: 'sig',
    engine: 'short',
  })
  assert.equal(
    canonical(withEngine),
    '{"asset":"nvidia-2","at":"2026-12-05T18:00:00.000Z","engine":"short","exp":1764950700,"expiresAt":"2026-12-05T19:00:00.000Z","nonce":"0123456789abcdef0123456789abcdef","price":106.2,"side":"long","tx":"sig","v":1}',
  )
  assert.equal(
    canonical(termsJson(terms)),
    canonical({
      asset: 'nvidia-2',
      at: terms.at,
      expiresAt: terms.expiresAt,
      price: 106.2,
      side: 'long',
    }),
  )
})

test('labels stay empty when the value is missing', () => {
  assert.equal(sideLabel('long'), 'Bullish')
  assert.equal(sideLabel('short'), 'Bearish')
  assert.equal(resultLabel('win'), 'Confirmed')
  assert.equal(resultLabel('loss'), 'Missed')
  assert.equal(resultLabel('flat'), 'Flat')
  assert.equal(resultLabel(null), EMPTY)
  assert.equal(sideLabel('nope'), EMPTY)
  assert.equal(whenText(null), EMPTY)
  assert.equal(whenText('not-a-date'), EMPTY)
  assert.match(whenText('2026-12-05T19:00:00.000Z'), /2026/)
  assert.match(whenText('2026-12-05T19:00:00.000Z'), /UTC/)
})

test('only an https devnet RPC is accepted', () => {
  assert.equal(isDevnetRpc('https://api.devnet.solana.com'), true)
  assert.equal(isDevnetRpc('https://api.mainnet-beta.solana.com'), false)
  assert.equal(isDevnetRpc('https://rpc.example.com'), false)
  assert.equal(isDevnetRpc('http://api.devnet.solana.com'), false)
})

test('a nonce is 32 hex characters', () => {
  const a = randomNonce()
  const b = randomNonce()
  assert.match(a, /^[0-9a-f]{32}$/)
  assert.notEqual(a, b)
})

test('a stored call with no price renders empty, never 0', () => {
  const base = {
    id: 'ab'.repeat(16),
    address: 'Wallet',
    asset: 'bitcoin',
    side: 'short',
    at: '2026-12-05T18:00:00.000Z',
    expiresAt: '2026-12-05T19:00:00.000Z',
    tx: 'sig',
    memo,
    cluster: 'devnet',
    paper: true,
  }
  assert.equal(readStoredCall({ ...base, price: null }).price, null)
  assert.equal(readStoredCall({ ...base, price: 0 }).price, null)
  assert.equal(readStoredCall({ ...base }).price, null)
  assert.equal(shownPrice(readStoredCall({ ...base, price: null }).price), EMPTY)
  assert.equal(readStoredCall({ ...base, price: 106.2 }).price, 106.2)
  assert.equal(readStoredCall({ ...base, price: 106.2 }).result, null)
  assert.equal(readStoredCall({ ...base, price: 106.2 }).resolvePrice, null)
  assert.equal(readStoredCall({ ...base, price: 106.2 }).resolveProxy, false)
  const resolved = readStoredCall({
    ...base,
    price: 100,
    result: 'win',
    resolvePrice: 110,
    resolveProxy: true,
    kind: 'rwa',
  })
  assert.equal(resolved.result, 'win')
  assert.equal(resolved.resolvePrice, 110)
  assert.equal(resolved.kind, 'rwa')
  assert.equal(resolved.resolveProxy, true)
  assert.equal(shownPrice(readStoredCall({ ...base, price: 100, result: 'loss', resolvePrice: 0 }).resolvePrice), EMPTY)
  assert.equal(
    shownPrice(readStoredCall({ ...base, price: 100, result: 'flat', resolvePrice: null }).resolvePrice),
    EMPTY,
  )
  assert.throws(() => readStoredCall({ ...base, cluster: 'mainnet', price: 1 }), /could not be read/)
  assert.throws(() => readStoredCall({ ...base, price: 1, result: 'draw' }), /could not be read/)
})

test('submit and fetch read the stored call, and the server message is kept', async () => {
  const stored = {
    id: 'cd'.repeat(16),
    address: 'Wallet',
    asset: 'bitcoin',
    side: 'long',
    price: 106.2,
    at: '2026-12-05T18:00:00.000Z',
    expiresAt: '2026-12-05T19:00:00.000Z',
    tx: 'sig',
    memo,
    cluster: 'devnet',
    paper: true,
  }
  let posted = ''
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    posted = String(init?.body ?? '')
    const ok = !String(url).includes('/missing')
    return new Response(JSON.stringify(ok ? { call: stored } : { message: 'The memo is missing.' }), {
      status: ok ? 201 : 400,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const call = await submitCall('http://social.test', { payload: { asset: 'bitcoin' } }, fetchImpl)
  assert.equal(call.id, stored.id)
  assert.match(posted, /bitcoin/)
  await assert.rejects(
    () => submitCall('http://social.test/missing', {}, fetchImpl),
    (error: unknown) => {
      assert.ok(error instanceof SocialError)
      assert.equal(error.status, 400)
      assert.equal(error.message, 'The memo is missing.')
      return true
    },
  )
  const got = await fetchCall(
    'http://social.test',
    stored.id,
    (async () => new Response(JSON.stringify(stored), { status: 200 })) as typeof fetch,
  )
  assert.equal(got.expiresAt, stored.expiresAt)
  assert.equal(got.price, 106.2)
})

test('confirmation waits until devnet says confirmed', async () => {
  const bodies = [
    { result: { value: [null] } },
    { result: { value: [{ err: null, confirmationStatus: 'confirmed' }] } },
  ]
  let calls = 0
  const fetchImpl = (async () =>
    new Response(JSON.stringify(bodies[calls++] ?? bodies[1]), { status: 200 })) as typeof fetch
  await waitForConfirmation({
    rpcUrl: 'https://api.devnet.solana.com',
    signature: 'sig',
    fetchImpl,
    sleep: async () => {},
  })
  assert.equal(calls, 2)
})

test('horizons, range bandPct, and 1-sig Memo v2 match the social contract', async () => {
  const band = computeRangeBandPct(100, 2.0, '15m')
  assert.equal(band, 0.008)
  assert.equal(computeRangeBandPct(100, 0.01, '15m'), MIN_BAND_PCT)

  const terms = draftCall({
    asset: 'solana',
    side: 'range',
    price: 133.25,
    nowMs: at,
    horizon: '15m',
    bandPct: 0.008,
  })
  assert.ok(terms)
  assert.equal(terms.expiresAt, '2026-12-05T18:15:00.000Z')
  assert.equal(terms.horizon, '15m')
  assert.equal(terms.bandPct, 0.008)
  assert.equal(sideLabel('range'), 'Range')
  assert.match(
    resolutionRuleText({ side: 'range', horizon: '15m', price: 133.25, bandPct: 0.008 }),
    /15m Range: Confirmed if expiry stays within ±0\.8% of \$133\.25/,
  )

  const memoV2 = await memoV2ForTerms(terms, {
    nonce: '0123456789abcdef0123456789abcdef',
    exp: 1764950700,
    kind: 'crypto',
    engine: 'long',
  })
  assert.match(memoV2, /^247macro:v2:[0-9a-f]{64}$/)

  const req = v2CallRequest({
    address: 'Wallet',
    terms,
    nonce: '0123456789abcdef0123456789abcdef',
    exp: 1764950700,
    tx: 'sig',
    kind: 'crypto',
    engine: 'long',
  })
  assert.equal(req.payload.v, 2)
  assert.equal(req.payload.horizon, '15m')
  assert.equal(req.payload.bandPct, 0.008)
  assert.equal('signature' in req, false)
})

test('fetchAddressCalls reads range and horizon fields and requestDevnetAirdrop rejects mainnet', async () => {
  const list = await fetchAddressCalls(
    'http://social.test',
    'Wallet',
    'all',
    (async () =>
      new Response(
        JSON.stringify({
          calls: [
            {
              id: 'ef'.repeat(16),
              address: 'Wallet',
              asset: 'solana',
              side: 'range',
              price: 133.25,
              at: '2026-12-05T18:00:00.000Z',
              expiresAt: '2026-12-05T18:15:00.000Z',
              tx: 'sig',
              memo: '247macro:v2:' + '0'.repeat(64),
              kind: 'crypto',
              horizon: '15m',
              bandPct: 0.008,
              result: null,
              resolvePrice: null,
              resolveProxy: false,
              cluster: 'devnet',
              paper: true,
            },
          ],
        }),
        { status: 200 },
      )) as typeof fetch,
  )
  assert.equal(list.length, 1)
  assert.equal(list[0].side, 'range')
  assert.equal(list[0].horizon, '15m')
  assert.equal(list[0].bandPct, 0.008)

  await assert.rejects(
    () => requestDevnetAirdrop({ rpcUrl: 'https://api.mainnet-beta.solana.com', address: 'Wallet' }),
    /devnet only/i,
  )
})

test('createLocalCall, judgeCall, and resolveLocalCall evaluate expired calls client-side without social', () => {
  assert.equal(tfToHorizon('15m'), '15m')
  assert.equal(tfToHorizon('1h'), '1h')
  assert.equal(tfToHorizon('4h'), '4h')
  assert.equal(tfToHorizon('1d'), '24h')

  const longTerms = draftCall({ asset: 'solana', side: 'long', price: 150, nowMs: at, horizon: '15m' })
  assert.ok(longTerms)
  const localLong = createLocalCall({
    id: '11'.repeat(16),
    address: 'Wallet111',
    terms: longTerms,
    ticker: 'sol',
    tx: 'txSigLong',
    memo: '247macro:v2:' + 'a'.repeat(64),
    kind: 'crypto',
  })
  assert.equal(localLong.ticker, 'SOL')
  assert.equal(isCallExpired(localLong, at + 5 * 60_000), false)
  assert.equal(isCallExpired(localLong, at + 15 * 60_000), true)

  assert.equal(judgeCall(localLong, 155), 'win')
  assert.equal(judgeCall(localLong, 145), 'loss')
  assert.equal(judgeCall(localLong, 150), 'flat')
  assert.equal(judgeCall(localLong, null), null)

  const resolvedLong = resolveLocalCall(localLong, 156, at + 16 * 60_000)
  assert.equal(resolvedLong.result, 'win')
  assert.equal(resolvedLong.resolvePrice, 156)
  assert.equal(resolvedLong.resolveProxy, false)

  const rangeTerms = draftCall({
    asset: 'nvidia-2',
    side: 'range',
    price: 100,
    nowMs: at,
    horizon: '1h',
    bandPct: 0.01,
  })
  assert.ok(rangeTerms)
  const localRange = createLocalCall({
    id: '22'.repeat(16),
    address: 'Wallet111',
    terms: rangeTerms,
    ticker: 'NVDA',
    tx: 'txSigRange',
    memo: '247macro:v2:' + 'b'.repeat(64),
    kind: 'rwa',
  })
  assert.equal(judgeCall(localRange, 100.8), 'win')
  assert.equal(judgeCall(localRange, 102.5), 'loss')
  const resolvedRwa = resolveLocalCall(localRange, 100.5, at + 61 * 60_000)
  assert.equal(resolvedRwa.result, 'win')
  assert.equal(resolvedRwa.resolveProxy, true)

  const tweet = buildXShareText({
    call: localLong,
    explorerUrl: 'https://explorer.solana.com/tx/txSigLong?cluster=devnet',
  })
  assert.match(tweet, /\$SOL · LONG · SEALED 15M/)
  assert.match(tweet, /Data by CoinGecko API/)
  assert.match(tweet, /explorer\.solana\.com\/tx\/txSigLong\?cluster=devnet/)
})
