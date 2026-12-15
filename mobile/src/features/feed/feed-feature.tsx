import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useQueries } from '@tanstack/react-query'
import { useRouter } from 'expo-router'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Linking, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { useMobileWallet } from '@wallet-ui/react-native-kit'

import {
  listAllLocalCalls,
  listLocalCalls,
  localCallsSnapshot,
  resolveExpiredLocalCalls,
  subscribeLocalCalls,
} from '@/features/call/data-access/local-calls-store'
import { ChairmanFlame } from '@/features/design/ui/chairman-flame'
import {
  CyberDotsBackdrop,
  DaylightCard,
  PhantomMark,
  SheenSweep,
  WaxSealBadge,
} from '@/features/design/ui/macro-brand-lockup'
import { ReceiptDetailModal } from '@/features/design/ui/receipt-detail-modal'
import { ShareReceiptModal } from '@/features/design/ui/share-receipt-modal'
import { WalletConnectModal } from '@/features/design/ui/wallet-connect-modal'
import { errorText, fetchJson, useScreener } from '@/features/screener/data-access/api-client'
import { ScreenerUiAttribution } from '@/features/screener/ui/screener-ui-attribution'
import { ScreenerUiBadge } from '@/features/screener/ui/screener-ui-badge'
import { ScreenerUiError, ScreenerUiLoading } from '@/features/screener/ui/screener-ui-state'
import { useSkrDomain } from '@/features/seeker/use-skr-domain'
import { ellipsify } from '@/features/wallet/util/ellipsify'
import {
  buildXShareText,
  computeCallDelta,
  formatBandPct,
  resultLabel,
  shownPrice,
  sideLabel,
  whenText,
  type StoredCall,
} from '@/lib/call'
import { applyFeedFilters, moodLabel, newsTargets, opportunityRows } from '@/lib/digest'
import { EMPTY, signed } from '@/lib/format'
import { moveOf, priceText } from '@/lib/screener'
import { briefRows, buildVerdict } from '@/lib/verdict'
import { explorerTx } from '@/lib/verify'
import { brand, colors, fonts, radii } from '@/theme/theme'

/**
 * Calls (Onchain Receipts & Live Setups) Screen:
 * 100% serverless/local MMKV ledger for Solana Devnet Memo calls (no social backend or leaderboard).
 * Auto-resolves expired calls against live CoinGecko prices and provides 1-tap Share PNG & Post on X.
 */
