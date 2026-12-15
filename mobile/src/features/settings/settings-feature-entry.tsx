import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import type { Address } from '@solana/kit'
import { useMobileWallet } from '@wallet-ui/react-native-kit'
import Constants from 'expo-constants'
import { useRouter } from 'expo-router'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import {
  listLocalCalls,
  localCallsSnapshot,
  subscribeLocalCalls,
} from '@/features/call/data-access/local-calls-store'
import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { ChairmanFlame } from '@/features/design/ui/chairman-flame'
import { CyberDotsBackdrop, DaylightCard, PhantomMark, SheenSweep } from '@/features/design/ui/macro-brand-lockup'
import { WalletConnectModal } from '@/features/design/ui/wallet-connect-modal'
import { useSkrDomain } from '@/features/seeker/use-skr-domain'
import { ShellUiThemeSwitcher } from '@/features/shell/ui/shell-ui-theme-switcher'
import { useGetBalance } from '@/features/wallet/data-access/use-get-balance'
import { DevnetFaucetButton } from '@/features/wallet/ui/devnet-faucet-button'
import { ellipsify } from '@/features/wallet/util/ellipsify'
import { brand, colors, fonts, radii } from '@/theme/theme'
import packageJson from '../../../package.json'

function WalletSubBalance({ address, addressLabel }: { address: Address; addressLabel: string }) {
  const balance = useGetBalance(address)
  const val = balance.data?.value
  const sol = val !== undefined ? (Number(val) / 1_000_000_000).toFixed(3) : '—'
  return (
    <Text style={styles.walletCardSub}>
      {addressLabel} · {sol} SOL
    </Text>
  )
}

/**
 * Wallet & Settings Utility Screen (accessible via WalletConnectModal, hidden from main 3-tab dock).
 * Zero social backend or leaderboard dependencies.
 */
