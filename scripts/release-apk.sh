#!/usr/bin/env bash
set -euo pipefail

# Builds the MacroStrategy release APK.
# EXPO_PUBLIC_API_URL must be a public https origin (e.g. Render / Cloud Run).
# Loopback and cleartext are refused, so the APK cannot point at localhost.
# The CoinGecko key is not an input and is not inlined.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ -z "${EXPO_PUBLIC_API_URL:-}" ]]; then
  echo "Set EXPO_PUBLIC_API_URL to a public https origin (e.g. https://your-api.onrender.com)." >&2
  exit 1
fi

CHECKED="$(node --input-type=module -e '
import { releaseBaseUrl } from "./scripts/release-urls.mjs"
const url = releaseBaseUrl(process.env.EXPO_PUBLIC_API_URL, true)
if (!url) {
  console.error("EXPO_PUBLIC_API_URL must be a public https origin. Loopback and cleartext are refused.")
  process.exit(1)
}
console.log(url)
')"
export EXPO_PUBLIC_API_URL="$CHECKED"

if [[ -n "${EXPO_PUBLIC_DEVNET_RPC:-}" ]]; then
  RPC="$(node --input-type=module -e '
import { releaseBaseUrl } from "./scripts/release-urls.mjs"
const url = releaseBaseUrl(process.env.EXPO_PUBLIC_DEVNET_RPC, true)
if (!url) {
  console.error("EXPO_PUBLIC_DEVNET_RPC must be a public https endpoint with no query string.")
  process.exit(1)
}
console.log(url)
')"
  export EXPO_PUBLIC_DEVNET_RPC="$RPC"
fi

echo "api $EXPO_PUBLIC_API_URL"

cd "$ROOT/mobile"
if [[ ! -d node_modules ]]; then
  npm ci
fi

exec npx expo run:android --variant release
