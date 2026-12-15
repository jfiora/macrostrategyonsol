// Paper call: hash of {asset, side, CoinGecko price, time, expiry, horizon, bandPct}.
// Supports v1 (2-sig) and v2 (1-sig devnet Memo auth) matching api-rs/src/social.rs.

import { EMPTY, usd } from './format.ts'
import { apiUrl } from './config.ts'
import { canonical, memoFor, memoV2For, sha256Hex, type Json } from './verify.ts'

export type CallSide = 'long' | 'short' | 'range' | 'wait'
export type SealableSide = 'long' | 'short' | 'range'
export type CallKind = 'crypto' | 'rwa'
export type CallResult = 'win' | 'loss' | 'flat'
export type CallHorizon = '15m' | '1h' | '4h' | '24h'

export const HORIZONS: CallHorizon[] = ['15m', '1h', '4h', '24h']

export const HORIZON_MS: Record<CallHorizon, number> = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '4h': 4 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
}

export const CALL_TTL_MS = HORIZON_MS['1h']
export const AUTH_TTL_SEC = 10 * 60
export const MIN_BAND_PCT = 0.0035
export const MAX_BAND_PCT = 0.5
export const DEFAULT_BAND_PCT = 0.008
export const DEVNET_FAUCET_URL = 'https://faucet.solana.com'

export type CallTerms = {
  asset: string
  side: CallSide
  price: number
  at: string
  expiresAt: string
  horizon: CallHorizon
  bandPct?: number
}

export type StoredCall = {
  id: string
  address: string
  asset: string
  ticker?: string
  side: CallSide
  price: number | null
  at: string
  expiresAt: string
  tx: string
  memo: string
  kind: CallKind
  horizon: CallHorizon
  bandPct: number | null
  result: CallResult | null
  resolvePrice: number | null
  resolveProxy: boolean
  cluster: 'devnet'
  paper: true
}

export class SocialError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'SocialError'
    this.status = status
  }
}

/** A missing, non-finite, or non-positive price cannot be sealed and never becomes 0. */
export function hasSealablePrice(price: number | null | undefined): price is number {
  return typeof price === 'number' && Number.isFinite(price) && price > 0
}

export function nowMs(): number {
  return Date.now()
}

/**
 * Computes a deterministic Range band percentage from ATR_14 and the selected horizon,
 * floored at MIN_BAND_PCT (0.35%) and capped at MAX_BAND_PCT (50%).
 */
export function computeRangeBandPct(
  price: number | null | undefined,
  atr: number | null | undefined,
  horizon: CallHorizon = '1h',
): number {
  const scale = horizon === '15m' ? 0.4 : horizon === '1h' ? 0.65 : horizon === '4h' ? 1.0 : 1.5
  let raw = DEFAULT_BAND_PCT * (horizon === '15m' ? 0.75 : horizon === '1h' ? 1.0 : horizon === '4h' ? 1.5 : 2.2)
  if (hasSealablePrice(price) && typeof atr === 'number' && Number.isFinite(atr) && atr > 0) {
    raw = (atr / price) * scale
  }
  const clamped = Math.min(MAX_BAND_PCT, Math.max(MIN_BAND_PCT, raw))
  return Math.round(clamped * 10_000) / 10_000
}

export function formatBandPct(bandPct: number | null | undefined): string {
  if (typeof bandPct !== 'number' || !Number.isFinite(bandPct) || bandPct <= 0) return EMPTY
  return `±${(bandPct * 100).toFixed(2).replace(/\.?0+$/, '')}%`
}

export function resolutionRuleText(args: {
  side: SealableSide
  horizon: CallHorizon
  price: number | null | undefined
  bandPct?: number | null
}): string {
  const p = shownPrice(args.price)
  if (args.side === 'range') {
    const band = formatBandPct(args.bandPct ?? DEFAULT_BAND_PCT)
    return `${args.horizon} Range: Confirmed if expiry stays within ${band} of ${p}`
  }
  if (args.side === 'long') {
    return `${args.horizon} Bullish: Confirmed if expiry print is above ${p}`
  }
  return `${args.horizon} Bearish: Confirmed if expiry print is below ${p}`
}

