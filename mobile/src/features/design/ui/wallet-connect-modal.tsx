import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import type { Address } from '@solana/kit'
import { useMobileWallet } from '@wallet-ui/react-native-kit'
import { useRouter } from 'expo-router'
import { useState } from 'react'
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native'

import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { useSkrDomain } from '@/features/seeker/use-skr-domain'
import { useGetBalance } from '@/features/wallet/data-access/use-get-balance'
import { DevnetFaucetButton } from '@/features/wallet/ui/devnet-faucet-button'
import { ellipsify } from '@/features/wallet/util/ellipsify'
import { formatError } from '@/features/wallet/util/format-error'
import { brand, colors, fonts, radii } from '@/theme/theme'
import { PhantomMark } from './macro-brand-lockup'

function WalletBalanceValue({ address }: { address: Address }) {
  const balance = useGetBalance(address)
  const val = balance.data?.value
  const text =
    val !== undefined ? `${(Number(val) / 1_000_000_000).toFixed(4)} SOL` : balance.isPending ? 'Loading…' : '— SOL'
  return (
    <Text selectable style={styles.balanceValue}>
      {text}
    </Text>
  )
}

/**
 * Phantom / Mobile Wallet Adapter Connect Modal matching PhantomWalletModal.tsx.
 * Uses real `@wallet-ui/react-native-kit` MWA connection + `useGetBalance`.
 */
