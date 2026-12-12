import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRouter } from 'expo-router'
import { useMemo, useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { useMobileWallet } from '@wallet-ui/react-native-kit'

import { listSavedCalls } from '@/features/call/data-access/social-client'
import { ChairmanFlame } from '@/features/design/ui/chairman-flame'
import { CyberDotsBackdrop, DaylightCard, SheenSweep, WaxSealBadge } from '@/features/design/ui/macro-brand-lockup'
import { ReceiptDetailModal } from '@/features/design/ui/receipt-detail-modal'
import { NewsPreview } from '@/features/feed/news-preview'
import { ShareReceiptModal } from '@/features/design/ui/share-receipt-modal'
import { errorText, fetchJson, useScreener } from '@/features/screener/data-access/api-client'
import { ScreenerUiAttribution } from '@/features/screener/ui/screener-ui-attribution'
import { ScreenerUiBadge } from '@/features/screener/ui/screener-ui-badge'
import { ScreenerUiError, ScreenerUiLoading } from '@/features/screener/ui/screener-ui-state'
import { ellipsify } from '@/features/wallet/util/ellipsify'
import {
  computeCallDelta,
  fetchAddressCalls,
  fetchCall,
  formatBandPct,
  resultLabel,
  shownPrice,
  sideLabel,
  type StoredCall,
} from '@/lib/call'
import { SOCIAL_BASE_URL } from '@/lib/config'
import { applyFeedFilters, moodLabel, newsTargets, opportunityRows } from '@/lib/digest'
import type { NewsHeadline, NewsResponse } from '@/lib/api-types'
import { EMPTY, signed } from '@/lib/format'
import { postedLabel } from '@/lib/news-excerpt'
import { moveOf, priceText } from '@/lib/screener'
import { fetchFeed } from '@/lib/track'
import { useMarketTf } from '@/lib/timeframe-store'
import { briefRows, buildVerdict } from '@/lib/verdict'
import { colors, fonts, radii } from '@/theme/theme'

/**
 * Theses: sealed ledger, not a news reader.
 * Chairman Flame stamp, open receipts, Form 8-K featured filing, setups, and a CoinGecko wire.
 */
export function FeedFeature() {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const client = useQueryClient()
  const wallet = useMobileWallet()
  const account = wallet.account
  const address = account ? String(account.address) : ''

  const [activeTab, setActiveTab] = useState<'open' | 'resolved'>('open')
  const [pulling, setPulling] = useState(false)
  const [inspectCall, setInspectCall] = useState<StoredCall | null>(null)
  const [shareCall, setShareCall] = useState<StoredCall | null>(null)
  const [story, setStory] = useState<(NewsHeadline & { ticker: string; mood?: string }) | null>(null)

  const [tf] = useMarketTf()
  const screener = useScreener('all', tf)
  const tapeReady = Boolean(screener.data) && !screener.isPlaceholderData
  const socialEnabled = SOCIAL_BASE_URL != null

  const feedQuery = useQuery({
    queryKey: ['social-feed', SOCIAL_BASE_URL],
    enabled: socialEnabled,
    queryFn: () => fetchFeed(SOCIAL_BASE_URL as string),
  })

  const addressCallsQuery = useQuery({
    queryKey: ['social-address-calls', SOCIAL_BASE_URL, address],
    enabled: socialEnabled && Boolean(address),
    queryFn: () => fetchAddressCalls(SOCIAL_BASE_URL as string, address, 'all'),
  })

  const savedEntries = useMemo(() => (address ? listSavedCalls(address) : []), [address])
  const myCallsQueries = useQueries({
    queries: savedEntries
      .filter((entry) => !(addressCallsQuery.data ?? []).some((c) => c.id === entry.id))
      .map((entry) => ({
        queryKey: ['social-call', SOCIAL_BASE_URL, entry.id],
        enabled: socialEnabled,
        queryFn: () => fetchCall(SOCIAL_BASE_URL as string, entry.id),
      })),
  })

  const myCalls = useMemo(() => {
    const byId = new Map<string, StoredCall>()
    for (const c of addressCallsQuery.data ?? []) byId.set(c.id, c)
    for (const q of myCallsQueries) {
      if (q.data) byId.set(q.data.id, q.data)
    }
    return [...byId.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  }, [addressCallsQuery.data, myCallsQueries])
  const myOpenCalls = useMemo(() => myCalls.filter((c) => c.result == null), [myCalls])
  const resolvedCalls = useMemo(() => feedQuery.data ?? [], [feedQuery.data])
  const featuredResolved = resolvedCalls[0] ?? null
  const featuredMove = featuredResolved ? computeCallDelta(featuredResolved, null) : null

  const rows = useMemo(() => applyFeedFilters(screener.data?.rows ?? [], 'all', 'all'), [screener.data])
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
      queryFn: () => fetchJson<NewsResponse>(`/news?coin=${encodeURIComponent(target.coinId)}`),
      staleTime: 5 * 60_000,
    })),
  })

  const priceByAsset = useMemo(() => {
    const map = new Map<string, number>()
    for (const r of rows) {
      if (r.price != null) map.set(r.id, r.price)
    }
    return map
  }, [rows])

  const onPull = () => {
    setPulling(true)
    void Promise.all([
      screener.refetch(),
      client.invalidateQueries({ queryKey: ['social-feed'] }),
      client.invalidateQueries({ queryKey: ['social-address-calls'] }),
      client.invalidateQueries({ queryKey: ['social-call'] }),
    ]).finally(() => {
      setPulling(false)
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    })
  }

  return (
    <View style={styles.screen}>
      <CyberDotsBackdrop />

      {/* Sticky Header */}
      <View style={[styles.stickyHeader, { paddingTop: insets.top + 8 }]}>
        <View style={styles.headerRow}>
          <View style={styles.headerLeft}>
            <ChairmanFlame size="md" variant="stamp" />
            <View>
              <Text style={styles.headerTitle}>Theses</Text>
              <Text style={styles.headerSub}>FORM 8-K · SEALED LEDGER</Text>
            </View>
          </View>
          <View style={styles.handlePill}>
            <Text style={styles.handleText}>{address ? ellipsify(address, 4) : 'PAPER DESK'}</Text>
          </View>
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
        {/* Segmented Open vs Resolved Switcher */}
        <View accessibilityRole="tablist" style={styles.tabTrack}>
          {(
            [
              { id: 'open', label: 'Open', count: myOpenCalls.length },
              { id: 'resolved', label: 'Settled', count: resolvedCalls.length },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id
            return (
              <Pressable
                key={tab.id}
                onPress={() => setActiveTab(tab.id)}
                style={[styles.tabPill, active ? styles.tabPillActive : null]}
              >
                <Text style={[styles.tabLabel, active ? styles.tabLabelActive : styles.tabLabelIdle]}>
                  {tab.label} {tab.count}
                </Text>
              </Pressable>
            )
          })}
        </View>

        {activeTab === 'open' ? (
          <View style={styles.stack}>
            {/* User's Open Calls */}
            {myOpenCalls.map((call) => {
              const mark = priceByAsset.get(call.asset) ?? null
              const pnl = computeCallDelta(call, mark)
              const bandMeta = call.side === 'range' && call.bandPct ? ` ${formatBandPct(call.bandPct)}` : ''
              return (
                <DaylightCard crimsonBorder key={call.id} rail style={styles.openCard}>
                  <View style={styles.openTop}>
                    <Text style={styles.openTitle}>
                      ${call.asset.toUpperCase()} · {sideLabel(call.side)}
                      {bandMeta}
                    </Text>
                    <View style={styles.openActions}>
                      <WaxSealBadge label="OPEN" tone="orange" />
                      <Pressable
                        accessibilityLabel="Share this call"
                        onPress={() => setShareCall(call)}
                        style={styles.shareIconBtn}
                      >
                        <MaterialIcons color={colors.primary} name="ios-share" size={16} />
                      </Pressable>
                    </View>
                  </View>

                  <View>
                    <Text style={styles.pnlKicker}>Since you sealed</Text>
                    <Text
                      style={[
                        styles.pnlBig,
                        {
                          color: pnl == null ? colors.onSurfaceVariant : pnl >= 0 ? colors.success : colors.primary,
                        },
                      ]}
                    >
                      {pnl != null ? signed(pnl) : EMPTY}
                    </Text>
                  </View>

                  <View style={styles.receiptGrid}>
                    <View style={styles.gridCol}>
                      <Text style={styles.gridLabel}>Sealed at</Text>
                      <Text style={styles.gridVal}>{shownPrice(call.price)}</Text>
                    </View>
                    <View style={styles.gridCol}>
                      <Text style={styles.gridLabel}>Now</Text>
                      <Text style={styles.gridVal}>{shownPrice(mark)}</Text>
                    </View>
                    <View style={styles.gridCol}>
                      <Text style={styles.gridLabel}>Time left</Text>
                      <Text style={styles.gridVal}>{endsLabel(call.expiresAt)}</Text>
                    </View>
                  </View>

                  <Pressable accessibilityLabel="Inspect filing" onPress={() => setInspectCall(call)}>
                    <Text style={styles.memoLink}>Inspect filing</Text>
                  </Pressable>
                </DaylightCard>
              )
            })}

            {myOpenCalls.length === 0 ? (
              <DaylightCard style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>No open calls</Text>
                <Text style={styles.emptySub}>
                  Open a name on Tape and seal a call. It stays here until the time is up.
                </Text>
              </DaylightCard>
            ) : null}

            {/* Featured Resolved Receipt */}
            {featuredResolved ? (
              <DaylightCard crimsonBorder rail style={styles.featuredCard}>
                <SheenSweep />
                <View style={styles.featuredTop}>
                  <View style={styles.featuredLeft}>
                    <Text style={styles.featuredHandle}>FORM 8-K</Text>
                    <Text style={styles.featuredAsset}>
                      ${featuredResolved.asset.toUpperCase()} · {sideLabel(featuredResolved.side)}
                    </Text>
                  </View>
                  <WaxSealBadge
                    label={resultLabel(featuredResolved.result).toUpperCase()}
                    tone={
                      featuredResolved.result === 'loss'
                        ? 'miss'
                        : featuredResolved.result === 'flat'
                          ? 'flat'
                          : 'success'
                    }
                  />
                </View>

                <View style={styles.receiptGrid}>
                  <View style={styles.gridCol}>
                    <Text style={styles.gridLabel}>Sealed at</Text>
                    <Text style={styles.gridVal}>{shownPrice(featuredResolved.price)}</Text>
                  </View>
                  <View style={styles.gridCol}>
                    <Text style={styles.gridLabel}>Closed at</Text>
                    <Text style={styles.gridVal}>{shownPrice(featuredResolved.resolvePrice)}</Text>
                  </View>
                  <View style={[styles.gridCol, styles.alignEnd]}>
                    <Text style={styles.gridLabel}>Move</Text>
                    <Text
                      style={[
                        styles.gridVal,
                        {
                          color:
                            featuredMove == null
                              ? colors.onSurfaceVariant
                              : featuredMove >= 0
                                ? colors.success
                                : colors.primary,
                        },
                      ]}
                    >
                      {featuredMove != null ? signed(featuredMove) : EMPTY}
                    </Text>
                  </View>
                </View>

                <View style={styles.featuredActions}>
                  <Pressable onPress={() => setShareCall(featuredResolved)} style={styles.primaryCta}>
                    <MaterialIcons color="#FFFFFF" name="ios-share" size={17} />
                    <Text style={styles.primaryCtaText}>Share Proof</Text>
                  </Pressable>
                  <Pressable
                    onPress={() => router.push({ pathname: '/screener/[id]', params: { id: featuredResolved.asset } })}
                    style={styles.secondaryCta}
                  >
                    <Text style={styles.secondaryCtaText}>Open tape</Text>
                  </Pressable>
                </View>
              </DaylightCard>
            ) : null}

            {/* Opportunity Alerts from Live Screener */}
            <View style={styles.sectionHead}>
              <Text style={styles.sectionTitle}>Setups</Text>
              <Text style={styles.sectionHint}>Open on Tape</Text>
            </View>

            {screener.isPending && !screener.data ? (
              <ScreenerUiLoading label="Loading prices…" />
            ) : screener.isError && !screener.data ? (
              <ScreenerUiError message={errorText(screener.error)} onRetry={() => void screener.refetch()} />
            ) : !tapeReady ? (
              <ScreenerUiLoading label={`Reading the ${tf} tape…`} />
            ) : (
              alerts.map((row) => {
                const verdict = buildVerdict(row, { tf })
                const move = moveOf(row)
                return (
                  <Pressable
                    key={`${row.universe}:${row.id}`}
                    onPress={() => router.push({ pathname: '/screener/[id]', params: { id: row.id } })}
                  >
                    <DaylightCard rail style={styles.alertCard}>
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
                      <Text numberOfLines={3} style={styles.alertWatch}>
                        {verdict.watchNow}
                      </Text>
                    </DaylightCard>
                  </Pressable>
                )
              })
            )}

            {newsTargetsList.length > 0 ? (
              <View style={styles.stack}>
                <View style={styles.sectionHead}>
                  <Text style={styles.sectionTitle}>Wire</Text>
                  <Text style={styles.sectionHint}>CoinGecko</Text>
                </View>
                {newsTargetsList.map((target, idx) => {
                  const q = newsQueries[idx]
                  const headlines = q?.data?.headlines ?? []
                  const mood = q?.data?.mood
                  if (!q?.isPending && headlines.length === 0) return null
                  return (
                    <DaylightCard key={target.coinId} rail style={styles.newsCard}>
                      <View style={styles.newsTop}>
                        <Text style={styles.alertTicker}>${target.ticker}</Text>
                        {mood && mood.total > 0 ? (
                          <Text style={styles.newsMood}>
                            {moodLabel(mood.verdict)} · {mood.up} up · {mood.down} down
                          </Text>
                        ) : null}
                      </View>
                      {q?.isPending ? <Text style={styles.emptySub}>Loading the wire…</Text> : null}
                      {headlines.slice(0, 2).map((h) => {
                        const when = postedLabel(h.postedAt)
                        return (
                          <Pressable
                            accessibilityLabel={`Open wire: ${h.title}`}
                            key={h.url}
                            onPress={() =>
                              setStory({
                                ...h,
                                ticker: target.ticker,
                                mood: mood ? moodLabel(mood.verdict) : undefined,
                              })
                            }
                            style={styles.wireItem}
                          >
                            <Text style={styles.wireMeta}>
                              {h.source}
                              {when ? ` · ${when}` : ''}
                            </Text>
                            <Text style={styles.wireTitle}>{h.title}</Text>
                          </Pressable>
                        )
                      })}
                    </DaylightCard>
                  )
                })}
              </View>
            ) : null}
          </View>
        ) : (
          /* Resolved History Tab */
          <View style={styles.stack}>
            {!socialEnabled ? (
              <DaylightCard style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>Calls aren't available on this build</Text>
                <Text style={styles.emptySub}>They show up here once the desk can read them.</Text>
              </DaylightCard>
            ) : feedQuery.isPending ? (
              <ScreenerUiLoading label="Loading your calls…" />
            ) : resolvedCalls.length === 0 ? (
              <DaylightCard style={styles.emptyCard}>
                <Text style={styles.emptyTitle}>Nothing settled yet</Text>
                <Text style={styles.emptySub}>A call lands here when its time is up.</Text>
              </DaylightCard>
            ) : (
              resolvedCalls.map((call) => {
                const isWin = call.result === 'win'
                const pnl = computeCallDelta(call, null)
                return (
                  <DaylightCard key={call.id} rail style={styles.historyRow}>
                    <Pressable onPress={() => setInspectCall(call)} style={styles.historyLeft}>
                      <Text style={styles.historyTitle}>
                        ${call.asset.toUpperCase()} · {sideLabel(call.side)}
                      </Text>
                      <Text style={styles.historyMeta}>Settled {postedLabel(call.at) || EMPTY}</Text>
                    </Pressable>
                    <View style={styles.historyRight}>
                      <View style={styles.alignEnd}>
                        <Text style={[styles.historyOutcome, { color: isWin ? colors.success : colors.primary }]}>
                          {resultLabel(call.result)}
                        </Text>
                        <Text
                          style={[
                            styles.historyPnl,
                            { color: pnl != null && pnl >= 0 ? colors.success : colors.primary },
                          ]}
                        >
                          {pnl != null ? signed(pnl) : EMPTY}
                        </Text>
                      </View>
                      <Pressable onPress={() => setShareCall(call)} style={styles.shareCircle}>
                        <MaterialIcons color={colors.primary} name="ios-share" size={16} />
                      </Pressable>
                    </View>
                  </DaylightCard>
                )
              })
            )}
          </View>
        )}

        {screener.data ? (
          <ScreenerUiAttribution fetchedAt={screener.data.fetchedAt} updatedAt={screener.dataUpdatedAt} />
        ) : null}
      </ScrollView>

      <NewsPreview
        author={story?.author}
        image={story?.image}
        mood={story?.mood}
        onClose={() => setStory(null)}
        postedAt={story?.postedAt}
        source={story?.source ?? ''}
        ticker={story?.ticker}
        title={story?.title ?? ''}
        url={story?.url ?? ''}
        visible={story != null}
      />

      <ReceiptDetailModal
        call={inspectCall}
        markPrice={inspectCall ? (priceByAsset.get(inspectCall.asset) ?? null) : null}
        onClose={() => setInspectCall(null)}
        onOpenEvidence={(assetId) => router.push({ pathname: '/screener/[id]', params: { id: assetId } })}
        onShareCard={(c) => setShareCall(c)}
        visible={inspectCall != null}
      />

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

function endsLabel(iso: string | null | undefined): string {
  if (!iso) return EMPTY
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return EMPTY
  const hours = Math.round((time - Date.now()) / 3_600_000)
  if (hours <= 0) return 'Time is up'
  if (hours < 48) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}

const styles = StyleSheet.create({
  alertCard: { gap: 6 },
  alertLeft: { flex: 1, flexDirection: 'row', gap: 8, alignItems: 'baseline' },
  alertMid: { alignItems: 'baseline', flexDirection: 'row', gap: 10 },
  alertMove: { fontFamily: fonts.mono, fontSize: 11.5, fontVariant: ['tabular-nums'] },
  alertName: { color: colors.onSurfaceVariant, flex: 1, fontFamily: fonts.body, fontSize: 12 },
  alertPrice: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 18, fontVariant: ['tabular-nums'] },
  alertTicker: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 17 },
  alertTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  alertWatch: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 14, lineHeight: 20 },
  alignEnd: { alignItems: 'flex-end' },
  emptyCard: { alignItems: 'center', gap: 4, paddingVertical: 22 },
  emptySub: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.body,
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
  emptyTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 17 },
  featuredActions: {
    borderTopColor: colors.hairline,
    borderTopWidth: 1,
    flexDirection: 'row',
    gap: 10,
    paddingTop: 12,
  },
  featuredAsset: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 20, marginTop: 2 },
  featuredCard: { gap: 12, overflow: 'hidden' },
  featuredHandle: {
    color: colors.crimson,
    fontFamily: fonts.monoBold,
    fontSize: 11,
    letterSpacing: 1.1,
  },
  featuredLeft: { flex: 1 },
  featuredTop: { alignItems: 'center', flexDirection: 'row', gap: 10, justifyContent: 'space-between' },
  gridCol: { flex: 1, gap: 2 },
  gridLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12 },
  gridVal: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 15, fontVariant: ['tabular-nums'] },
  handlePill: {
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  handleText: { color: colors.onSurface, fontFamily: fonts.mono, fontSize: 11 },
  headerLeft: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  headerRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  headerSub: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.monoBold,
    fontSize: 10,
    letterSpacing: 0.8,
  },
  headerTitle: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 22 },
  openActions: { alignItems: 'center', flexDirection: 'row', gap: 8 },
  historyLeft: { flex: 1, gap: 2 },
  historyMeta: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12.5 },
  historyOutcome: { fontFamily: fonts.labelBold, fontSize: 13 },
  historyPnl: { fontFamily: fonts.monoBold, fontSize: 14, fontVariant: ['tabular-nums'] },
  historyRight: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  historyRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', padding: 13 },
  historyTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 16 },
  memoLink: { color: colors.primary, fontFamily: fonts.labelBold, fontSize: 14 },
  newsCard: { gap: 12 },
  newsMood: { color: colors.primary, fontFamily: fonts.body, fontSize: 13 },
  newsTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  openCard: { gap: 12 },
  openTitle: { color: colors.onSurface, flex: 1, fontFamily: fonts.display, fontSize: 20 },
  openTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  pnlBig: { fontFamily: fonts.monoBold, fontSize: 32, fontVariant: ['tabular-nums'], lineHeight: 36 },
  pnlKicker: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 13 },
  primaryCta: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    boxShadow: '0 6px 16px rgba(147, 0, 25, 0.22)',
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    justifyContent: 'center',
    paddingVertical: 10,
  },
  primaryCtaText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 13.5 },
  receiptGrid: {
    backgroundColor: colors.surfaceContainerLow,
    borderRadius: radii.base,
    flexDirection: 'row',
    gap: 8,
    padding: 12,
  },
  screen: { backgroundColor: colors.background, flex: 1 },
  scrollBody: { gap: 14, paddingHorizontal: 16, paddingTop: 14 },
  secondaryCta: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  secondaryCtaText: { color: colors.onSurface, fontFamily: fonts.labelBold, fontSize: 13.5 },
  sectionHead: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between', marginTop: 4 },
  sectionHint: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  wireItem: {
    borderTopColor: colors.hairline,
    borderTopWidth: 1,
    gap: 3,
    paddingTop: 10,
  },
  wireMeta: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.mono,
    fontSize: 10.5,
    letterSpacing: 0.3,
  },
  wireTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 15, lineHeight: 20 },
  sectionTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 18 },
  shareCircle: {
    alignItems: 'center',
    backgroundColor: colors.crimsonSoft,
    borderRadius: 999,
    height: 32,
    justifyContent: 'center',
    width: 32,
  },
  shareIconBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: 999,
    borderWidth: 1,
    height: 30,
    justifyContent: 'center',
    width: 30,
  },
  stack: { gap: 12 },
  stickyHeader: {
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
    borderBottomColor: colors.hairline,
    borderBottomWidth: 1,
    paddingBottom: 11,
    paddingHorizontal: 16,
  },
  tabLabel: { fontFamily: fonts.labelBold, fontSize: 13 },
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
})
