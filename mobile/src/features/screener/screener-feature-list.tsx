import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useRouter } from 'expo-router'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { FlatList, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useMobileWallet } from '@wallet-ui/react-native-kit'

import { ChairmanFlame } from '@/features/design/ui/chairman-flame'
import {
  CyberDotsBackdrop,
  DaylightCard,
  GradientBackdrop,
  MacroBrandLockup,
  RadialGlow,
} from '@/features/design/ui/macro-brand-lockup'
import { ScanMintModal } from '@/features/design/ui/scan-mint-modal'
import {
  DEVICE_FOLLOWS,
  followSnapshot,
  listFollowed,
  subscribeFollows,
} from '@/features/follow/data-access/follow-store'
import { useFollowSync } from '@/features/follow/use-follow-sync'
import type { ScreenerRow, SessionAsset, Universe } from '@/lib/api-types'
import { updatedAgo } from '@/lib/api-cache'
import { EMPTY, signed, usd } from '@/lib/format'
import { filterRows, moveOf, priceText } from '@/lib/screener'
import { useMarketTf } from '@/lib/timeframe-store'
import { briefRows, buildVerdict } from '@/lib/verdict'
import { brand, colors, fonts, radii, stanceTone } from '@/theme/theme'
import { errorText, useScreener, useSessionDesk } from './data-access/api-client'
import { ScreenerUiAttribution } from './ui/screener-ui-attribution'
import { ScreenerUiError, ScreenerUiLoading } from './ui/screener-ui-state'
import { TimeframeSelector } from './ui/timeframe-selector'

type TapeFilter = 'all' | 'rwa' | 'hot' | 'crypto'

const FILTER_TABS: { id: TapeFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'rwa', label: 'Stocks & Gold' },
  { id: 'hot', label: 'Hot Now' },
  { id: 'crypto', label: 'Crypto' },
]

function getPlainCategory(row: ScreenerRow): string {
  if (row.kind === 'Commodity') return 'Gold'
  if (row.kind === 'Stock') return 'Stock'
  if (row.kind === 'ETF') return 'ETF'
  if (row.universe === 'rwa') return 'RWA'
  return 'Crypto'
}

function getAvatarColors(row: ScreenerRow): { bg: string; fg: string } {
  if (row.kind === 'Commodity') return { bg: '#FFF3D6', fg: '#9A6200' }
  if (row.universe === 'rwa') return { bg: '#FFE8EC', fg: colors.primary }
  if (row.universe === 'majors') return { bg: '#E0F4FF', fg: colors.tertiary }
  return { bg: '#F3EEFF', fg: brand.phantomPurple }
}

/**
 * Tape (Home) Screen adapted from TapeView.tsx:
 * Minimal sticky header with Chairman Flame + MacroStrategy [M] + timeframe selector + Scan button + Search,
 * Underlined filter tabs, Weekend Gap horizontal strip, Hot Right Now dark monolith card,
 * and hairline-divided Live Markets list with star pinning to Brief.
 */