export function draftCall(input: {
  asset: string
  side: CallSide
  price: number | null | undefined
  nowMs: number
  horizon?: CallHorizon
  bandPct?: number
}): CallTerms | null {
  if (!input.asset || input.asset.length > 80) return null
  if (!hasSealablePrice(input.price)) return null
  const horizon: CallHorizon = input.horizon ?? '1h'
  const ttlMs = HORIZON_MS[horizon]
  if (!ttlMs) return null
  const terms: CallTerms = {
    asset: input.asset,
    side: input.side,
    price: input.price,
    at: new Date(input.nowMs).toISOString(),
    expiresAt: new Date(input.nowMs + ttlMs).toISOString(),
    horizon,
  }
  if (input.side === 'range') {
    const band = input.bandPct ?? DEFAULT_BAND_PCT
    if (!Number.isFinite(band) || band < MIN_BAND_PCT || band > MAX_BAND_PCT) return null
    terms.bandPct = band
  }
  return terms
}

export function termsJson(terms: CallTerms): Json {
  const obj: Record<string, Json> = {
    asset: terms.asset,
    at: terms.at,
    expiresAt: terms.expiresAt,
    price: terms.price,
    side: terms.side,
  }
  if (terms.side === 'range' && terms.bandPct != null) {
    obj.bandPct = terms.bandPct
  }
  return obj
}

export function signedPayload(
  terms: CallTerms,
  extra: { nonce: string; exp: number; tx: string; kind?: CallKind; engine?: CallSide },
): Json {
  const payload: Record<string, Json> = {
    asset: terms.asset,
    at: terms.at,
    exp: extra.exp,
    expiresAt: terms.expiresAt,
    nonce: extra.nonce,
    price: terms.price,
    side: terms.side,
    tx: extra.tx,
    v: 1,
  }
  if (terms.horizon !== '1h') payload.horizon = terms.horizon
  if (terms.side === 'range' && terms.bandPct != null) payload.bandPct = terms.bandPct
  if (extra.kind) payload.kind = extra.kind
  if (extra.engine) payload.engine = extra.engine
  return payload
}

/**
 * Builds the 1-signature Memo v2 pre-image (all payload fields except `tx` and `v`).
 * Matches `api-rs/src/social.rs` `check_payload(..., memo_v2: true)`.
 */
export function v2MemoTerms(
  terms: CallTerms,
  extra: { nonce: string; exp: number; kind?: CallKind; engine?: CallSide },
): Record<string, Json> {
  const map: Record<string, Json> = {
    asset: terms.asset,
    at: terms.at,
    exp: extra.exp,
    expiresAt: terms.expiresAt,
    horizon: terms.horizon,
    nonce: extra.nonce,
    price: terms.price,
    side: terms.side,
  }
  if (terms.side === 'range' && terms.bandPct != null) map.bandPct = terms.bandPct
  if (extra.kind) map.kind = extra.kind
  if (extra.engine) map.engine = extra.engine
  return map
}

export async function memoForTerms(terms: CallTerms): Promise<string> {
  return memoFor(await sha256Hex(canonical(termsJson(terms))))
}

export async function memoV2ForTerms(
  terms: CallTerms,
  extra: { nonce: string; exp: number; kind?: CallKind; engine?: CallSide },
): Promise<string> {
  return memoV2For(await sha256Hex(canonical(v2MemoTerms(terms, extra))))
}

export function v2CallRequest(args: {
  address: string
  terms: CallTerms
  nonce: string
  exp: number
  tx: string
  kind?: CallKind
  engine?: CallSide
}): { address: string; payload: Record<string, Json> } {
  const preimage = v2MemoTerms(args.terms, {
    nonce: args.nonce,
    exp: args.exp,
    kind: args.kind,
    engine: args.engine,
  })
  return {
    address: args.address,
    payload: {
      ...preimage,
      tx: args.tx,
      v: 2,
    },
  }
}

