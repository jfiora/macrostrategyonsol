// Keep in step with scripts/release-urls.mjs (the release APK preflight).
// The API base URL comes from the build environment (EXPO_PUBLIC_API_URL), never from source.
// It must point at a public api-rs deployment; no CoinGecko key is ever sent from the app.
// A release build drops cleartext and loopback origins, so the APK cannot point at localhost.

export function normalizeBaseUrl(raw: string | null | undefined): string | null {
  const value = raw?.trim()
  if (!value) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.search || url.hash || url.username || url.password) return null
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

// True for emulator, LAN, and localhost names. A release APK must not ship these.
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (host === '::1' || host === '0.0.0.0') return true
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  const parts = match.slice(1).map(Number)
  if (parts.some((part) => part > 255)) return false
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

// `release` is true for a store/release APK. Dev builds still accept the emulator's cleartext URL.
export function releaseBaseUrl(raw: string | null | undefined, release: boolean): string | null {
  const normalized = normalizeBaseUrl(raw)
  if (!normalized || !release) return normalized
  const url = new URL(normalized)
  if (url.protocol !== 'https:') return null
  if (isPrivateHost(url.hostname)) return null
  return normalized
}

export function apiUrl(base: string, path: string): string {
  return `${base}${path.startsWith('/') ? path : `/${path}`}`
}

// Expo sets __DEV__. Node (unit tests) does not, and that path is treated as a release check.
const releaseBuild = typeof __DEV__ === 'undefined' || !__DEV__

// Dev builds fall back to the local host API/social seen from the Android emulator (10.0.2.2).
// Release builds never fall back to loopback and require an explicit public https EXPO_PUBLIC_* URL.
const DEV_LOCAL_API_URL = 'http://10.0.2.2:8787'
const DEV_LOCAL_SOCIAL_URL = 'http://10.0.2.2:8790'

// Expo inlines EXPO_PUBLIC_* at build time only with this exact dotted access.
export const API_BASE_URL = releaseBaseUrl(
  process.env.EXPO_PUBLIC_API_URL || (releaseBuild ? undefined : DEV_LOCAL_API_URL),
  releaseBuild,
)
// social accepts POST /calls. It is a different origin from the GET-only web proxy.
export const SOCIAL_BASE_URL = releaseBaseUrl(
  process.env.EXPO_PUBLIC_SOCIAL_URL || (releaseBuild ? undefined : DEV_LOCAL_SOCIAL_URL),
  releaseBuild,
)
