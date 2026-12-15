import { createMMKV } from 'react-native-mmkv'

import { isCallExpired, readStoredCall, resolveLocalCall, type StoredCall } from '@/lib/call'

const storage = createMMKV({ id: 'local-calls' })
const MAX_CALLS_PER_WALLET = 100

let version = 0
const listeners = new Set<() => void>()

function emit() {
  version += 1
  for (const listener of listeners) listener()
}

function walletKey(address: string): string {
  return `wallet-calls:${address}`
}

function parseList(raw: string | undefined): StoredCall[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: StoredCall[] = []
    for (const item of parsed) {
      try {
        out.push(readStoredCall(item))
      } catch {
        // Ignore malformed legacy entries safely.
      }
    }
    return out
  } catch {
    return []
  }
}

export function subscribeLocalCalls(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function localCallsSnapshot(): number {
  return version
}

/** Returns all locally stored onchain calls for a wallet, newest first. */
export function listLocalCalls(address: string): StoredCall[] {
  if (!address) return []
  return parseList(storage.getString(walletKey(address))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}

/** Returns all locally stored onchain calls across wallets on this device, newest first. */
export function listAllLocalCalls(): StoredCall[] {
  const byId = new Map<string, StoredCall>()
  for (const key of storage.getAllKeys()) {
    if (!key.startsWith('wallet-calls:')) continue
    for (const call of parseList(storage.getString(key))) {
      byId.set(call.id, call)
    }
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}

/** Persists a newly sealed or updated onchain call in MMKV without requiring a backend database. */
export function saveLocalCall(call: StoredCall): void {
  if (!call.address || !call.id) return
  const existing = listLocalCalls(call.address).filter((item) => item.id !== call.id)
  const next = [call, ...existing].slice(0, MAX_CALLS_PER_WALLET)
  storage.set(walletKey(call.address), JSON.stringify(next))
  emit()
}

/**
 * Resolves any expired open calls for the given wallet (or all wallets when address is empty)
 * using live CoinGecko prices from `api-rs`. Returns the number of newly resolved calls.
 */
export function resolveExpiredLocalCalls(
  address: string,
  priceByAsset: Map<string, number>,
  nowMs: number = Date.now(),
): number {
  const keys = address
    ? [walletKey(address)]
    : storage.getAllKeys().filter((key) => key.startsWith('wallet-calls:'))

  let resolvedCount = 0
  for (const key of keys) {
    const list = parseList(storage.getString(key))
    if (list.length === 0) continue
    let changed = false
    const updated = list.map((call) => {
      if (!isCallExpired(call, nowMs)) return call
      const price = priceByAsset.get(call.asset)
      const next = resolveLocalCall(call, price, nowMs)
      if (next !== call) {
        changed = true
        resolvedCount += 1
      }
      return next
    })
    if (changed) {
      storage.set(key, JSON.stringify(updated))
    }
  }
  if (resolvedCount > 0) emit()
  return resolvedCount
}