export function randomNonce(): string {
  const bytes = new Uint8Array(16)
  const cryptoObj = globalThis.crypto
  if (!cryptoObj?.getRandomValues) throw new Error('No random source.')
  cryptoObj.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function shownPrice(price: number | null | undefined): string {
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return EMPTY
  return usd(price)
}

export function sideLabel(side: string | null | undefined): string {
  if (side === 'long') return 'Bullish'
  if (side === 'short') return 'Bearish'
  if (side === 'range') return 'Range'
  if (side === 'wait') return 'Wait'
  return EMPTY
}

export function resultLabel(result: string | null | undefined): string {
  if (result === 'win') return 'Confirmed'
  if (result === 'loss') return 'Missed'
  if (result === 'flat') return 'Flat'
  return EMPTY
}

export function whenText(iso: string | null | undefined): string {
  if (!iso) return EMPTY
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return EMPTY
  return `${new Date(time).toLocaleString('en-US', { timeZone: 'UTC', hour12: false })} UTC`
}

export function computeCallDelta(call: StoredCall, markPrice: number | null): number | null {
  const exit = call.resolvePrice ?? markPrice
  if (!call.price || call.price <= 0 || !exit || exit <= 0) return null
  const raw = ((exit - call.price) / call.price) * 100
  if (call.side === 'long') return raw
  if (call.side === 'short') return -raw
  if (call.side === 'range') {
    // Show signed price move for range calls (band comparison determines win/loss)
    return raw
  }
  return -Math.abs(raw)
}

export function isDevnetRpc(url: string | null | undefined): boolean {
  const lower = url?.trim().toLowerCase() ?? ''
  return lower.startsWith('https://') && lower.includes('devnet') && !lower.includes('mainnet')
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export async function requestDevnetAirdrop(args: {
  rpcUrl: string
  address: string
  lamports?: number
  fetchImpl?: FetchLike
}): Promise<string> {
  if (!isDevnetRpc(args.rpcUrl)) {
    throw new Error('Airdrops are available on Solana devnet only.')
  }
  const fetchImpl = args.fetchImpl ?? fetch
  const lamports = args.lamports ?? 1_000_000_000
  const response = await fetchImpl(args.rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'requestAirdrop',
      params: [args.address, lamports],
    }),
  })
  const body = (await response.json().catch(() => null)) as {
    result?: string
    error?: { message?: string; code?: number }
  } | null
  if (!response.ok || body?.error) {
    const msg = body?.error?.message || `Devnet faucet returned ${response.status}.`
    throw new Error(msg)
  }
  if (typeof body?.result !== 'string' || !body.result) {
    throw new Error('Devnet faucet did not return a signature.')
  }
  return body.result
}

export async function waitForConfirmation(args: {
  rpcUrl: string
  signature: string
  fetchImpl?: FetchLike
  sleep?: (ms: number) => Promise<void>
  tries?: number
}): Promise<void> {
  const fetchImpl = args.fetchImpl ?? fetch
  const sleep = args.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const tries = args.tries ?? 15
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const response = await fetchImpl(args.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getSignatureStatuses',
          params: [[args.signature], { searchTransactionHistory: true }],
        }),
      })
      const body = (await response.json().catch(() => null)) as {
        result?: { value?: ({ confirmationStatus?: string; err?: unknown } | null)[] }
      } | null
      const status = body?.result?.value?.[0]
      if (status?.err) throw new Error('The memo transaction failed on devnet.')
      if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) return
    } catch (err) {
      if (err instanceof Error && err.message === 'The memo transaction failed on devnet.') throw err
      // Ignore transient DNS/network blips during app-switch resume and retry.
    }
    await sleep(1000)
  }
  throw new Error('The memo transaction was not confirmed yet. Try again in a moment.')
}

