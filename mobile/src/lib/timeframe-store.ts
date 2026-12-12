import { createMMKV } from 'react-native-mmkv'
import { useSyncExternalStore } from 'react'

import { isMarketTf, type MarketTf } from './timeframe'

const storage = createMMKV({ id: 'market-tf' })
const KEY = 'tf'

function readStored(): MarketTf {
  const raw = storage.getString(KEY)
  return raw && isMarketTf(raw) ? raw : '1d'
}

let current: MarketTf = readStored()
const listeners = new Set<() => void>()

export function getMarketTf(): MarketTf {
  return current
}

export function setMarketTf(tf: MarketTf): void {
  if (tf === current) return
  current = tf
  storage.set(KEY, tf)
  for (const listener of listeners) listener()
}

export function subscribeMarketTf(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useMarketTf(): [MarketTf, (tf: MarketTf) => void] {
  const tf = useSyncExternalStore(subscribeMarketTf, getMarketTf, getMarketTf)
  return [tf, setMarketTf]
}
