import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import type { Address } from '@solana/kit'
import { useQueries, useQuery } from '@tanstack/react-query'
import { useMobileWallet } from '@wallet-ui/react-native-kit'
import Constants from 'expo-constants'
import { useRouter } from 'expo-router'
import { useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { listSavedCalls } from '@/features/call/data-access/social-client'
import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { ChairmanFlame } from '@/features/design/ui/chairman-flame'
import { CyberDotsBackdrop, DaylightCard, PhantomMark, SheenSweep } from '@/features/design/ui/macro-brand-lockup'
import { ShareReceiptModal } from '@/features/design/ui/share-receipt-modal'
import { WinRateRingSvg } from '@/features/design/ui/sparkline-svg'
import { WalletConnectModal } from '@/features/design/ui/wallet-connect-modal'
import { useScreener } from '@/features/screener/data-access/api-client'
import { useSeekerStatus, useVerifySeeker } from '@/features/seeker/use-seeker-sgt'
import { useSkrDomain } from '@/features/seeker/use-skr-domain'
import { ShellUiThemeSwitcher } from '@/features/shell/ui/shell-ui-theme-switcher'
import { useGetBalance } from '@/features/wallet/data-access/use-get-balance'
import { ellipsify } from '@/features/wallet/util/ellipsify'
import { formatError } from '@/features/wallet/util/format-error'
import { computeCallDelta, fetchAddressCalls, fetchCall, resultLabel, sideLabel, type StoredCall } from '@/lib/call'
import { SOCIAL_BASE_URL } from '@/lib/config'
import { EMPTY, signed } from '@/lib/format'
import { fetchBoard, fetchFeed } from '@/lib/track'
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
 * Me (Profile & Wallet Settings) Screen (Phase C.5):
 * - Displays reverse-resolved `.skr` domain beside truncated wallet address
 * - Server-verified Seeker Genesis Token (SGT) badge + SIWS verification action
 * - Full wallet call history recovered from `GET /calls?address=`
 * - Zero simulated toggles or mock widgets
 */
export function SettingsFeatureEntry() {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const wallet = useMobileWallet()
  const { cluster } = useAppCluster()
  const account = wallet.account
  const address = account ? String(account.address) : ''

  const [section, setSection] = useState<'overview' | 'settings'>('overview')
  const [showWalletModal, setShowWalletModal] = useState(false)
  const [shareCall, setShareCall] = useState<StoredCall | null>(null)
  const [sgtMessage, setSgtMessage] = useState<string | null>(null)

  const appName = Constants.expoConfig?.name ?? 'MacroStrategy'
  const appVersion = packageJson.version
  const screener = useScreener('all')
  const socialEnabled = SOCIAL_BASE_URL != null

  const skrDomain = useSkrDomain(address)
  const seekerStatus = useSeekerStatus(address)
  const verifySeeker = useVerifySeeker()

  const board = useQuery({
    queryKey: ['social-board', SOCIAL_BASE_URL],
    enabled: socialEnabled,
    queryFn: () => fetchBoard(SOCIAL_BASE_URL as string),
  })
  const feed = useQuery({
    queryKey: ['social-feed', SOCIAL_BASE_URL],
    enabled: socialEnabled,
    queryFn: () => fetchFeed(SOCIAL_BASE_URL as string),
  })
  const addressCalls = useQuery({
    queryKey: ['social-address-calls', SOCIAL_BASE_URL, address],
    enabled: socialEnabled && Boolean(address),
    queryFn: () => fetchAddressCalls(SOCIAL_BASE_URL as string, address, 'all'),
  })

  const savedEntries = useMemo(() => (address ? listSavedCalls(address) : []), [address])
  const myCallsQueries = useQueries({
    queries: savedEntries
      .filter((entry) => !(addressCalls.data ?? []).some((c) => c.id === entry.id))
      .map((entry) => ({
        queryKey: ['social-call', SOCIAL_BASE_URL, entry.id],
        enabled: socialEnabled,
        queryFn: () => fetchCall(SOCIAL_BASE_URL as string, entry.id),
      })),
  })

  const myCalls = useMemo(() => {
    const fromServer = addressCalls.data ?? []
    const fromQueries = myCallsQueries.map((q) => q.data).filter((c): c is StoredCall => Boolean(c))
    const fromFeed = (feed.data ?? []).filter((c) => address && c.address === address)
    const byId = new Map<string, StoredCall>()
    for (const c of [...fromServer, ...fromQueries, ...fromFeed]) byId.set(c.id, c)
    return [...byId.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  }, [address, addressCalls.data, feed.data, myCallsQueries])

  const myResolved = useMemo(() => myCalls.filter((c) => c.result != null), [myCalls])
  const myAuditor = useMemo(
    () => (address ? ((board.data?.auditors ?? []).find((a) => a.address === address) ?? null) : null),
    [address, board.data?.auditors],
  )
  const myRank = useMemo(() => {
    if (!address) return null
    const idx = (board.data?.auditors ?? []).findIndex((a) => a.address === address)
    return idx >= 0 ? idx + 1 : null
  }, [address, board.data?.auditors])

  const winRatePct =
    myAuditor && myAuditor.n > 0 && myAuditor.hitRate != null
      ? myAuditor.hitRate * 100
      : myResolved.length > 0
        ? (myResolved.filter((c) => c.result === 'win').length / myResolved.length) * 100
        : null

  const bestCall = useMemo(() => {
    let best: { call: StoredCall; pnl: number } | null = null
    for (const c of myResolved) {
      const pnl = computeCallDelta(c, null)
      if (pnl == null) continue
      if (!best || pnl > best.pnl) best = { call: c, pnl }
    }
    return best
  }, [myResolved])

  const priceByAsset = useMemo(() => {
    const map = new Map<string, number>()
    for (const r of screener.data?.rows ?? []) {
      if (r.price != null) map.set(r.id, r.price)
    }
    return map
  }, [screener.data])

  const isSeekerVerified = seekerStatus.data?.verified === true
  const displayHandle = address
    ? skrDomain.data
      ? `${skrDomain.data} · ${ellipsify(address, 4)}`
      : ellipsify(address, 4)
    : 'Guest Desk'

  async function handleVerifySeeker() {
    setSgtMessage(null)
    try {
      const res = await verifySeeker.mutateAsync()
      if (res.verified) {
        setSgtMessage('Seeker Genesis Token verified on Solana.')
      } else {
        setSgtMessage('No Seeker Genesis Token found in this wallet.')
      }
    } catch (err) {
      setSgtMessage(formatError(err))
    }
  }

  return (
    <View style={styles.screen}>
      <CyberDotsBackdrop />

      {/* Sticky Header */}
      <View style={[styles.stickyHeader, { paddingTop: insets.top + 8 }]}>
        <View style={styles.headerRow}>
          <View style={styles.headerLeft}>
            <ChairmanFlame size="md" variant="stamp" />
            <View style={styles.headerIdentity}>
              <View style={styles.handleRow}>
                <Text numberOfLines={1} style={styles.headerTitle}>
                  {displayHandle}
                </Text>
                {isSeekerVerified ? (
                  <View style={styles.seekerBadge}>
                    <MaterialIcons color="#FFFFFF" name="verified" size={12} />
                    <Text style={styles.seekerBadgeText}>Seeker</Text>
                  </View>
                ) : address ? (
                  <MaterialIcons color={colors.primary} name="verified" size={16} />
                ) : null}
              </View>
              <Text style={styles.headerSub}>
                {myRank != null ? `RANK #${myRank}` : cluster.label} · CONVICTION TREASURY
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
        contentContainerStyle={[styles.scrollBody, { paddingBottom: insets.bottom + 116 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* 2-Tab Segmented Switcher */}
        <View accessibilityRole="tablist" style={styles.tabTrack}>
          {(
            [
              { id: 'overview', label: 'Overview' },
              { id: 'settings', label: 'Wallet & Settings' },
            ] as const
          ).map((tab) => {
            const active = section === tab.id
            return (
              <Pressable
                key={tab.id}
                onPress={() => setSection(tab.id)}
                style={[styles.tabPill, active ? styles.tabPillActive : null]}
              >
                <Text style={[styles.tabLabel, active ? styles.tabLabelActive : styles.tabLabelIdle]}>{tab.label}</Text>
              </Pressable>
            )
          })}
        </View>

        {section === 'overview' ? (
          <View style={styles.stack}>
            {/* Hero Win-Rate Ring Card */}
            <DaylightCard crimsonBorder rail style={styles.heroCard}>
              <SheenSweep />
              <View style={styles.ringWrap}>
                <WinRateRingSvg pct={winRatePct} size={80} />
                <View style={styles.ringOverlay}>
                  <Text style={styles.ringPct}>{winRatePct != null ? `${winRatePct.toFixed(0)}%` : EMPTY}</Text>
                  <Text style={styles.ringSub}>N={myAuditor?.n ?? myResolved.length}</Text>
                </View>
              </View>

              <View style={styles.heroInfo}>
                <Text style={styles.heroKicker}>ONCHAIN RECORD · N={myAuditor?.n ?? myResolved.length}</Text>
                <Text style={styles.heroHeadline}>
                  {myResolved.length > 0
                    ? `${myResolved.filter((c) => c.result === 'win').length} Confirmed`
                    : 'No Resolved Theses Yet'}
                </Text>
                <Text style={styles.heroMeta}>
                  {cluster.label} · {myCalls.filter((c) => c.result == null).length} open theses
                </Text>
              </View>
            </DaylightCard>

            {/* Best Call Spotlight */}
            {bestCall ? (
              <DaylightCard crimsonBorder rail style={styles.bestCard}>
                <View style={styles.bestLeft}>
                  <Text style={styles.bestKicker}>TOP SEALED THESIS</Text>
                  <View style={styles.bestTitleRow}>
                    <Text style={styles.bestTicker}>${bestCall.call.asset.toUpperCase()}</Text>
                    <Text style={styles.bestPnl}>{signed(bestCall.pnl)}</Text>
                  </View>
                  <Text style={styles.bestMeta}>
                    {sideLabel(bestCall.call.side)} · {bestCall.call.horizon} · Memo {ellipsify(bestCall.call.tx, 4)}
                  </Text>
                </View>

                <Pressable onPress={() => setShareCall(bestCall.call)} style={styles.cardBtn}>
                  <MaterialIcons color="#FFFFFF" name="ios-share" size={16} />
                  <Text style={styles.cardBtnText}>Share</Text>
                </Pressable>
              </DaylightCard>
            ) : null}

            {/* Recent Sealed Receipts */}
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>Recent Sealed Theses</Text>
              <Text style={styles.sectionHint}>TAP TO SHARE</Text>
            </View>

            {myResolved.length === 0 ? (
              <DaylightCard style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>No sealed theses for this wallet</Text>
                <Text style={styles.emptySub}>
                  {account
                    ? 'Seal a 15m–24h paper thesis on any asset in Tape to build your verified onchain record.'
                    : 'Connect your Solana Mobile wallet to view your personal sealed theses.'}
                </Text>
              </DaylightCard>
            ) : (
              myResolved.slice(0, 8).map((call) => {
                const pnl = computeCallDelta(call, null)
                return (
                  <Pressable key={call.id} onPress={() => setShareCall(call)}>
                    <DaylightCard style={styles.receiptRow}>
                      <View>
                        <Text style={styles.receiptTitle}>
                          ${call.asset.toUpperCase()} · {sideLabel(call.side)}
                        </Text>
                        <Text style={styles.receiptMeta}>
                          {resultLabel(call.result).toUpperCase()} · {call.horizon} · {ellipsify(call.tx, 4)}
                        </Text>
                      </View>
                      <View style={styles.receiptRight}>
                        <Text
                          style={[
                            styles.receiptPnl,
                            { color: call.result === 'win' ? colors.success : colors.primary },
                          ]}
                        >
                          {pnl != null ? signed(pnl) : EMPTY}
                        </Text>
                        <MaterialIcons color={colors.onSurfaceVariant} name="ios-share" size={18} />
                      </View>
                    </DaylightCard>
                  </Pressable>
                )
              })
            )}
          </View>
        ) : (
          <View style={styles.stack}>
            {/* Dedicated Solana Wallet Card */}
            <DaylightCard style={styles.walletCard}>
              <View style={styles.walletCardTop}>
                <View style={styles.walletBrand}>
                  <PhantomMark size={38} />
                  <View>
                    <Text style={styles.walletCardTitle}>Solana Mobile Wallet</Text>
                    {account ? (
                      <WalletSubBalance address={account.address} addressLabel={ellipsify(address, 5)} />
                    ) : (
                      <Text style={styles.walletCardSub}>Not connected · Devnet ready</Text>
                    )}
                  </View>
                </View>

                <Pressable onPress={() => setShowWalletModal(true)} style={styles.manageBtn}>
                  <Text style={styles.manageBtnText}>{account ? 'Manage' : 'Connect'}</Text>
                </Pressable>
              </View>

              <View style={styles.walletCardFooter}>
                <Text style={styles.clusterSub}>Cluster: {cluster.label}</Text>
                <Pressable onPress={() => router.push('/settings/activity')}>
                  <Text style={styles.activityLink}>View Activity →</Text>
                </Pressable>
              </View>
            </DaylightCard>

            {/* Seeker Identity & Settings */}
            <DaylightCard style={styles.prefsCard}>
              <View style={styles.prefRow}>
                <View style={styles.prefLeft}>
                  <MaterialIcons
                    color={isSeekerVerified ? colors.success : colors.primary}
                    name="verified-user"
                    size={19}
                  />
                  <View style={styles.prefCol}>
                    <Text style={styles.prefLabel}>Seeker Genesis Token (SGT)</Text>
                    <Text style={styles.prefSub}>
                      {isSeekerVerified
                        ? 'Seeker Verified · Server-checked SGT'
                        : skrDomain.data
                          ? `Domain: ${skrDomain.data}`
                          : 'Sign in to verify Seeker hardware ownership'}
                    </Text>
                  </View>
                </View>
                {isSeekerVerified ? (
                  <View style={styles.verifiedPill}>
                    <Text style={styles.verifiedPillText}>VERIFIED</Text>
                  </View>
                ) : (
                  <Pressable
                    disabled={!account || !socialEnabled || verifySeeker.isPending}
                    onPress={() => void handleVerifySeeker()}
                    style={[
                      styles.verifyBtn,
                      !account || !socialEnabled || verifySeeker.isPending ? styles.disabled : null,
                    ]}
                  >
                    <Text style={styles.verifyBtnText}>{verifySeeker.isPending ? 'Checking…' : 'Verify'}</Text>
                  </Pressable>
                )}
              </View>

              {sgtMessage ? <Text style={styles.sgtMsg}>{sgtMessage}</Text> : null}

              <Pressable onPress={() => router.push('/settings/cluster')} style={[styles.prefRow, styles.prefBorder]}>
                <View style={styles.prefLeft}>
                  <MaterialIcons color={colors.primary} name="dns" size={19} />
                  <View>
                    <Text style={styles.prefLabel}>RPC Cluster</Text>
                    <Text style={styles.prefSub}>{cluster.id}</Text>
                  </View>
                </View>
                <MaterialIcons color={colors.onSurfaceVariant} name="chevron-right" size={20} />
              </Pressable>
            </DaylightCard>

            <ShellUiThemeSwitcher />
          </View>
        )}

        <Text style={styles.versionFooter}>
          {`${appName} v${appVersion}`} · Data by CoinGecko API · Not financial advice.
        </Text>
      </ScrollView>

      <WalletConnectModal onClose={() => setShowWalletModal(false)} visible={showWalletModal} />

      <ShareReceiptModal
        call={shareCall}
        markPrice={shareCall ? (priceByAsset.get(shareCall.asset) ?? null) : null}
        onClose={() => setShareCall(null)}
        onOpenEvidence={(assetId) => router.push({ pathname: '/screener/[id]', params: { id: assetId } })}
        visible={shareCall != null}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  activityLink: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 11.5 },
  bestCard: { alignItems: 'center', flexDirection: 'row', gap: 12, justifyContent: 'space-between' },
  bestKicker: { color: colors.success, fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 1 },
  bestLeft: { flex: 1, gap: 2 },
  bestMeta: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  bestPnl: { color: colors.success, fontFamily: fonts.monoBold, fontSize: 16, fontVariant: ['tabular-nums'] },
  bestTicker: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 20 },
  bestTitleRow: { alignItems: 'baseline', flexDirection: 'row', gap: 8 },
  cardBtn: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    boxShadow: '0 8px 20px rgba(147, 0, 25, 0.24)',
    flexDirection: 'row',
    gap: 5,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  cardBtnText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 12.5 },
  clusterSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  disabled: { opacity: 0.45 },
  emptyCard: { alignItems: 'center', gap: 4, paddingVertical: 22 },
  emptySub: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12.5, textAlign: 'center' },
  emptyTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 15.5 },
  handleRow: { alignItems: 'center', flexDirection: 'row', gap: 6 },
  headerIdentity: { flex: 1 },
  headerLeft: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 10 },
  headerRow: { alignItems: 'center', flexDirection: 'row', gap: 8, justifyContent: 'space-between' },
  headerSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  headerTitle: { color: colors.onSurface, flexShrink: 1, fontFamily: fonts.display, fontSize: 17 },
  heroCard: { alignItems: 'center', flexDirection: 'row', gap: 16, overflow: 'hidden', padding: 18 },
  heroHeadline: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 20 },
  heroInfo: { flex: 1, gap: 3 },
  heroKicker: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 1 },
  heroMeta: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  manageBtn: {
    backgroundColor: brand.phantomPurple,
    borderRadius: radii.full,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  manageBtnText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 12 },
  prefBorder: { borderTopColor: colors.hairline, borderTopWidth: 1, paddingTop: 12 },
  prefCol: { flex: 1 },
  prefLabel: { color: colors.onSurface, fontFamily: fonts.labelBold, fontSize: 14 },
  prefLeft: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 10 },
  prefRow: { alignItems: 'center', flexDirection: 'row', gap: 10, justifyContent: 'space-between' },
  prefSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  prefsCard: { gap: 12 },
  receiptMeta: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5, marginTop: 2 },
  receiptPnl: { fontFamily: fonts.monoBold, fontSize: 14.5, fontVariant: ['tabular-nums'] },
  receiptRight: { alignItems: 'center', flexDirection: 'row', gap: 8 },
  receiptRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', padding: 14 },
  receiptTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 15 },
  ringOverlay: { alignItems: 'center', justifyContent: 'center', position: 'absolute', inset: 0 },
  ringPct: { color: colors.success, fontFamily: fonts.monoBold, fontSize: 15, fontVariant: ['tabular-nums'] },
  ringSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 9 },
  ringWrap: { alignItems: 'center', height: 80, justifyContent: 'center', position: 'relative', width: 80 },
  screen: { backgroundColor: colors.background, flex: 1 },
  scrollBody: { gap: 16, paddingHorizontal: 16, paddingTop: 14 },
  sectionHead: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between' },
  sectionHint: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  sectionTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 15.5 },
  seekerBadge: {
    alignItems: 'center',
    backgroundColor: colors.success,
    borderRadius: radii.full,
    flexDirection: 'row',
    gap: 3,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  seekerBadgeText: { color: '#FFFFFF', fontFamily: fonts.monoBold, fontSize: 9.5 },
  sgtMsg: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  stack: { gap: 12 },
  stickyHeader: {
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
    borderBottomColor: colors.hairline,
    borderBottomWidth: 1,
    paddingBottom: 11,
    paddingHorizontal: 16,
  },
  tabLabel: { fontFamily: fonts.labelBold, fontSize: 13.5 },
  tabLabelActive: { color: colors.primary },
  tabLabelIdle: { color: colors.onSurfaceVariant },
  tabPill: { alignItems: 'center', borderRadius: radii.full, flex: 1, paddingVertical: 8 },
  tabPillActive: {
    backgroundColor: colors.surfaceContainerLowest,
    boxShadow: '0 2px 6px rgba(147, 0, 25, 0.08)',
  },
  tabTrack: {
    backgroundColor: colors.surfaceContainer,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 4,
    padding: 4,
  },
  verifiedPill: {
    backgroundColor: colors.successContainer,
    borderRadius: radii.full,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  verifiedPillText: { color: colors.onSuccessContainer, fontFamily: fonts.monoBold, fontSize: 10 },
  verifyBtn: {
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    paddingHorizontal: 13,
    paddingVertical: 6,
  },
  verifyBtnText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 11.5 },
  versionFooter: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.mono,
    fontSize: 11,
    paddingVertical: 6,
    textAlign: 'center',
  },
  walletBrand: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  walletCard: { borderColor: 'rgba(171, 159, 242, 0.48)', gap: 12 },
  walletCardFooter: {
    alignItems: 'center',
    borderTopColor: colors.hairline,
    borderTopWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingTop: 10,
  },
  walletCardSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  walletCardTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 15.5 },
  walletCardTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  walletPill: {
    alignItems: 'center',
    borderRadius: radii.full,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  walletPillConnected: {
    backgroundColor: 'rgba(171, 159, 242, 0.18)',
    borderColor: 'rgba(171, 159, 242, 0.55)',
  },
  walletPillIdle: { backgroundColor: brand.phantomPurple, borderColor: brand.phantomPurple },
  walletPillText: { fontFamily: fonts.monoBold, fontSize: 11 },
})
