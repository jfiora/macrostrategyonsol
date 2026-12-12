import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { useMobileWallet } from '@wallet-ui/react-native-kit'

import { ChairmanFlame } from '@/features/design/ui/chairman-flame'
import { CyberDotsBackdrop, DaylightCard, GradientBackdrop, SheenSweep } from '@/features/design/ui/macro-brand-lockup'
import { ScreenerUiError, ScreenerUiLoading } from '@/features/screener/ui/screener-ui-state'
import { useSeekerStatus } from '@/features/seeker/use-seeker-sgt'
import { useSkrDomain, useSkrDomains } from '@/features/seeker/use-skr-domain'
import { ellipsify } from '@/features/wallet/util/ellipsify'
import { SOCIAL_BASE_URL } from '@/lib/config'
import { EMPTY } from '@/lib/format'
import { fetchBoard, fetchFeed, formatHit, type Score } from '@/lib/track'
import { brand, colors, fonts, radii } from '@/theme/theme'

function scoreText(score: Score): string {
  const rate = formatHit(score.hitRate, score.n)
  if (rate !== EMPTY) return rate
  return `- · N=${score.n}`
}

/**
 * Ranks (Leaderboard) Screen adapted from RanksView.tsx:
 * Sticky header with Chairman Flame (wave), filter pills, Engine vs Auditors spotlight card,
 * and ranked leaderboard rows with expandable inline drawer.
 * Strictly honors Data Honesty: every rate is shown with N from the live social board.
 */
