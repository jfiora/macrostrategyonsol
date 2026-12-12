import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useMobileWallet } from '@wallet-ui/react-native-kit'
import * as Notifications from 'expo-notifications'
import { useSyncExternalStore } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { DaylightCard } from '@/features/design/ui/macro-brand-lockup'
import { brand, colors, fonts, radii } from '@/theme/theme'
import { DEVICE_FOLLOWS, followSnapshot, readFollowed, subscribeFollows } from './data-access/follow-store'
import { useFollowSync } from './use-follow-sync'

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldPlaySound: false,
    shouldSetBadge: false,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
})

export function FollowFeature({ assetId }: { assetId: string }) {
  const wallet = useMobileWallet()
  const account = wallet.account
  const address = account ? String(account.address) : DEVICE_FOLLOWS
  const version = useSyncExternalStore(subscribeFollows, followSnapshot, followSnapshot)
  const following = version >= 0 ? readFollowed(address, assetId) || readFollowed(DEVICE_FOLLOWS, assetId) : false

  const { busyAsset, error, toggleFollow } = useFollowSync()
  const busy = busyAsset === assetId

  return (
    <DaylightCard style={styles.card}>
      <View style={styles.row}>
        <View style={styles.textCol}>
          <Text style={styles.title}>{following ? 'On your list' : 'Add to your list'}</Text>
          <Text style={styles.body}>
            {account
              ? 'Shows this name in your swipe deck, and pings you when the read changes or a call resolves.'
              : 'Shows this name in your swipe deck. Connect a wallet to get the ping on this phone.'}
          </Text>
        </View>
        <Pressable
          accessibilityLabel={following ? 'Remove from your list' : 'Add to your list'}
          accessibilityRole="button"
          disabled={busy}
          onPress={() => void toggleFollow(assetId, !following, { registerPush: true })}
          style={({ pressed }) => [
            styles.button,
            following ? styles.buttonOn : styles.buttonOff,
            busy ? styles.busy : null,
            pressed ? styles.pressed : null,
          ]}
        >
          <MaterialIcons
            color={following ? '#FFFFFF' : brand.ember}
            name={following ? 'star' : 'star-border'}
            size={18}
          />
          <Text style={[styles.buttonLabel, { color: following ? '#FFFFFF' : colors.onSurface }]}>
            {busy ? 'Saving…' : following ? 'Added' : 'Add'}
          </Text>
        </Pressable>
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </DaylightCard>
  )
}

const styles = StyleSheet.create({
  body: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12.5, lineHeight: 17, marginTop: 2 },
  busy: { opacity: 0.5 },
  button: {
    alignItems: 'center',
    borderRadius: radii.full,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 5,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  buttonLabel: { fontFamily: fonts.labelBold, fontSize: 13 },
  buttonOff: { backgroundColor: colors.surfaceContainerLow, borderColor: colors.hairline },
  buttonOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  card: { gap: 8 },
  error: { color: colors.warning, fontFamily: fonts.body, fontSize: 12 },
  pressed: { opacity: 0.9, transform: [{ scale: 0.96 }] },
  row: { alignItems: 'center', flexDirection: 'row', gap: 12, justifyContent: 'space-between' },
  textCol: { flex: 1 },
  title: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 16 },
})