export function FeedFeature() {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const wallet = useMobileWallet()
  const account = wallet.account
  const address = account ? String(account.address) : ''
  const skrDomain = useSkrDomain(address)

  const [activeTab, setActiveTab] = useState<'calls' | 'setups'>('calls')
  const [pulling, setPulling] = useState(false)
  const [inspectCall, setInspectCall] = useState<StoredCall | null>(null)
  const [shareCall, setShareCall] = useState<StoredCall | null>(null)
  const [showWalletModal, setShowWalletModal] = useState(false)

  const screener = useScreener('all')
  const callsVersion = useSyncExternalStore(subscribeLocalCalls, localCallsSnapshot, localCallsSnapshot)

  const rows = useMemo(() => applyFeedFilters(screener.data?.rows ?? [], 'all', 'all'), [screener.data])

  const priceByAsset = useMemo(() => {
    const map = new Map<string, number>()
    for (const r of rows) {
      if (r.price != null) map.set(r.id, r.price)
    }
    return map
  }, [rows])

  const tickerByAsset = useMemo(() => {
    const map = new Map<string, string>()
    for (const r of rows) {
      map.set(r.id, r.ticker)
    }
    return map
  }, [rows])

  // Auto-resolve expired calls whenever live CoinGecko prices refresh.
  useEffect(() => {
    if (priceByAsset.size === 0) return
    resolveExpiredLocalCalls(address, priceByAsset)
  }, [address, priceByAsset])

  const myCalls = useMemo(() => {
    if (callsVersion < 0) return []
    return address ? listLocalCalls(address) : listAllLocalCalls()
  }, [address, callsVersion])

  const openCalls = useMemo(() => myCalls.filter((c) => c.result == null), [myCalls])
  const resolvedCalls = useMemo(() => myCalls.filter((c) => c.result != null), [myCalls])

  const alerts = useMemo(
    () => [...opportunityRows(rows)].sort((a, b) => (a.universe === 'rwa' ? 0 : 1) - (b.universe === 'rwa' ? 0 : 1)),
    [rows],
  )
  const newsTargetsList = useMemo(
    () => newsTargets([...alerts, ...briefRows(screener.data?.summary, 'all')]),
    [alerts, screener.data?.summary],
  )
  const newsQueries = useQueries({
    queries: newsTargetsList.map((target) => ({
      queryKey: ['api', `/news?coin=${target.coinId}`],
      queryFn: () =>
        fetchJson<{
          headlines: { title: string; url: string; source: string; postedAt: string }[]
          mood: { verdict: 'fomo' | 'fud' | 'neutral'; total: number; up: number; down: number }
        }>(`/news?coin=${encodeURIComponent(target.coinId)}`),
      staleTime: 5 * 60_000,
    })),
  })

  const onPull = () => {
    setPulling(true)
    void screener.refetch().finally(() => {
      setPulling(false)
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    })
  }

  function displayTickerFor(call: StoredCall): string {
    return (call.ticker || tickerByAsset.get(call.asset) || call.asset).toUpperCase()
  }

  function handleQuickPostX(call: StoredCall) {
    const mark = priceByAsset.get(call.asset) ?? null
    const text = buildXShareText({
      call,
      ticker: displayTickerFor(call),
      markPrice: mark,
      explorerUrl: explorerTx(call.tx),
    })
    void Linking.openURL(`https://x.com/intent/tweet?text=${encodeURIComponent(text)}`)
  }

  const walletLabel = account ? (skrDomain.data ? skrDomain.data : ellipsify(address, 3)) : 'Connect'

  return (
    <View style={styles.screen}>
      <CyberDotsBackdrop />

      {/* Sticky Header */}
      <View style={[styles.stickyHeader, { paddingTop: insets.top + 8 }]}>
        <View style={styles.headerRow}>
          <View style={styles.headerLeft}>
            <ChairmanFlame size="md" variant="stamp" />
            <View>
              <Text style={styles.headerTitle}>Calls</Text>
              <Text style={styles.headerSub}>
                {openCalls.length} open · {resolvedCalls.length} resolved · Devnet
              </Text>
            </View>
          </View>
          <Pressable
            onPress={() => setShowWalletModal(true)}
            style={[styles.walletPill, account ? styles.walletPillConnected : styles.walletPillIdle]}
          >
            <PhantomMark size={16} />
            <Text numberOfLines={1} style={[styles.walletPillText, { color: account ? brand.phantomPurple : '#FFFFFF' }]}>
              {walletLabel}
            </Text>
          </Pressable>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={[styles.scrollBody, { paddingBottom: insets.bottom + 116 }]}
        refreshControl={
          <RefreshControl
            colors={[colors.crimson]}
            onRefresh={onPull}
            refreshing={pulling}
            tintColor={colors.crimson}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        {/* Segmented My Calls vs Live Setups Switcher */}
        <View accessibilityRole="tablist" style={styles.tabTrack}>
          {(
            [
              { id: 'calls', label: `My Calls (${myCalls.length})` },
              { id: 'setups', label: `Live Setups (${alerts.length})` },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id
            return (
              <Pressable
                key={tab.id}
                onPress={() => setActiveTab(tab.id)}
                style={[styles.tabPill, active ? styles.tabPillActive : null]}
              >
                <Text style={[styles.tabLabel, active ? styles.tabLabelActive : styles.tabLabelIdle]}>{tab.label}</Text>
              </Pressable>
            )
          })}
        </View>

        {activeTab === 'calls' ? (
          <View style={styles.stack}>
            {/* Open Onchain Calls */}
            {openCalls.length > 0 ? (
              <View style={styles.stack}>
                <View style={styles.sectionHead}>
                  <Text style={styles.sectionTitle}>Open Onchain Calls</Text>
                  <Text style={styles.sectionHint}>LIVE COINGECKO MARK</Text>
                </View>

                {openCalls.map((call) => {
                  const mark = priceByAsset.get(call.asset) ?? null
                  const pnl = computeCallDelta(call, mark)
                  const bandMeta = call.side === 'range' && call.bandPct ? ` ${formatBandPct(call.bandPct)}` : ''
                  const ticker = displayTickerFor(call)
                  return (
                    <DaylightCard crimsonBorder key={call.id} style={styles.openCard}>
                      <View style={styles.openTop}>
                        <View style={styles.liveRow}>
                          <View style={styles.liveDot} />
                          <Text style={styles.openTitle}>
                            ${ticker} · {sideLabel(call.side)}
                            {bandMeta}
                          </Text>
                        </View>
                        <WaxSealBadge label={`OPEN ${call.horizon.toUpperCase()}`} tone="crimson" />
                      </View>

                      <View style={styles.pnlRow}>
                        <View>
                          <Text style={styles.pnlKicker}>LIVE MARK PNL</Text>
                          <Text
                            style={[
                              styles.pnlBig,
                              {
                                color:
                                  pnl == null ? colors.onSurfaceVariant : pnl >= 0 ? colors.success : colors.primary,
                              },
                            ]}
                          >
                            {pnl != null ? signed(pnl) : EMPTY}
                          </Text>
                        </View>
                        <View style={styles.markCol}>
                          <Text style={styles.markLine}>Sealed {shownPrice(call.price)}</Text>
                          <Text style={styles.markLine}>Mark {shownPrice(mark)}</Text>
                          <Text style={styles.markLine}>Expires {whenText(call.expiresAt)}</Text>
                        </View>
                      </View>

                      <View style={styles.featuredActions}>
                        <Pressable onPress={() => setShareCall(call)} style={styles.primaryCta}>
                          <MaterialIcons color="#FFFFFF" name="ios-share" size={16} />
                          <Text style={styles.primaryCtaText}>Share Card</Text>
                        </Pressable>
                        <Pressable onPress={() => handleQuickPostX(call)} style={styles.secondaryCta}>
                          <Text style={styles.secondaryCtaText}>Post on X ↗</Text>
                        </Pressable>
                      </View>

                      <View style={styles.cardFooter}>
                        <Pressable onPress={() => setInspectCall(call)}>
                          <Text style={styles.memoLink}>Memo {ellipsify(call.tx, 5)} · Inspect ↗</Text>
                        </Pressable>
                        <Pressable
                          onPress={() => router.push({ pathname: '/screener/[id]', params: { id: call.asset } })}
                        >
                          <Text style={styles.openEvidenceLink}>Evidence →</Text>
                        </Pressable>
                      </View>
                    </DaylightCard>
                  )
                })}
              </View>
            ) : null}

            {/* Resolved Onchain Calls */}
            {resolvedCalls.length > 0 ? (
              <View style={styles.stack}>
                <View style={styles.sectionHead}>
                  <Text style={styles.sectionTitle}>Resolved Receipts</Text>
                  <Text style={styles.sectionHint}>COINGECKO REFEREE</Text>
                </View>

                {resolvedCalls.map((call) => {
                  const ticker = displayTickerFor(call)
                  const delta = computeCallDelta(call, null)
                  return (
                    <DaylightCard crimsonBorder key={call.id} style={styles.featuredCard}>
                      <SheenSweep />
                      <View style={styles.featuredTop}>
                        <View style={styles.featuredLeft}>
                          <Text style={styles.featuredHandle}>
                            {ellipsify(call.address, 4)} · {call.horizon.toUpperCase()}
                          </Text>
                          <Text style={styles.featuredAsset}>
                            ${ticker} · {sideLabel(call.side)}
                          </Text>
                        </View>
                        <WaxSealBadge
                          label={resultLabel(call.result).toUpperCase()}
                          tone={call.result === 'loss' ? 'miss' : call.result === 'flat' ? 'flat' : 'success'}
                        />
                      </View>

                      <View style={styles.receiptGrid}>
                        <View style={styles.gridCol}>
                          <Text style={styles.gridLabel}>SEALED</Text>
                          <Text style={styles.gridVal}>{shownPrice(call.price)}</Text>
                        </View>
                        <View style={styles.gridCol}>
                          <Text style={styles.gridLabel}>EXPIRY</Text>
                          <Text style={styles.gridVal}>{shownPrice(call.resolvePrice)}</Text>
                        </View>
                        <View style={[styles.gridCol, styles.alignEnd]}>
                          <Text style={styles.gridLabel}>DELTA</Text>
                          <Text
                            style={[
                              styles.gridVal,
                              {
                                color:
                                  delta == null
                                    ? colors.onSurfaceVariant
                                    : delta >= 0
                                      ? colors.success
                                      : colors.primary,
                              },
                            ]}
                          >
                            {delta != null ? signed(delta) : EMPTY}
                          </Text>
                        </View>
                      </View>

                      <View style={styles.featuredActions}>
                        <Pressable onPress={() => setShareCall(call)} style={styles.primaryCta}>
                          <MaterialIcons color="#FFFFFF" name="ios-share" size={16} />
                          <Text style={styles.primaryCtaText}>Share Card</Text>
                        </Pressable>
                        <Pressable onPress={() => handleQuickPostX(call)} style={styles.secondaryCta}>
                          <Text style={styles.secondaryCtaText}>Post on X ↗</Text>
                        </Pressable>
                      </View>

                      <Pressable onPress={() => setInspectCall(call)}>
                        <Text style={styles.memoLink}>Memo {ellipsify(call.tx, 5)} · Verify on Explorer ↗</Text>
                      </Pressable>
                    </DaylightCard>
                  )
                })}
              </View>
            ) : null}

            {/* Empty State */}
            {myCalls.length === 0 ? (
              <DaylightCard crimsonBorder style={styles.emptyCard}>
                <SheenSweep />
                <Text style={styles.emptyTitle}>No sealed calls yet</Text>
                <Text style={styles.emptySub}>
                  Pick any tokenized stock or Solana token on Tape or Brief, choose Long, Short, or Wait on any
                  timeframe, seal the Memo on Solana Devnet, and share your card directly to X.
                </Text>
                <View style={styles.featuredActions}>
                  <Pressable onPress={() => router.push('/screener')} style={styles.primaryCta}>
                    <MaterialIcons color="#FFFFFF" name="candlestick-chart" size={16} />
                    <Text style={styles.primaryCtaText}>Explore Tape</Text>
                  </Pressable>
                  <Pressable onPress={() => setShowWalletModal(true)} style={styles.secondaryCta}>
                    <Text style={styles.secondaryCtaText}>{account ? 'Wallet & Faucet' : 'Connect Wallet'}</Text>
                  </Pressable>
                </View>
              </DaylightCard>
            ) : null}
          </View>
        ) : (
          /* Live Operational Setups & CoinGecko News Wire */
          <View style={styles.stack}>
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>Active Engine Signals</Text>
              <Text style={styles.sectionHint}>TAP TO INSPECT & SEAL</Text>
            </View>

            {screener.isPending && !screener.data ? (
              <ScreenerUiLoading label="Loading live setups…" />
            ) : screener.isError && !screener.data ? (
              <ScreenerUiError message={errorText(screener.error)} onRetry={() => void screener.refetch()} />
            ) : alerts.length === 0 ? (
              <DaylightCard style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>No directional setups right now</Text>
                <Text style={styles.emptySub}>
                  The engine holds Wait when structure or liquidity guardrails are active. Inspect any ticker on Tape.
                </Text>
              </DaylightCard>
            ) : (
              alerts.map((row) => {
                const verdict = buildVerdict(row)
                const move = moveOf(row)
                return (
                  <Pressable
                    key={`${row.universe}:${row.id}`}
                    onPress={() => router.push({ pathname: '/screener/[id]', params: { id: row.id } })}
                  >
                    <DaylightCard style={styles.alertCard}>
                      <View style={styles.alertTop}>
                        <View style={styles.alertLeft}>
                          <Text style={styles.alertTicker}>${row.ticker}</Text>
                          <Text numberOfLines={1} style={styles.alertName}>
                            {row.name}
                          </Text>
                        </View>
                        <ScreenerUiBadge stance={verdict.stance} />
                      </View>
                      <View style={styles.alertMid}>
                        <Text style={styles.alertPrice}>{priceText(row)}</Text>
                        <Text
                          style={[
                            styles.alertMove,
                            {
                              color:
                                move.direction === 'up'
                                  ? colors.success
                                  : move.direction === 'down'
                                    ? colors.primary
                                    : colors.onSurfaceVariant,
                            },
                          ]}
                        >
                          {move.label} {move.value}
                        </Text>
                      </View>
                      <Text style={styles.alertWatch}>{verdict.watchNow}</Text>
                    </DaylightCard>
                  </Pressable>
                )
              })
            )}

            {/* CoinGecko Headlines */}
            {newsTargetsList.length > 0 ? (
              <View style={styles.stack}>
                <View style={styles.sectionHead}>
                  <Text style={styles.sectionTitle}>CoinGecko Headlines</Text>
                  <Text style={styles.sectionHint}>LIVE WIRE</Text>
                </View>
                {newsTargetsList.map((target, idx) => {
                  const q = newsQueries[idx]
                  const headlines = q?.data?.headlines ?? []
                  const mood = q?.data?.mood
                  if (!q?.isPending && headlines.length === 0) return null
                  return (
                    <DaylightCard key={target.coinId} style={styles.newsCard}>
                      <View style={styles.newsTop}>
                        <Text style={styles.alertTicker}>${target.ticker}</Text>
                        {mood && mood.total > 0 ? (
                          <Text style={styles.newsMood}>
                            {moodLabel(mood.verdict)} · {mood.up}↑ {mood.down}↓
                          </Text>
                        ) : null}
                      </View>
                      {q?.isPending ? <Text style={styles.emptySub}>Loading headlines…</Text> : null}
                      {headlines.slice(0, 2).map((h) => (
                        <Pressable
                          key={h.url}
                          onPress={() => {
                            if (h.url.startsWith('https://')) void Linking.openURL(h.url)
                          }}
                          style={styles.headlineItem}
                        >
                          <Text style={styles.headlineTitle}>{h.title}</Text>
                          <Text style={styles.headlineMeta}>
                            {h.source}
                            {h.postedAt ? ` · ${h.postedAt}` : ''}
                          </Text>
                        </Pressable>
                      ))}
                    </DaylightCard>
                  )
                })}
              </View>
            ) : null}
          </View>
        )}

        <ScreenerUiAttribution fetchedAt={screener.data?.fetchedAt} updatedAt={screener.dataUpdatedAt} />
      </ScrollView>

      <WalletConnectModal onClose={() => setShowWalletModal(false)} visible={showWalletModal} />

      <ReceiptDetailModal
        call={inspectCall}
        markPrice={inspectCall ? (priceByAsset.get(inspectCall.asset) ?? null) : null}
        onClose={() => setInspectCall(null)}
        onOpenEvidence={(assetId) => router.push({ pathname: '/screener/[id]', params: { id: assetId } })}
        onShareCard={(call) => setShareCall(call)}
        ticker={inspectCall ? displayTickerFor(inspectCall) : undefined}
        visible={inspectCall != null}
      />

      <ShareReceiptModal
        call={shareCall}
        markPrice={shareCall ? (priceByAsset.get(shareCall.asset) ?? null) : null}
        onClose={() => setShareCall(null)}
        onOpenEvidence={(assetId) => router.push({ pathname: '/screener/[id]', params: { id: assetId } })}
        ticker={shareCall ? displayTickerFor(shareCall) : undefined}
        visible={shareCall != null}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  alertCard: { gap: 6 },
  alertLeft: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 8 },
  alertMid: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between' },
  alertMove: { fontFamily: fonts.monoBold, fontSize: 12, fontVariant: ['tabular-nums'] },
  alertName: { color: colors.onSurfaceVariant, flex: 1, fontFamily: fonts.body, fontSize: 12.5 },
  alertPrice: {
    color: colors.onSurface,
    fontFamily: fonts.monoBold,
    fontSize: 14,
    fontVariant: ['tabular-nums'],
  },
  alertTicker: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 16 },
  alertTop: { alignItems: 'center', flexDirection: 'row', gap: 8, justifyContent: 'space-between' },
  alertWatch: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12.5, lineHeight: 17 },
  alignEnd: { alignItems: 'flex-end' },
  cardFooter: {
    alignItems: 'center',
    borderTopColor: colors.hairline,
    borderTopWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingTop: 8,
  },
  emptyCard: { gap: 10 },
  emptySub: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 13, lineHeight: 19 },
  emptyTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 16 },
  featuredActions: { flexDirection: 'row', gap: 8 },
  featuredAsset: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 19, marginTop: 2 },
  featuredCard: { gap: 12, overflow: 'hidden' },
  featuredHandle: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  featuredLeft: { flex: 1 },
  featuredTop: { alignItems: 'center', flexDirection: 'row', gap: 8, justifyContent: 'space-between' },
  gridCol: { flex: 1, gap: 2 },
  gridLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 9.5 },
  gridVal: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 12.5, fontVariant: ['tabular-nums'] },
  headerLeft: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  headerRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  headerSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  headerTitle: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 19 },
  headlineItem: { borderTopColor: colors.hairline, borderTopWidth: 1, gap: 2, paddingTop: 8 },
  headlineMeta: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  headlineTitle: { color: colors.onSurface, fontFamily: fonts.body, fontSize: 13, lineHeight: 18 },
  liveDot: { backgroundColor: colors.success, borderRadius: 999, height: 8, width: 8 },
  liveRow: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 6 },
  markCol: { alignItems: 'flex-end', gap: 2 },
  markLine: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5, fontVariant: ['tabular-nums'] },
  memoLink: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 11 },
  newsCard: { gap: 8 },
  newsMood: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  newsTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  openCard: { gap: 10 },
  openEvidenceLink: { color: colors.onSurfaceVariant, fontFamily: fonts.monoBold, fontSize: 11 },
  openTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 16 },
  openTop: { alignItems: 'center', flexDirection: 'row', gap: 8, justifyContent: 'space-between' },
  pnlBig: { fontFamily: fonts.monoBold, fontSize: 28, fontVariant: ['tabular-nums'] },
  pnlKicker: { color: colors.onSurfaceVariant, fontFamily: fonts.monoBold, fontSize: 9.5, letterSpacing: 0.8 },
  pnlRow: { alignItems: 'flex-end', flexDirection: 'row', justifyContent: 'space-between' },
  primaryCta: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    justifyContent: 'center',
    paddingVertical: 10,
  },
  primaryCtaText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 13 },
  receiptGrid: {
    backgroundColor: colors.surfaceContainerLow,
    borderRadius: radii.base,
    flexDirection: 'row',
    gap: 8,
    padding: 10,
  },
  screen: { backgroundColor: colors.background, flex: 1 },
  scrollBody: { gap: 14, paddingHorizontal: 16, paddingTop: 14 },
  sectionHead: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between' },
  sectionHint: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10, letterSpacing: 0.7 },
  sectionTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 15.5 },
  secondaryCta: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    flex: 1,
    justifyContent: 'center',
    paddingVertical: 10,
  },
  secondaryCtaText: { color: colors.onSurface, fontFamily: fonts.labelBold, fontSize: 13 },
  stack: { gap: 12 },
  stickyHeader: {
    backgroundColor: 'rgba(255, 255, 255, 0.92)',
    borderBottomColor: colors.hairline,
    borderBottomWidth: 1,
    paddingBottom: 10,
    paddingHorizontal: 16,
  },
  tabLabel: { fontFamily: fonts.labelBold, fontSize: 12.5 },
  tabLabelActive: { color: '#FFFFFF' },
  tabLabelIdle: { color: colors.onSurfaceVariant },
  tabPill: { alignItems: 'center', borderRadius: radii.full, flex: 1, paddingVertical: 8 },
  tabPillActive: { backgroundColor: colors.primary },
  tabTrack: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    flexDirection: 'row',
    padding: 4,
  },
  walletPill: {
    alignItems: 'center',
    borderRadius: radii.full,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 6,
    maxWidth: 150,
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