export function TrackFeatureRecord() {
  const insets = useSafeAreaInsets()
  const client = useQueryClient()
  const wallet = useMobileWallet()
  const myAddress = wallet.account ? String(wallet.account.address) : ''

  const [pulling, setPulling] = useState(false)
  const [filter, setFilter] = useState<'all' | 'auditors' | 'engine'>('all')
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const enabled = SOCIAL_BASE_URL != null
  const board = useQuery({
    queryKey: ['social-board', SOCIAL_BASE_URL],
    enabled,
    queryFn: () => fetchBoard(SOCIAL_BASE_URL as string),
  })
  const feed = useQuery({
    queryKey: ['social-feed', SOCIAL_BASE_URL],
    enabled,
    queryFn: () => fetchFeed(SOCIAL_BASE_URL as string),
  })

  const engine = useMemo(() => board.data?.engine ?? { n: 0, hitRate: null }, [board.data?.engine])
  const auditors = useMemo(() => board.data?.auditors ?? [], [board.data?.auditors])
  const auditorAddresses = useMemo(() => auditors.map((a) => a.address), [auditors])
  const skrByAddress = useSkrDomains(auditorAddresses)
  const mySkr = useSkrDomain(myAddress)
  const mySeeker = useSeekerStatus(myAddress)
  const myAuditor = useMemo(
    () => (myAddress ? (auditors.find((a) => a.address === myAddress) ?? null) : null),
    [auditors, myAddress],
  )
  const myRankIdx = myAddress ? auditors.findIndex((a) => a.address === myAddress) : -1

  const rowsToShow = useMemo(() => {
    const engineRow = {
      id: 'engine-bot',
      address: 'MacroStrategy Engine',
      isBot: true,
      n: engine.n,
      hitRate: engine.hitRate,
    }
    const auditorRows = auditors.map((a) => ({
      id: a.address,
      address: a.address,
      isBot: false,
      n: a.n,
      hitRate: a.hitRate,
    }))
    if (filter === 'engine') return [engineRow]
    if (filter === 'auditors') return auditorRows
    return [engineRow, ...auditorRows].sort((a, b) => (b.hitRate ?? -1) - (a.hitRate ?? -1))
  }, [auditors, engine.hitRate, engine.n, filter])

  const onPull = () => {
    setPulling(true)
    void Promise.all([
      client.invalidateQueries({ queryKey: ['social-board'] }),
      client.invalidateQueries({ queryKey: ['social-feed'] }),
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
            <ChairmanFlame size="md" variant="wave" />
            <View>
              <Text style={styles.headerTitle}>Ranks</Text>
              <Text style={styles.headerSub}>FORM 8-K · ENGINE VS COMMUNITY</Text>
            </View>
          </View>

          <View style={styles.verifiedPill}>
            <MaterialIcons color="#FFFFFF" name="verified" size={14} />
            <Text style={styles.verifiedText}>Devnet Proof</Text>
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
        {/* Filter Chips */}
        <View style={styles.chipsRow}>
          {(
            [
              { id: 'all', label: 'All Callers' },
              { id: 'auditors', label: `Auditors (${auditors.length})` },
              { id: 'engine', label: 'Engine Baseline' },
            ] as const
          ).map((item) => {
            const active = filter === item.id
            return (
              <Pressable
                key={item.id}
                onPress={() => setFilter(item.id)}
                style={[styles.chip, active ? styles.chipActive : styles.chipIdle]}
              >
                <Text style={[styles.chipText, { color: active ? '#FFFFFF' : colors.onSurface }]}>{item.label}</Text>
              </Pressable>
            )
          })}
        </View>

        {/* Your Edge vs Engine Spotlight */}
        <View style={styles.spotlightCard}>
          <GradientBackdrop
            borderRadius={20}
            stops={[brand.obsidianHotStart, brand.obsidianHotMid, brand.obsidianHotEnd]}
          />
          <SheenSweep />
          <View style={styles.spotlightHead}>
            <Text style={styles.spotlightHandle}>
              {myAddress
                ? mySkr.data
                  ? `${mySkr.data} (${ellipsify(myAddress, 4)})`
                  : ellipsify(myAddress, 4)
                : 'Connect Wallet'}{' '}
              · {myRankIdx >= 0 ? `#${myRankIdx + 1}` : 'Unranked'}
              {mySeeker.data?.verified ? ' · Seeker' : ''}
            </Text>
            <Text style={styles.spotlightResolved}>{(feed.data ?? []).length} resolved calls</Text>
          </View>

          <View style={styles.spotlightGrid}>
            <View style={styles.gridCol}>
              <Text style={styles.gridLabel}>YOUR RECORD</Text>
              <Text style={styles.gridVal}>{myAuditor ? scoreText(myAuditor) : `- · N=0`}</Text>
            </View>
            <View style={styles.gridCol}>
              <Text style={styles.gridLabel}>ENGINE</Text>
              <Text style={styles.gridVal}>{scoreText(engine)}</Text>
            </View>
            <View style={[styles.gridCol, styles.alignEnd]}>
              <Text style={styles.gridLabel}>AUDITORS</Text>
              <Text style={styles.gridVal}>{auditors.length}</Text>
            </View>
          </View>
        </View>

        {!enabled ? (
          <DaylightCard style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>Social service not configured</Text>
            <Text style={styles.emptySub}>Set EXPO_PUBLIC_SOCIAL_URL to load verified caller rankings.</Text>
          </DaylightCard>
        ) : board.isPending ? (
          <ScreenerUiLoading label="Loading leaderboard…" />
        ) : board.isError ? (
          <ScreenerUiError message="Track record did not load." onRetry={() => void board.refetch()} />
        ) : (
          <View style={styles.rowsStack}>
            {rowsToShow.map((row, idx) => {
              const expanded = expandedId === row.id
              const badgeStyle = row.isBot
                ? { bg: colors.tertiary, fg: '#FFFFFF' }
                : idx === 0
                  ? { bg: colors.primary, fg: '#FFFFFF' }
                  : idx === 1
                    ? { bg: colors.crimsonSoft, fg: colors.primary }
                    : { bg: colors.surfaceContainer, fg: colors.onSurfaceVariant }

              return (
                <View key={row.id} style={styles.rowWrap}>
                  <Pressable
                    onPress={() => setExpandedId(expanded ? null : row.id)}
                    style={[styles.rankCard, row.isBot ? styles.rankBot : idx === 0 ? styles.rankFirst : null]}
                  >
                    <View style={styles.rankLeft}>
                      <View style={[styles.rankBadge, { backgroundColor: badgeStyle.bg }]}>
                        <Text style={[styles.rankNum, { color: badgeStyle.fg }]}>{idx + 1}</Text>
                      </View>
                      <View style={styles.rankIdentity}>
                        <View style={styles.rankNameLine}>
                          <Text numberOfLines={1} style={styles.rankAddress}>
                            {row.isBot
                              ? row.address
                              : skrByAddress.get(row.address)
                                ? `${skrByAddress.get(row.address)} · ${ellipsify(row.address, 4)}`
                                : ellipsify(row.address, 5)}
                          </Text>
                          {row.isBot ? (
                            <View style={styles.botPill}>
                              <Text style={styles.botPillText}>ENGINE</Text>
                            </View>
                          ) : (
                            <MaterialIcons color={colors.primary} name="verified" size={14} />
                          )}
                        </View>
                        <Text style={styles.rankMeta}>
                          N={row.n} · {row.isBot ? 'Closed-candle oracle' : 'Devnet caller'}
                        </Text>
                      </View>
                    </View>

                    <View style={styles.rankRight}>
                      <Text style={styles.rankPct}>{scoreText(row)}</Text>
                      <Text style={styles.rankScore}>{row.isBot ? 'Baseline' : 'Verified'}</Text>
                    </View>
                  </Pressable>

                  {expanded ? (
                    <View style={styles.drawer}>
                      <Text selectable style={styles.drawerText}>
                        {row.isBot ? 'MacroStrategy deterministic SMC/Wyckoff engine' : row.address}
                      </Text>
                    </View>
                  ) : null}
                </View>
              )
            })}

            {auditors.length === 0 ? (
              <DaylightCard style={styles.emptyCard}>
                <Text style={styles.emptySub}>No auditor with a resolved thesis yet. Seal a call to appear here.</Text>
              </DaylightCard>
            ) : null}
          </View>
        )}

        <Text style={styles.footerText}>Data by CoinGecko API · Paper theses · 0 Deletes</Text>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  alignEnd: { alignItems: 'flex-end' },
  botPill: {
    backgroundColor: colors.tertiaryContainer,
    borderRadius: radii.full,
    paddingHorizontal: 7,
    paddingVertical: 1.5,
  },
  botPillText: { color: colors.onTertiaryContainer, fontFamily: fonts.monoBold, fontSize: 9.5 },
  chip: { borderRadius: radii.full, paddingHorizontal: 13, paddingVertical: 7 },
  chipActive: { backgroundColor: colors.primary },
  chipIdle: { backgroundColor: colors.surfaceContainerLowest, borderColor: colors.hairline, borderWidth: 1 },
  chipText: { fontFamily: fonts.monoBold, fontSize: 11.5 },
  chipsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  drawer: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.base,
    borderWidth: 1,
    padding: 10,
  },
  drawerText: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  emptyCard: { alignItems: 'center', gap: 4, paddingVertical: 20 },
  emptySub: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12.5, textAlign: 'center' },
  emptyTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 15.5 },
  footerText: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11, textAlign: 'center' },
  gridCol: { flex: 1, gap: 2 },
  gridLabel: { color: 'rgba(255, 213, 223, 0.72)', fontFamily: fonts.mono, fontSize: 10, letterSpacing: 0.6 },
  gridVal: { color: '#FFFFFF', fontFamily: fonts.monoBold, fontSize: 18, fontVariant: ['tabular-nums'] },
  headerLeft: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  headerRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  headerSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  headerTitle: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 19 },
  rankAddress: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 14.5 },
  rankBadge: { alignItems: 'center', borderRadius: 999, height: 28, justifyContent: 'center', width: 28 },
  rankBot: { backgroundColor: colors.tertiaryContainer, borderColor: 'rgba(0, 77, 99, 0.3)' },
  rankCard: {
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.92)',
    borderColor: colors.hairline,
    borderCurve: 'continuous',
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    padding: 13,
  },
  rankFirst: { borderColor: 'rgba(184, 29, 43, 0.3)', boxShadow: '0 6px 24px rgba(147, 0, 25, 0.06)' },
  rankIdentity: { flex: 1, gap: 2 },
  rankLeft: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 10 },
  rankMeta: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  rankNameLine: { alignItems: 'center', flexDirection: 'row', gap: 5 },
  rankNum: { fontFamily: fonts.monoBold, fontSize: 11.5 },
  rankPct: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 15, fontVariant: ['tabular-nums'] },
  rankRight: { alignItems: 'flex-end' },
  rankScore: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5, fontVariant: ['tabular-nums'] },
  rowWrap: { gap: 6 },
  rowsStack: { gap: 8 },
  screen: { backgroundColor: colors.background, flex: 1 },
  scrollBody: { gap: 16, paddingHorizontal: 16, paddingTop: 14 },
  spotlightCard: {
    borderColor: 'rgba(255, 107, 0, 0.28)',
    borderRadius: 20,
    borderWidth: 1,
    gap: 12,
    overflow: 'hidden',
    padding: 16,
  },
  spotlightGrid: {
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: radii.base,
    flexDirection: 'row',
    gap: 8,
    padding: 12,
  },
  spotlightHandle: { color: brand.amberGold, flex: 1, fontFamily: fonts.monoBold, fontSize: 11.5 },
  spotlightHead: { alignItems: 'center', flexDirection: 'row', gap: 8, justifyContent: 'space-between' },
  spotlightResolved: { color: brand.mintGlow, fontFamily: fonts.monoBold, fontSize: 11 },
  stickyHeader: {
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
    borderBottomColor: colors.hairline,
    borderBottomWidth: 1,
    paddingBottom: 11,
    paddingHorizontal: 16,
  },
  verifiedPill: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    boxShadow: '0 4px 12px rgba(147, 0, 25, 0.18)',
    flexDirection: 'row',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  verifiedText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 11.5 },
})