export function SettingsFeatureEntry() {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const wallet = useMobileWallet()
  const { cluster } = useAppCluster()
  const account = wallet.account
  const address = account ? String(account.address) : ''
  const [showWalletModal, setShowWalletModal] = useState(false)

  const appName = Constants.expoConfig?.name ?? 'MacroStrategy'
  const appVersion = packageJson.version
  const skrDomain = useSkrDomain(address)
  const callsVersion = useSyncExternalStore(subscribeLocalCalls, localCallsSnapshot, localCallsSnapshot)
  const myCalls = useMemo(() => (address && callsVersion >= 0 ? listLocalCalls(address) : []), [address, callsVersion])

  const displayHandle = address
    ? skrDomain.data
      ? `${skrDomain.data} · ${ellipsify(address, 4)}`
      : ellipsify(address, 4)
    : 'Guest Desk'

  return (
    <View style={styles.screen}>
      <CyberDotsBackdrop />

      <View style={[styles.stickyHeader, { paddingTop: insets.top + 8 }]}>
        <View style={styles.headerRow}>
          <View style={styles.headerLeft}>
            <ChairmanFlame size="md" variant="stamp" />
            <View style={styles.headerIdentity}>
              <Text numberOfLines={1} style={styles.headerTitle}>
                {displayHandle}
              </Text>
              <Text style={styles.headerSub}>
                {cluster.label} · {myCalls.length} onchain calls
              </Text>
            </View>
          </View>

          <Pressable
            onPress={() => setShowWalletModal(true)}
            style={[styles.walletPill, account ? styles.walletPillConnected : styles.walletPillIdle]}
          >
            <PhantomMark size={16} />
            <Text style={[styles.walletPillText, { color: account ? brand.phantomPurple : '#FFFFFF' }]}>
              {account ? ellipsify(address, 3) : 'Connect'}
            </Text>
          </Pressable>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={[styles.scrollBody, { paddingBottom: insets.bottom + 40 }]}
        showsVerticalScrollIndicator={false}
      >
        <DaylightCard crimsonBorder style={styles.card}>
          <SheenSweep />
          <View style={styles.rowBetween}>
            <View style={styles.walletInfo}>
              <Text style={styles.cardTitle}>Solana Mobile Wallet</Text>
              {account ? (
                <WalletSubBalance
                  address={account.address}
                  addressLabel={skrDomain.data ? `${skrDomain.data} · ${ellipsify(address, 4)}` : ellipsify(address, 6)}
                />
              ) : (
                <Text style={styles.walletCardSub}>Connect Phantom, Solflare, or Seed Vault (Devnet)</Text>
              )}
            </View>
            <Pressable onPress={() => setShowWalletModal(true)} style={styles.actionBtn}>
              <Text style={styles.actionBtnText}>{account ? 'Manage' : 'Connect'}</Text>
            </Pressable>
          </View>

          {account ? <DevnetFaucetButton address={address} compact /> : null}
        </DaylightCard>

        <DaylightCard style={styles.card}>
          <Pressable onPress={() => router.push('/settings/activity')} style={styles.navRow}>
            <View style={styles.navLeft}>
              <MaterialIcons color={colors.primary} name="receipt-long" size={20} />
              <View>
                <Text style={styles.navTitle}>Onchain Activity</Text>
                <Text style={styles.navSub}>Inspect your Solana Devnet signatures</Text>
              </View>
            </View>
            <MaterialIcons color={colors.onSurfaceVariant} name="chevron-right" size={20} />
          </Pressable>

          <View style={styles.divider} />

          <Pressable onPress={() => router.push('/settings/cluster')} style={styles.navRow}>
            <View style={styles.navLeft}>
              <MaterialIcons color={colors.primary} name="hub" size={20} />
              <View>
                <Text style={styles.navTitle}>Cluster</Text>
                <Text style={styles.navSub}>{cluster.label} (Devnet only)</Text>
              </View>
            </View>
            <MaterialIcons color={colors.onSurfaceVariant} name="chevron-right" size={20} />
          </Pressable>
        </DaylightCard>

        <ShellUiThemeSwitcher />

        <Text style={styles.footer}>
          {appName} v{appVersion} · Data by CoinGecko API · Paper calls on Solana Devnet.
        </Text>
      </ScrollView>

      <WalletConnectModal onClose={() => setShowWalletModal(false)} visible={showWalletModal} />
    </View>
  )
}

const styles = StyleSheet.create({
  actionBtn: {
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  actionBtnText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 12.5 },
  card: { gap: 12, overflow: 'hidden' },
  cardTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 16 },
  divider: { backgroundColor: colors.hairline, height: 1 },
  footer: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.mono,
    fontSize: 10.5,
    marginTop: 8,
    textAlign: 'center',
  },
  headerIdentity: { flex: 1 },
  headerLeft: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 10 },
  headerRow: { alignItems: 'center', flexDirection: 'row', gap: 10, justifyContent: 'space-between' },
  headerSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  headerTitle: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 17 },
  navLeft: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  navRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 },
  navSub: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12 },
  navTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 14.5 },
  rowBetween: { alignItems: 'center', flexDirection: 'row', gap: 12, justifyContent: 'space-between' },
  screen: { backgroundColor: colors.background, flex: 1 },
  scrollBody: { gap: 14, paddingHorizontal: 16, paddingTop: 14 },
  stickyHeader: {
    backgroundColor: 'rgba(255, 255, 255, 0.92)',
    borderBottomColor: colors.hairline,
    borderBottomWidth: 1,
    paddingBottom: 10,
    paddingHorizontal: 16,
  },
  walletCardSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11.5, marginTop: 2 },
  walletInfo: { flex: 1 },
  walletPill: {
    alignItems: 'center',
    borderRadius: radii.full,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  walletPillConnected: {
    backgroundColor: 'rgba(171, 159, 242, 0.16)',
    borderColor: 'rgba(171, 159, 242, 0.45)',
  },
  walletPillIdle: {
    backgroundColor: brand.phantomPurple,
    borderColor: brand.phantomPurple,
  },
  walletPillText: { fontFamily: fonts.monoBold, fontSize: 11.5 },
})