function messageFrom(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'message' in body && typeof body.message === 'string' && body.message) {
    return body.message
  }
  return `The call service answered ${status}.`
}

function readHorizon(value: unknown): CallHorizon {
  if (value === '15m' || value === '1h' || value === '4h' || value === '24h') return value
  return '1h'
}

function readBandPct(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function readStoredCall(value: unknown): StoredCall {
  if (!value || typeof value !== 'object') throw new Error('The call could not be read.')
  const record = value as Record<string, unknown>
  const side = record.side
  if (side !== 'long' && side !== 'short' && side !== 'range' && side !== 'wait') {
    throw new Error('The call could not be read.')
  }
  if (record.cluster !== 'devnet' || record.paper !== true) throw new Error('The call could not be read.')
  for (const key of ['id', 'address', 'asset', 'at', 'expiresAt', 'tx', 'memo'] as const) {
    if (typeof record[key] !== 'string' || record[key] === '') throw new Error('The call could not be read.')
  }
  const result = record.result
  if (result != null && result !== 'win' && result !== 'loss' && result !== 'flat') {
    throw new Error('The call could not be read.')
  }
  return {
    id: record.id as string,
    address: record.address as string,
    asset: record.asset as string,
    ticker: typeof record.ticker === 'string' && record.ticker ? record.ticker : undefined,
    side,
    price: readPrice(record.price),
    at: record.at as string,
    expiresAt: record.expiresAt as string,
    tx: record.tx as string,
    memo: record.memo as string,
    kind: record.kind === 'rwa' ? 'rwa' : 'crypto',
    horizon: readHorizon(record.horizon),
    bandPct: readBandPct(record.bandPct),
    result: result === 'win' || result === 'loss' || result === 'flat' ? result : null,
    resolvePrice: readPrice(record.resolvePrice),
    resolveProxy: record.resolveProxy === true,
    cluster: 'devnet',
    paper: true,
  }
}

/** Maps a chart timeframe (`15m`, `1h`, `4h`, `1d`, `1w`, `1M`) to the matching call horizon. */
export function tfToHorizon(tf: string | null | undefined): CallHorizon {
  if (tf === '15m' || tf === '1h' || tf === '4h') return tf
  return '24h'
}

/** Builds a locally stored onchain call directly from confirmed Solana Devnet Memo terms (no social server). */
export function createLocalCall(args: {
  id: string
  address: string
  terms: CallTerms
  ticker?: string
  tx: string
  memo: string
  kind: CallKind
}): StoredCall {
  return {
    id: args.id,
    address: args.address,
    asset: args.terms.asset,
    ticker: args.ticker?.trim() ? args.ticker.trim().toUpperCase() : undefined,
    side: args.terms.side,
    price: args.terms.price,
    at: args.terms.at,
    expiresAt: args.terms.expiresAt,
    tx: args.tx,
    memo: args.memo,
    kind: args.kind,
    horizon: args.terms.horizon,
    bandPct: args.terms.side === 'range' ? (args.terms.bandPct ?? DEFAULT_BAND_PCT) : null,
    result: null,
    resolvePrice: null,
    resolveProxy: false,
    cluster: 'devnet',
    paper: true,
  }
}

/** Evaluates a sealed call against the real CoinGecko price at or after expiry. */
export function judgeCall(call: StoredCall, expiryPrice: number | null | undefined): CallResult | null {
  if (!hasSealablePrice(call.price) || !hasSealablePrice(expiryPrice)) return null
  if (call.side === 'long') {
    return expiryPrice > call.price ? 'win' : expiryPrice < call.price ? 'loss' : 'flat'
  }
  if (call.side === 'short') {
    return expiryPrice < call.price ? 'win' : expiryPrice > call.price ? 'loss' : 'flat'
  }
  if (call.side === 'range') {
    const band = call.bandPct ?? DEFAULT_BAND_PCT
    const move = Math.abs((expiryPrice - call.price) / call.price)
    return move <= band ? 'win' : 'loss'
  }
  return 'flat'
}

/** True when an open call has reached or passed its expiry timestamp. */
export function isCallExpired(call: StoredCall, atMs: number = Date.now()): boolean {
  if (call.result != null) return false
  const exp = Date.parse(call.expiresAt)
  return Number.isFinite(exp) && exp <= atMs
}

/** Resolves an expired local call against a real CoinGecko price without mutating the input. */
export function resolveLocalCall(
  call: StoredCall,
  currentPrice: number | null | undefined,
  atMs: number = Date.now(),
): StoredCall {
  if (!isCallExpired(call, atMs) || !hasSealablePrice(currentPrice)) return call
  const result = judgeCall(call, currentPrice)
  if (!result) return call
  return {
    ...call,
    result,
    resolvePrice: currentPrice,
    resolveProxy: call.kind === 'rwa',
  }
}

/** Composes the X (Twitter) intent text for both open (just-sealed) and resolved onchain receipts. */
export function buildXShareText(args: {
  call: StoredCall
  ticker?: string
  markPrice?: number | null
  explorerUrl: string
}): string {
  const { call, explorerUrl } = args
  const displayTicker = (args.ticker || call.ticker || call.asset || 'ASSET').toUpperCase()
  const stance =
    call.side === 'long' ? 'LONG' : call.side === 'short' ? 'SHORT' : call.side === 'range' ? 'WAIT (RANGE)' : 'WAIT'
  const band = call.side === 'range' && call.bandPct ? ` ${formatBandPct(call.bandPct)}` : ''
  const outcome = call.result ? resultLabel(call.result).toUpperCase() : `SEALED ${call.horizon.toUpperCase()}`
  const exitPrice = call.resolvePrice ?? args.markPrice ?? null
  const priceLine =
    exitPrice != null && hasSealablePrice(exitPrice) && exitPrice !== call.price
      ? `Sealed ${shownPrice(call.price)} → ${shownPrice(exitPrice)}`
      : `Sealed at ${shownPrice(call.price)} (${call.horizon})`
  return [
    `MacroStrategy · Onchain Proof`,
    ``,
    `$${displayTicker} · ${stance}${band} · ${outcome}`,
    priceLine,
    `Solana Devnet Memo: ${explorerUrl}`,
    `Data by CoinGecko API · Paper call, not financial advice.`,
  ].join('\n')
}

function readPrice(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

export function readCallResponse(body: unknown): StoredCall {
  if (body && typeof body === 'object' && 'call' in body) {
    return readStoredCall((body as { call: unknown }).call)
  }
  return readStoredCall(body)
}

export async function submitCall(base: string, request: unknown, fetchImpl: FetchLike = fetch): Promise<StoredCall> {
  const response = await fetchImpl(apiUrl(base, '/calls'), {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(request),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new SocialError(messageFrom(body, response.status), response.status)
  return readCallResponse(body)
}

export async function fetchCall(base: string, id: string, fetchImpl: FetchLike = fetch): Promise<StoredCall> {
  const response = await fetchImpl(apiUrl(base, `/calls/${encodeURIComponent(id)}`), {
    headers: { accept: 'application/json' },
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new SocialError(messageFrom(body, response.status), response.status)
  return readStoredCall(body)
}

export async function fetchAddressCalls(
  base: string,
  address: string,
  status: 'all' | 'open' | 'resolved' = 'all',
  fetchImpl: FetchLike = fetch,
): Promise<StoredCall[]> {
  const path = `/calls?address=${encodeURIComponent(address)}&status=${encodeURIComponent(status)}`
  const response = await fetchImpl(apiUrl(base, path), {
    headers: { accept: 'application/json' },
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new SocialError(messageFrom(body, response.status), response.status)
  if (!body || typeof body !== 'object' || !Array.isArray((body as { calls?: unknown }).calls)) {
    throw new Error('The calls list could not be read.')
  }
  return (body as { calls: unknown[] }).calls.map((row) => readStoredCall(row))
}