export function WalletConnectModal({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const router = useRouter()
  const wallet = useMobileWallet()
  const { cluster } = useAppCluster()
  const account = wallet.account
  const address = account ? String(account.address) : ''
  const skrDomain = useSkrDomain(address)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleConnect() {
    setBusy(true)
    setError(null)
    try {
      await wallet.connect()
      onClose()
    } catch (err) {
      setError(formatError(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDisconnect() {
    setBusy(true)
    setError(null)
    try {
      await wallet.disconnect()
      onClose()
    } catch (err) {
      setError(formatError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal animationType="fade" onRequestClose={onClose} transparent visible={visible}>
      <Pressable onPress={onClose} style={styles.backdrop}>
        <Pressable onPress={() => {}} style={styles.card}>
          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <PhantomMark size={40} />
              <View>
                <View style={styles.titleRow}>
                  <Text style={styles.title}>Solana Wallet</Text>
                  <View style={styles.badge}>
                    <Text style={styles.badgeText}>MWA</Text>
                  </View>
                </View>
                <Text style={styles.subtitle}>
                  {account ? `Connected · ${cluster.label}` : 'Sign onchain Memo seals'}
                </Text>
              </View>
            </View>

            <Pressable accessibilityLabel="Close wallet dialog" onPress={onClose} style={styles.closeBtn}>
              <MaterialIcons color={colors.onSurfaceVariant} name="close" size={18} />
            </Pressable>
          </View>

          {account ? (
            <View style={styles.body}>
              <View style={styles.accountBox}>
                <View style={styles.accountTop}>
                  <View style={styles.statusRow}>
                    <View style={styles.greenDot} />
                    <Text style={styles.accountHandle}>
                      {skrDomain.data ? `${skrDomain.data} · ${ellipsify(address, 4)}` : ellipsify(address, 6)}
                    </Text>
                  </View>
                  <Text style={styles.clusterLabel}>{cluster.id}</Text>
                </View>

                <View style={styles.balanceRow}>
                  <View>
                    <Text style={styles.balanceLabel}>DEVNET BALANCE</Text>
                    <WalletBalanceValue address={account.address} />
                  </View>
                  <Pressable
                    onPress={() => {
                      onClose()
                      router.push('/settings/activity')
                    }}
                    style={styles.activityBtn}
                  >
                    <Text style={styles.activityBtnText}>Activity →</Text>
                  </Pressable>
                </View>
              </View>

              <View style={styles.memoRow}>
                <Text style={styles.memoLabel}>Memo Program v2 · Paper thesis proof</Text>
                <Text style={styles.readyText}>READY</Text>
              </View>

              <DevnetFaucetButton address={String(account.address)} compact />

              {error ? <Text style={styles.errorText}>{error}</Text> : null}

              <Pressable
                disabled={busy}
                onPress={() => void handleDisconnect()}
                style={({ pressed }) => [styles.disconnectBtn, pressed ? styles.pressed : null]}
              >
                <Text style={styles.disconnectText}>Disconnect Wallet</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.body}>
              <View style={styles.infoBox}>
                <Text style={styles.infoText}>
                  Connect your Solana Mobile wallet (Phantom, Solflare, or Seed Vault) to seal immutable Memo calls on
                  Devnet. If using Phantom, enable Settings → Developer Settings → Testnet Mode (Solana Devnet).
                </Text>
                <View style={styles.perksRow}>
                  <View style={styles.perk}>
                    <MaterialIcons color={colors.success} name="check-circle" size={14} />
                    <Text style={styles.perkText}>Non-custodial</Text>
                  </View>
                  <View style={styles.perk}>
                    <MaterialIcons color={colors.success} name="bolt" size={14} />
                    <Text style={styles.perkText}>400ms Solana</Text>
                  </View>
                </View>
              </View>

              {error ? <Text style={styles.errorBox}>{error}</Text> : null}

              <Pressable
                disabled={busy}
                onPress={() => void handleConnect()}
                style={({ pressed }) => [styles.connectBtn, pressed ? styles.pressed : null]}
              >
                <PhantomMark size={20} />
                <Text style={styles.connectText}>{busy ? 'Connecting…' : 'Connect Mobile Wallet'}</Text>
              </Pressable>
            </View>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  )
}

const styles = StyleSheet.create({
  accountBox: {
    backgroundColor: 'rgba(171, 159, 242, 0.14)',
    borderColor: 'rgba(171, 159, 242, 0.42)',
    borderRadius: radii.md,
    borderWidth: 1,
    gap: 10,
    padding: 14,
  },
  accountHandle: { color: brand.phantomPurple, fontFamily: fonts.monoBold, fontSize: 12 },
  accountTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  activityBtn: {
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: 'rgba(171, 159, 242, 0.5)',
    borderRadius: radii.full,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  activityBtnText: { color: brand.phantomPurple, fontFamily: fonts.labelBold, fontSize: 11.5 },
  backdrop: {
    alignItems: 'center',
    backgroundColor: 'rgba(39, 24, 23, 0.44)',
    flex: 1,
    justifyContent: 'center',
    padding: 16,
  },
  badge: {
    backgroundColor: 'rgba(171, 159, 242, 0.25)',
    borderRadius: radii.full,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  badgeText: { color: brand.phantomPurple, fontFamily: fonts.monoBold, fontSize: 10 },
  balanceLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10 },
  balanceRow: {
    alignItems: 'flex-end',
    borderTopColor: 'rgba(171, 159, 242, 0.28)',
    borderTopWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingTop: 10,
  },
  balanceValue: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 19, fontVariant: ['tabular-nums'] },
  body: { gap: 12 },
  card: {
    backgroundColor: 'rgba(255, 255, 255, 0.97)',
    borderColor: 'rgba(171, 159, 242, 0.5)',
    borderCurve: 'continuous',
    borderRadius: radii.lg,
    borderWidth: 1.5,
    boxShadow: '0 24px 60px rgba(81, 45, 168, 0.22)',
    gap: 16,
    maxWidth: 380,
    padding: 20,
    width: '100%',
  },
  closeBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainer,
    borderRadius: 999,
    height: 34,
    justifyContent: 'center',
    width: 34,
  },
  clusterLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  connectBtn: {
    alignItems: 'center',
    backgroundColor: brand.phantomPurple,
    borderRadius: radii.full,
    boxShadow: '0 10px 28px rgba(81, 45, 168, 0.28)',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'center',
    paddingVertical: 13,
  },
  connectText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 14 },
  disconnectBtn: {
    alignItems: 'center',
    backgroundColor: colors.errorContainer,
    borderColor: 'rgba(186, 26, 26, 0.3)',
    borderRadius: radii.full,
    borderWidth: 1,
    paddingVertical: 11,
  },
  disconnectText: { color: colors.primary, fontFamily: fonts.labelBold, fontSize: 13.5 },
  errorBox: {
    backgroundColor: colors.crimsonSoft,
    borderColor: colors.crimsonLine,
    borderRadius: radii.base,
    borderWidth: 1,
    color: colors.primary,
    fontFamily: fonts.body,
    fontSize: 12.5,
    padding: 10,
  },
  errorText: { color: colors.error, fontFamily: fonts.body, fontSize: 12 },
  greenDot: { backgroundColor: colors.success, borderRadius: 999, height: 8, width: 8 },
  header: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  headerLeft: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  infoBox: {
    backgroundColor: colors.surfaceContainerLow,
    borderRadius: radii.md,
    gap: 8,
    padding: 14,
  },
  infoText: { color: colors.onSurface, fontFamily: fonts.body, fontSize: 13, lineHeight: 18 },
  memoLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12 },
  memoRow: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLow,
    borderRadius: radii.base,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  perk: { alignItems: 'center', flexDirection: 'row', gap: 4 },
  perkText: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  perksRow: { flexDirection: 'row', gap: 16, paddingTop: 2 },
  pressed: { opacity: 0.9, transform: [{ scale: 0.97 }] },
  readyText: { color: colors.success, fontFamily: fonts.monoBold, fontSize: 11 },
  statusRow: { alignItems: 'center', flexDirection: 'row', gap: 6 },
  subtitle: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  title: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 17 },
  titleRow: { alignItems: 'center', flexDirection: 'row', gap: 6 },
})
