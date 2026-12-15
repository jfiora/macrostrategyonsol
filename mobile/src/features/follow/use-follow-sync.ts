import { useMobileWallet } from '@wallet-ui/react-native-kit'
import * as Haptics from 'expo-haptics'
import { useCallback } from 'react'

import { DEVICE_FOLLOWS, saveFollowed } from './data-access/follow-store'

/**
 * Local-first Brief pin hook (zero external social server dependency).
 * Updates MMKV follows immediately with tactile feedback.
 */
export function useFollowSync() {
  const wallet = useMobileWallet()
  const account = wallet.account
  const address = account ? String(account.address) : DEVICE_FOLLOWS

  const toggleFollow = useCallback(
    async (assetId: string, next: boolean, _opts?: { registerPush?: boolean }) => {
      if (!assetId) return
      saveFollowed(address, assetId, next)
      if (address !== DEVICE_FOLLOWS) {
        saveFollowed(DEVICE_FOLLOWS, assetId, next)
      }
      void Haptics.selectionAsync()
    },
    [address],
  )

  return {
    address,
    busyAsset: null as string | null,
    error: null as string | null,
    pushStatus: 'local-only' as const,
    toggleFollow,
  }
}