export function ScreenerFeatureList() {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const wallet = useMobileWallet()
  const account = wallet.account
  const address = account ? String(account.address) : DEVICE_FOLLOWS

  const [filter, setFilter] = useState<TapeFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [spotlightIndex, setSpotlightIndex] = useState(0)
  const [pulling, setPulling] = useState(false)
  const [showScanner, setShowScanner] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [tf, setTf] = useMarketTf()

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(id)
  }, [])

  const screener = useScreener('all', tf)
  const tapeReady = Boolean(screener.data) && !screener.isPlaceholderData
  const sessionDesk = useSessionDesk()
  const followVersion = useSyncExternalStore(subscribeFollows, followSnapshot, followSnapshot)
  const { toggleFollow } = useFollowSync()

  const followedSet = useMemo(() => {
    const ids = account ? [...listFollowed(address), ...listFollowed(DEVICE_FOLLOWS)] : listFollowed(DEVICE_FOLLOWS)
    return followVersion >= 0 ? new Set(ids) : new Set(ids)
  }, [account, address, followVersion])

  const allRows = useMemo(() => screener.data?.rows ?? [], [screener.data])

  const deskById = useMemo(() => {
    const map = new Map<string, SessionAsset>()
    for (const asset of sessionDesk.data?.assets ?? []) map.set(asset.id, asset)
    return map
  }, [sessionDesk.data])

  const weekendGapRows = useMemo(() => {
    return allRows.filter((row) => row.universe === 'rwa')
  }, [allRows])

  const hotPicks = useMemo(() => {
    const rwaFirst = [...allRows]
      .filter((r) => r.universe === 'rwa')
      .sort((a, b) => (b.convictionScore || 0) - (a.convictionScore || 0))
    const summaryRows = briefRows(screener.data?.summary, 'all')
    const combined: ScreenerRow[] = []
    const seen = new Set<string>()
    for (const row of [...rwaFirst, ...summaryRows, ...allRows]) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      combined.push(row)
      if (combined.length >= 4) break
    }
    return combined
  }, [allRows, screener.data?.summary])

  const spotlight = hotPicks.length > 0 ? hotPicks[spotlightIndex % hotPicks.length] : null
  const spotlightVerdict = spotlight && tapeReady ? buildVerdict(spotlight, { tf }) : null
  const spotlightMove = spotlight ? moveOf(spotlight) : null

  const filteredRows = useMemo(() => {
    const universeMap: Record<TapeFilter, Universe> = {
      all: 'all',
      rwa: 'rwa',
      hot: 'all',
      crypto: 'solana',
    }
    let list =
      filter === 'crypto'
        ? allRows.filter((r) => r.universe === 'solana' || r.universe === 'majors')
        : filterRows(allRows, universeMap[filter])

    if (filter === 'all') {
      list = [...list].sort((a, b) => (a.universe === 'rwa' ? 0 : 1) - (b.universe === 'rwa' ? 0 : 1))
    } else if (filter === 'hot') {
      list = [...list].sort(
        (a, b) =>
          (b.convictionScore || 0) - (a.convictionScore || 0) ||
          (a.universe === 'rwa' ? 0 : 1) - (b.universe === 'rwa' ? 0 : 1),
      )
    }

    const q = searchQuery.trim().toLowerCase()
    if (!q) return list
    return list.filter(
      (r) =>
        r.ticker.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        (r.poolAddress ?? '').toLowerCase().includes(q),
    )
  }, [allRows, filter, searchQuery])

  const syncedLabel = useMemo(() => {
    const label = updatedAgo(screener.dataUpdatedAt, now)
    if (!label) return 'Live prices · CoinGecko'
    return `Live CoinGecko · ${label}`
  }, [now, screener.dataUpdatedAt])

  const onPull = () => {
    setPulling(true)
    void Promise.all([screener.refetch(), sessionDesk.refetch()]).finally(() => {
      setPulling(false)
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    })
  }

  function handleToggleStar(row: ScreenerRow) {
    const isFav = followedSet.has(row.id)
    void toggleFollow(row.id, !isFav, { registerPush: false })
  }

  const header = (
    <View style={styles.contentStack}>
      {/* Clean Plain-English Underlined Filter Strip */}
      <ScrollView
        contentContainerStyle={styles.filterBar}
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.filterBorder}
      >
        {FILTER_TABS.map((tab) => {
          const selected = filter === tab.id
          return (
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              key={tab.id}
              onPress={() => setFilter(tab.id)}
              style={styles.filterTab}
            >
              <Text style={[styles.filterText, selected ? styles.filterTextOn : styles.filterTextOff]}>
                {tab.label}
              </Text>
              {selected ? (
                <View style={styles.filterUnderline}>
                  <GradientBackdrop borderRadius={999} diagonal={false} stops={[brand.ember, '#DC143C']} />
                </View>
              ) : null}
            </Pressable>
          )
        })}
      </ScrollView>

      {/* WEEKEND GAP — Live Tokenized Proxy vs Friday NYSE Close */}
      {weekendGapRows.length > 0 ? (
        <View style={styles.section}>
          <View style={styles.sectionHead}>
            <View style={styles.sectionHeadLeft}>
              <Text style={styles.sectionTitle}>Weekend Gap</Text>
              <Text style={styles.wkndTag}>SINCE FRIDAY</Text>
            </View>
            <Text style={styles.wkndSub}>Solana price vs Friday close</Text>
          </View>

          <ScrollView contentContainerStyle={styles.wkndRow} horizontal showsHorizontalScrollIndicator={false}>
            {weekendGapRows.map((row) => {
              const desk = deskById.get(row.id)
              const gapPct = desk?.gap ?? row.gapPct
              const gapColor = gapPct == null ? colors.onSurfaceVariant : gapPct >= 0 ? colors.success : colors.primary
              const closePrice = desk?.sessionClose ?? null
              const nowPrice = desk?.priceNow ?? row.price

              return (
                <Pressable
                  key={`wknd-${row.id}`}
                  onPress={() => router.push({ pathname: '/screener/[id]', params: { id: row.id } })}
                  style={({ pressed }) => [styles.wkndCard, pressed ? styles.pressed : null]}
                >
                  <View style={styles.wkndCardTop}>
                    <Text style={styles.wkndTicker}>{row.ticker}</Text>
                    <Text style={styles.wkndCat}>{getPlainCategory(row)}</Text>
                  </View>
                  <Text style={[styles.wkndPct, { color: gapColor }]}>{gapPct != null ? signed(gapPct) : EMPTY}</Text>
                  <Text numberOfLines={1} style={styles.wkndRef}>
                    {closePrice != null ? `Fri ${usd(closePrice)}` : 'Spot'} → {usd(nowPrice)}
                  </Text>
                </Pressable>
              )
            })}
          </ScrollView>
        </View>
      ) : null}

      {/* HOT RIGHT NOW — Dark Obsidian-Crimson Monolith Card */}
      {spotlight && spotlightMove ? (
        <View style={styles.hotCard}>
          <GradientBackdrop
            borderRadius={26}
            stops={[brand.obsidianHotStart, brand.obsidianHotMid, brand.obsidianHotEnd]}
          />
          <RadialGlow color={brand.ember} opacity={0.28} size={200} style={styles.hotGlow} />

          <View style={styles.hotHeader}>
            <View style={styles.hotBrand}>
              <ChairmanFlame orbit={false} size="sm" variant="stamp" />
              <Text style={styles.hotKicker}>HOT RIGHT NOW</Text>
            </View>
            {hotPicks.length > 1 ? (
              <Pressable onPress={() => setSpotlightIndex((i) => (i + 1) % hotPicks.length)}>
                <Text style={styles.hotNext}>
                  Next ({(spotlightIndex % hotPicks.length) + 1}/{hotPicks.length}) →
                </Text>
              </Pressable>
            ) : null}
          </View>

          <View style={styles.hotHero}>
            <View style={styles.hotLeft}>
              <Text style={styles.hotTicker}>${spotlight.ticker}</Text>
              <Text numberOfLines={1} style={styles.hotName}>
                {spotlight.name}
              </Text>
            </View>
            <View style={styles.hotRight}>
              <Text style={styles.hotPrice}>{priceText(spotlight)}</Text>
              <Text
                style={[
                  styles.hotMove,
                  {
                    color:
                      spotlightMove.direction === 'up'
                        ? brand.mintGlow
                        : spotlightMove.direction === 'down'
                          ? brand.roseNeg
                          : 'rgba(255,255,255,0.7)',
                  },
                ]}
              >
                {spotlightMove.value} {spotlight.universe === 'rwa' ? 'since Friday' : '24h'}
              </Text>
            </View>
          </View>

          <View style={styles.sentimentLabels}>
            {(spotlightVerdict?.facts ?? [`Reading the ${tf} tape`]).map((fact) => (
              <Text key={fact} style={styles.sentimentUp}>
                {fact}
              </Text>
            ))}
          </View>

          <View style={styles.hotFooter}>
            <Text numberOfLines={2} style={styles.hotWatch}>
              {spotlightVerdict?.watchNow ?? `Reading the ${tf} tape…`}
            </Text>
            <Pressable
              onPress={() => router.push({ pathname: '/screener/[id]', params: { id: spotlight.id } })}
              style={({ pressed }) => [styles.hotCta, pressed ? styles.pressed : null]}
            >
              <Text style={styles.hotCtaText}>Make a Call</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Live Markets Section Heading */}
      {allRows.length > 0 ? (
        <View style={styles.marketsHeader}>
          <Text style={styles.marketsTitle}>
            {FILTER_TABS.find((t) => t.id === filter)?.label === 'All'
              ? 'Live Markets'
              : FILTER_TABS.find((t) => t.id === filter)?.label}
          </Text>
          <Text style={styles.marketsHint}>
            {tapeReady ? `${tf.toUpperCase()} TAPE` : `READING ${tf.toUpperCase()}`}
          </Text>
        </View>
      ) : null}
    </View>
  )

  return (
    <View style={styles.screen}>
      <CyberDotsBackdrop />

      {/* Minimal Sticky Header */}
      <View style={[styles.stickyHeader, { paddingTop: insets.top + 8 }]}>
        <View style={styles.headerTop}>
          <View style={styles.brandGroup}>
            <MacroBrandLockup size="md" subtitle={`FORM 8-K · ${syncedLabel}`} variant="wave" />
          </View>

          <View style={styles.headerActions}>
            <Pressable accessibilityLabel="Scan Mint" onPress={() => setShowScanner(true)} style={styles.scanBtn}>
              <MaterialIcons color={colors.onSurface} name="qr-code-scanner" size={18} />
            </Pressable>
          </View>
        </View>

        <TimeframeSelector fill onChange={setTf} value={tf} />

        {/* Direct Search Bar */}
        <View style={styles.searchBox}>
          <MaterialIcons color={colors.onSurfaceVariant} name="search" size={18} />
          <TextInput
            onChangeText={setSearchQuery}
            placeholder="Search a stock, gold, or token"
            placeholderTextColor={colors.outline}
            style={styles.searchInput}
            value={searchQuery}
          />
          {searchQuery ? (
            <Pressable accessibilityLabel="Clear search" onPress={() => setSearchQuery('')}>
              <MaterialIcons color={colors.onSurfaceVariant} name="close" size={17} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <FlatList
        contentContainerStyle={[styles.listContent, { paddingBottom: insets.bottom + 116 }]}
        data={filteredRows}
        keyExtractor={(row) => `${row.universe}:${row.id}`}
        ListEmptyComponent={
          screener.isPending ? (
            <ScreenerUiLoading label="Loading prices…" />
          ) : screener.isError && !screener.data ? (
            <ScreenerUiError message={errorText(screener.error)} onRetry={() => void screener.refetch()} />
          ) : (
            <DaylightCard style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>Nothing matches that search.</Text>
              <Text style={styles.emptySub}>Try a ticker, or pull to refresh.</Text>
            </DaylightCard>
          )
        }
        ListFooterComponent={
          screener.data ? (
            <ScreenerUiAttribution fetchedAt={screener.data.fetchedAt} updatedAt={screener.dataUpdatedAt} />
          ) : undefined
        }
        ListHeaderComponent={header}
        refreshControl={
          <RefreshControl
            colors={[colors.crimson]}
            onRefresh={onPull}
            refreshing={pulling}
            tintColor={colors.crimson}
          />
        }
        renderItem={({ item, index }) => {
          const move = moveOf(item)
          const verdict = tapeReady ? buildVerdict(item, { tf }) : null
          const tone = verdict ? stanceTone[verdict.stance] : null
          const avatar = getAvatarColors(item)
          const isFav = followedSet.has(item.id)
          const isFirst = index === 0
          const isLast = index === filteredRows.length - 1

          return (
            <Pressable
              onPress={() => router.push({ pathname: '/screener/[id]', params: { id: item.id } })}
              style={({ pressed }) => [
                styles.marketRow,
                isFirst ? styles.marketRowFirst : null,
                isLast ? styles.marketRowLast : styles.marketRowBorder,
                pressed ? styles.marketRowPressed : null,
              ]}
            >
              {/* Monogram + Name */}
              <View style={styles.rowLeft}>
                <View style={[styles.monogram, { backgroundColor: avatar.bg }]}>
                  <Text style={[styles.monogramText, { color: avatar.fg }]}>{item.ticker.slice(0, 2)}</Text>
                </View>

                <View style={styles.rowMeta}>
                  <View style={styles.rowTitleLine}>
                    <Text numberOfLines={1} style={styles.rowTicker}>
                      {item.ticker}
                    </Text>
                    <Text style={styles.rowCat}>{getPlainCategory(item)}</Text>
                    {verdict && tone ? (
                      <View style={[styles.stanceMini, { backgroundColor: tone.bg }]}>
                        <Text style={[styles.stanceMiniText, { color: tone.fg }]}>{verdict.plain}</Text>
                      </View>
                    ) : (
                      <Text style={styles.rowCat}>…</Text>
                    )}
                  </View>
                  <Text numberOfLines={1} style={styles.rowSub}>
                    {item.name}
                    {item.universe === 'rwa' && item.gapPct != null ? ` · since Friday ${signed(item.gapPct)}` : ''}
                  </Text>
                </View>
              </View>

              {/* Price + Move + Star Pin */}
              <View style={styles.rowRight}>
                <View style={styles.priceCol}>
                  <Text style={styles.rowPrice}>{priceText(item)}</Text>
                  <Text
                    style={[
                      styles.rowMove,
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
                    {move.value}
                  </Text>
                </View>

                <Pressable
                  accessibilityLabel={isFav ? `Unpin ${item.ticker} from Brief` : `Pin ${item.ticker} to Brief`}
                  hitSlop={8}
                  onPress={() => handleToggleStar(item)}
                  style={styles.starBtn}
                >
                  <MaterialIcons
                    color={isFav ? brand.ember : 'rgba(91, 64, 63, 0.35)'}
                    name={isFav ? 'star' : 'star-border'}
                    size={20}
                  />
                </Pressable>
              </View>
            </Pressable>
          )
        }}
      />

      <ScanMintModal
        onClose={() => setShowScanner(false)}
        onSelectAsset={(id) => router.push({ pathname: '/screener/[id]', params: { id } })}
        rows={allRows}
        visible={showScanner}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  brandGroup: { alignItems: 'center', flexDirection: 'row', flexShrink: 1, marginRight: 8 },
  contentStack: { gap: 18, paddingBottom: 8, paddingTop: 14 },
  emptyCard: { alignItems: 'center', gap: 4, paddingVertical: 28 },
  emptySub: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12.5 },
  emptyTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 16 },
  filterBar: { gap: 22, paddingHorizontal: 2 },
  filterBorder: { borderBottomColor: colors.hairline, borderBottomWidth: 1 },
  filterTab: { paddingBottom: 10, position: 'relative' },
  filterText: { fontFamily: fonts.display, fontSize: 14 },
  filterTextOff: { color: 'rgba(91, 64, 63, 0.65)' },
  filterTextOn: { color: colors.onSurface },
  filterUnderline: { bottom: 0, height: 2.5, left: 0, position: 'absolute', right: 0 },
  headerActions: { alignItems: 'center', flexDirection: 'row', gap: 6 },
  headerTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  hotBrand: { alignItems: 'center', flexDirection: 'row', gap: 8 },
  hotCard: {
    borderColor: 'rgba(255, 107, 0, 0.28)',
    borderCurve: 'continuous',
    borderRadius: 26,
    borderWidth: 1,
    boxShadow: '0 18px 46px rgba(147, 0, 25, 0.2)',
    gap: 14,
    overflow: 'hidden',
    padding: 20,
    position: 'relative',
  },
  hotCta: {
    backgroundColor: '#FFFFFF',
    borderRadius: radii.base,
    boxShadow: '0 4px 12px rgba(0,0,0,0.2)',
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  hotCtaText: { color: '#140406', fontFamily: fonts.display, fontSize: 13 },
  hotFooter: {
    alignItems: 'center',
    borderTopColor: 'rgba(255, 255, 255, 0.12)',
    borderTopWidth: 1,
    flexDirection: 'row',
    gap: 12,
    justifyContent: 'space-between',
    paddingTop: 12,
  },
  hotGlow: { position: 'absolute', right: -45, top: -55 },
  hotHeader: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  hotHero: { alignItems: 'flex-end', flexDirection: 'row', gap: 12, justifyContent: 'space-between' },
  hotKicker: { color: brand.amberGold, fontFamily: fonts.monoBold, fontSize: 10.5, letterSpacing: 1.5 },
  hotLeft: { flex: 1 },
  hotMove: { fontFamily: fonts.monoBold, fontSize: 12, fontVariant: ['tabular-nums'], marginTop: 3 },
  hotName: { color: 'rgba(255, 255, 255, 0.68)', fontFamily: fonts.body, fontSize: 13, marginTop: 3 },
  hotNext: { color: 'rgba(255, 255, 255, 0.72)', fontFamily: fonts.mono, fontSize: 11 },
  hotPrice: {
    color: '#FFFFFF',
    fontFamily: fonts.monoBold,
    fontSize: 22,
    fontVariant: ['tabular-nums'],
    lineHeight: 24,
  },
  hotRight: { alignItems: 'flex-end' },
  hotTicker: { color: '#FFFFFF', fontFamily: fonts.display, fontSize: 30, letterSpacing: -0.6, lineHeight: 32 },
  hotWatch: { color: 'rgba(255, 255, 255, 0.8)', flex: 1, fontFamily: fonts.body, fontSize: 12.5, lineHeight: 17 },
  listContent: { paddingHorizontal: 16 },
  marketRow: {
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.94)',
    borderColor: colors.hairline,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  marketRowBorder: { borderBottomColor: 'rgba(227, 190, 188, 0.45)', borderBottomWidth: 1 },
  marketRowFirst: { borderTopLeftRadius: 22, borderTopRightRadius: 22, borderTopWidth: 1 },
  marketRowLast: {
    borderBottomLeftRadius: 22,
    borderBottomRightRadius: 22,
    borderBottomWidth: 1,
    boxShadow: '0 6px 24px rgba(39, 24, 23, 0.04)',
  },
  marketRowPressed: { backgroundColor: colors.surfaceContainerLow },
  marketsHeader: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between' },
  marketsHint: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5, letterSpacing: 1.1 },
  marketsTitle: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 18, letterSpacing: -0.2 },
  monogram: { alignItems: 'center', borderRadius: 999, height: 40, justifyContent: 'center', width: 40 },
  monogramText: { fontFamily: fonts.display, fontSize: 13 },
  pressed: { opacity: 0.9, transform: [{ scale: 0.97 }] },
  priceCol: { alignItems: 'flex-end', minWidth: 72 },
  rowCat: { color: colors.onSurfaceVariant, fontFamily: fonts.monoBold, fontSize: 10, textTransform: 'uppercase' },
  rowLeft: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 11 },
  rowMeta: { flex: 1, gap: 2 },
  rowMove: { fontFamily: fonts.monoBold, fontSize: 11.5, fontVariant: ['tabular-nums'], marginTop: 2 },
  rowPrice: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 14, fontVariant: ['tabular-nums'] },
  rowRight: { alignItems: 'center', flexDirection: 'row', gap: 6 },
  rowSub: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12 },
  rowTicker: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 15.5 },
  rowTitleLine: { alignItems: 'center', flexDirection: 'row', gap: 6 },
  scanBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: 999,
    borderWidth: 1,
    height: 38,
    justifyContent: 'center',
    width: 38,
  },
  screen: { backgroundColor: colors.background, flex: 1 },
  searchBox: {
    alignItems: 'center',
    backgroundColor: 'rgba(255, 240, 239, 0.9)',
    borderColor: colors.hairline,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 13,
    paddingVertical: 9,
  },
  searchInput: {
    color: colors.onSurface,
    flex: 1,
    fontFamily: fonts.body,
    fontSize: 14,
    padding: 0,
  },
  section: { gap: 10 },
  sectionHead: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between' },
  sectionHeadLeft: { alignItems: 'baseline', flexDirection: 'row', gap: 8 },
  sectionTitle: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 16 },
  sentimentFill: { borderRadius: 999, height: '100%' },
  sentimentLabels: { flexDirection: 'row', justifyContent: 'space-between' },
  sentimentScore: { color: brand.roseNeg, fontFamily: fonts.monoBold, fontSize: 11, fontVariant: ['tabular-nums'] },
  sentimentTrack: {
    backgroundColor: 'rgba(255, 51, 92, 0.3)',
    borderRadius: 999,
    height: 6,
    overflow: 'hidden',
    width: '100%',
  },
  sentimentUp: { color: brand.mintGlow, fontFamily: fonts.monoBold, fontSize: 11 },
  sentimentWrap: { gap: 6 },
  stanceMini: { borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1.5 },
  stanceMiniText: { fontFamily: fonts.monoBold, fontSize: 9 },
  starBtn: { padding: 4 },
  stickyHeader: {
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
    borderBottomColor: 'rgba(227, 190, 188, 0.45)',
    borderBottomWidth: 1,
    gap: 11,
    paddingBottom: 12,
    paddingHorizontal: 16,
    zIndex: 20,
  },
  wkndCard: {
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderCurve: 'continuous',
    borderRadius: 18,
    borderTopColor: brand.btcOrange,
    borderTopWidth: 3,
    borderWidth: 1,
    boxShadow: '0 4px 14px rgba(39, 24, 23, 0.04)',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 10,
    width: 142,
  },
  wkndCardTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  wkndCat: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 9.5, textTransform: 'uppercase' },
  wkndPct: { fontFamily: fonts.monoBold, fontSize: 16, fontVariant: ['tabular-nums'] },
  wkndRef: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10, fontVariant: ['tabular-nums'] },
  wkndRow: { gap: 10, paddingHorizontal: 2 },
  wkndSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10 },
  wkndTag: { color: brand.ember, fontFamily: fonts.monoBold, fontSize: 10.5 },
  wkndTicker: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 13.5 },
})
