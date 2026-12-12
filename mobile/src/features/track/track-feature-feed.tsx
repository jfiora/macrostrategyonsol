import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useQuery } from '@tanstack/react-query'
import { useRouter } from 'expo-router'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Haptics from 'expo-haptics'
import { useMobileWallet } from '@wallet-ui/react-native-kit'

import { setImmersiveBrief, useImmersiveBrief } from '@/features/design/data-access/ui-state-store'
import { GradientBackdrop, RadialGlow } from '@/features/design/ui/macro-brand-lockup'
import { SmcChartSvg, WaveSparklineSvg } from '@/features/design/ui/sparkline-svg'
import { NewsPreview } from '@/features/feed/news-preview'
import {
  DEVICE_FOLLOWS,
  followSnapshot,
  listFollowed,
  subscribeFollows,
} from '@/features/follow/data-access/follow-store'
import { useFollowSync } from '@/features/follow/use-follow-sync'
import { errorText, fetchJson, useScreener, useTape } from '@/features/screener/data-access/api-client'
import { ScreenerUiError, ScreenerUiLoading } from '@/features/screener/ui/screener-ui-state'
import { TimeframeSelector } from '@/features/screener/ui/timeframe-selector'
import type { NewsHeadline, NewsResponse, ScreenerRow } from '@/lib/api-types'
import { pickDeck } from '@/lib/deck'
import { moodLabel } from '@/lib/digest'
import { postedLabel } from '@/lib/news-excerpt'
import { EMPTY, compactUsd, reserveUsd, signed, usd } from '@/lib/format'
import { liquidityText, moveOf, priceText, sourceLabel, tapePath, topDriver } from '@/lib/screener'
import { useMarketTf } from '@/lib/timeframe-store'
import { briefRows, buildVerdict, withTapeRead } from '@/lib/verdict'
import { brand, fonts, radii } from '@/theme/theme'

/**
 * Brief (Center Hub) Screen adapted from FavoritesView.tsx:
 * Dark obsidian-crimson stage (`#090103`), radial crimson spotlight glow,
 * centered explosive monolith card with horizontal swipe (next/prev ticker)
 * and vertical swipe-up into Full-Screen Immersive Brief, plus Ticker Manager drawer.
 */
export function TrackFeatureFeed() {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const wallet = useMobileWallet()
  const account = wallet.account
  const address = account ? String(account.address) : ''
  const { toggleFollow } = useFollowSync()

  const followVersion = useSyncExternalStore(subscribeFollows, followSnapshot, followSnapshot)
  const [tf, setTf] = useMarketTf()
  const screener = useScreener('all', tf)
  const tapeReady = Boolean(screener.data) && !screener.isPlaceholderData
  const immersive = useImmersiveBrief()

  const [activeIndex, setActiveIndex] = useState(0)
  const [showManageDrawer, setShowManageDrawer] = useState(false)
  const [pickerFilter, setPickerFilter] = useState<'rwa' | 'all'>('rwa')
  const [story, setStory] = useState<NewsHeadline | null>(null)

  const allRows = useMemo(() => screener.data?.rows ?? [], [screener.data])

  const followedIds = useMemo(() => {
    const ids = [...listFollowed(address), ...listFollowed(DEVICE_FOLLOWS)]
    return followVersion >= 0 ? [...new Set(ids)] : ids
  }, [address, followVersion])

  const deck = useMemo(() => {
    const rwaDefault = allRows.filter((r) => r.universe === 'rwa')
    const brief = briefRows(screener.data?.summary, 'all')
    const fallback = [...rwaDefault, ...brief]
    return pickDeck(allRows, followedIds, fallback)
  }, [allRows, followedIds, screener.data])

  const cards = deck.cards
  const safeIndex = cards.length > 0 ? activeIndex % cards.length : 0
  const activeRow: ScreenerRow | null = cards[safeIndex] ?? null

  const tape = useTape(activeRow ? tapePath(activeRow, tf) : null)
  const newsQuery = useQuery({
    queryKey: ['api', `/news?coin=${activeRow?.coinId ?? ''}`],
    enabled: immersive && Boolean(activeRow?.coinId),
    queryFn: () => fetchJson<NewsResponse>(`/news?coin=${encodeURIComponent(activeRow?.coinId as string)}`),
    staleTime: 5 * 60_000,
  })

  const dragX = useSharedValue(0)
  const dragY = useSharedValue(0)

  function stepCard(delta: number) {
    if (cards.length <= 1) return
    void Haptics.selectionAsync()
    setActiveIndex((cur) => (cur + delta + cards.length) % cards.length)
  }

  function openImmersive() {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    setImmersiveBrief(true)
  }

  const panGesture = Gesture.Pan()
    .onUpdate((e) => {
      dragX.value = e.translationX * 0.65
      dragY.value = Math.min(20, Math.max(-120, e.translationY * 0.65))
    })
    .onEnd((e) => {
      const absX = Math.abs(e.translationX)
      const absY = Math.abs(e.translationY)
      if ((e.translationY < -55 && absY >= absX * 0.85) || e.velocityY < -420) {
        runOnJS(openImmersive)()
      } else if (e.translationX < -52 || e.velocityX < -380) {
        runOnJS(stepCard)(1)
      } else if (e.translationX > 52 || e.velocityX > 380) {
        runOnJS(stepCard)(-1)
      }
      dragX.value = withSpring(0, { damping: 22, stiffness: 260 })
      dragY.value = withSpring(0, { damping: 22, stiffness: 260 })
    })

  const cardMotionStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: dragX.value }, { translateY: dragY.value }, { rotate: `${(dragX.value / 220) * 6}deg` }],
  }))

  const pickerRows = useMemo(() => {
    if (pickerFilter === 'rwa') return allRows.filter((r) => r.universe === 'rwa')
    return allRows
  }, [allRows, pickerFilter])

  const validCandles = useMemo(
    () => (tape.data?.candles ?? []).filter((c) => Number.isFinite(c.c) && c.c > 0),
    [tape.data?.candles],
  )
  const candleTimes = useMemo(() => validCandles.map((c) => c.t), [validCandles])
  const candlePoints = useMemo(() => {
    const closes = validCandles.map((c) => c.c)
    if (closes.length >= 2) return closes
    if (activeRow?.entry && activeRow.price) {
      return [activeRow.entry, activeRow.price]
    }
    if (activeRow?.price && activeRow.price > 0) {
      return [activeRow.price, activeRow.price]
    }
    return []
  }, [activeRow, validCandles])

  const paddedIdx = String(safeIndex + 1).padStart(2, '0')
  const paddedTotal = String(Math.max(1, cards.length)).padStart(2, '0')

  const tapeMatches = tape.data?.tf === tf
  const activeVerdict =
    activeRow && (tapeMatches || tapeReady)
      ? buildVerdict(tapeMatches ? withTapeRead(activeRow, tape.data, tf) : activeRow, {
          tf,
          htf: tapeMatches ? (tape.data?.engineV2?.htfBias ?? null) : null,
        })
      : null
  const activeMove = activeRow ? moveOf(activeRow) : null
  const newsData = newsQuery.data

  const stanceAccentColor =
    activeVerdict?.stance === 'BULLISH'
      ? brand.mintGlow
      : activeVerdict?.stance === 'BEARISH'
        ? brand.roseNeg
        : brand.amberWarn

  const categoryLabel = activeRow
    ? activeRow.universe === 'rwa'
      ? 'TOKENIZED RWA'
      : activeRow.universe === 'majors'
        ? 'MAJOR CRYPTO'
        : 'SOLANA POOL'
    : 'BRIEF'

  return (
    <View style={[styles.stageRoot, { paddingTop: insets.top + 8 }]}>
      {/* Explosive Radial Crimson Spotlight */}
      <RadialGlow color="#E11D48" opacity={0.55} size={460} style={styles.centerGlow} />
      <RadialGlow color="#FF1F4B" opacity={0.28} size={260} style={styles.rimGlow} />

      {/* ULTRA-MINIMAL TOP BAR */}
      <View style={styles.topBar}>
        <View style={styles.topBarLeft}>
          <Text style={styles.briefWord}>BRIEF</Text>
          <Text style={styles.counterText}>{cards.length > 0 ? `${paddedIdx} / ${paddedTotal}` : '00 / 00'}</Text>
        </View>

        <View style={styles.topBarRight}>
          <Pressable
            onPress={() => setShowManageDrawer(true)}
            style={({ pressed }) => [styles.tickersBtn, pressed ? styles.pressed : null]}
          >
            <MaterialIcons color="#7A0016" name="add" size={15} />
            <Text style={styles.tickersBtnText}>Tickers</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.tfBar}>
        <TimeframeSelector fill onChange={setTf} tone="dark" value={tf} />
      </View>

      {/* CENTERED MONOLITH STAGE */}
      <View style={styles.deckStage}>
        {screener.isPending && !screener.data ? (
          <ScreenerUiLoading label="Loading Brief deck…" />
        ) : screener.isError && !screener.data ? (
          <ScreenerUiError message={errorText(screener.error)} onRetry={() => void screener.refetch()} />
        ) : !activeRow || !activeMove ? (
          <View style={styles.emptyWrap}>
            <Text style={styles.emptyTitle}>No assets in Brief</Text>
            <Text style={styles.emptySub}>Tap Tickers above to pin assets or pull Tape to refresh.</Text>
          </View>
        ) : (
          <>
            {/* Sculptural Depth Silhouette */}
            {cards.length > 1 ? <View pointerEvents="none" style={styles.depthCard} /> : null}

            <GestureDetector gesture={panGesture}>
              <Animated.View style={[styles.monolithWrap, cardMotionStyle]}>
                <View style={styles.monolithCard}>
                  <GradientBackdrop
                    borderRadius={30}
                    stops={[brand.briefCardStart, brand.briefCardMid, brand.briefCardEnd]}
                  />
                  <View pointerEvents="none" style={styles.specularTop} />
                  <RadialGlow color={brand.briefAccent} opacity={0.38} size={200} style={styles.cardCornerGlow} />

                  {/* 1. Unboxed Quiet Kicker */}
                  <View style={styles.kickerRow}>
                    <Text numberOfLines={1} style={styles.kickerLeft}>
                      {categoryLabel} · {activeRow.assetType.toUpperCase()}
                    </Text>
                    <Text style={styles.kickerRight}>
                      {activeRow.source === 'coingecko-onchain' ? 'ONCHAIN CG' : 'LIVE CG'}
                    </Text>
                  </View>

                  {/* 2. Monumental Ticker + Tabular Price */}
                  <View style={styles.heroBlock}>
                    <View style={styles.heroRow}>
                      <Text style={styles.heroTicker}>${activeRow.ticker}</Text>
                      <Text style={[styles.stanceTag, { color: stanceAccentColor }]}>
                        {activeVerdict?.plain ?? '…'}
                      </Text>
                    </View>

                    <View style={styles.priceRow}>
                      <Text numberOfLines={1} style={styles.assetName}>
                        {activeRow.name}
                      </Text>
                      <View style={styles.pricePair}>
                        <Text style={styles.heroPrice}>{priceText(activeRow)}</Text>
                        <Text
                          style={[
                            styles.heroMove,
                            {
                              color:
                                activeMove.direction === 'up'
                                  ? brand.mintGlow
                                  : activeMove.direction === 'down'
                                    ? brand.roseNegLight
                                    : 'rgba(255,255,255,0.7)',
                            },
                          ]}
                        >
                          {activeMove.value}
                        </Text>
                      </View>
                    </View>
                  </View>

                  {/* 3. Full-Bleed Kinetic Sparkline Wave */}
                  {candlePoints.length >= 2 ? (
                    <View style={styles.waveBleed}>
                      <WaveSparklineSvg height={78} points={candlePoints} />
                    </View>
                  ) : null}

                  {/* 4. Unboxed Verdict Prose */}
                  <Text numberOfLines={2} style={styles.verdictProse}>
                    {activeVerdict?.watchNow ?? `Reading the ${tf} tape…`}
                  </Text>

                  {/* 5. Razor-Clean 3-Column Hairline Metrics */}
                  <View style={styles.metricsStrip}>
                    <View style={styles.metricCell}>
                      <Text style={[styles.metricLabel, { color: brand.mintGlow }]}>
                        {activeRow.universe === 'rwa' ? 'SINCE FRIDAY' : '24H'}
                      </Text>
                      <Text numberOfLines={1} style={styles.metricValue}>
                        {activeRow.universe === 'rwa' ? signed(activeRow.gapPct) : signed(activeRow.change24h)}
                      </Text>
                    </View>
                    <View style={[styles.metricCell, styles.metricDivider]}>
                      <Text style={[styles.metricLabel, { color: brand.amberWarn }]}>NOW</Text>
                      <Text numberOfLines={1} style={styles.metricValue}>
                        {priceText(activeRow)}
                      </Text>
                    </View>
                    <View style={[styles.metricCell, styles.metricDivider]}>
                      <Text style={[styles.metricLabel, { color: brand.briefRose }]}>
                        {activeRow.universe === 'rwa' ? 'POOL' : 'VOLUME'}
                      </Text>
                      <Text numberOfLines={1} style={styles.metricValue}>
                        {activeRow.universe === 'rwa' ? liquidityText(activeRow) : compactUsd(activeRow.volume24h)}
                      </Text>
                    </View>
                  </View>

                  {/* 6. High-Contrast Primary CTA */}
                  <Pressable
                    onPress={() => router.push({ pathname: '/screener/[id]', params: { id: activeRow.id } })}
                    style={({ pressed }) => [styles.sealCta, pressed ? styles.pressed : null]}
                  >
                    <MaterialIcons color="#7D0016" name="verified" size={18} />
                    <Text style={styles.sealCtaText}>Seal ${activeRow.ticker}</Text>
                  </Pressable>
                  <Text style={styles.cardDisclaimer}>
                    {activeRow.universe === 'rwa' || activeRow.source === 'coingecko-spot' ? 'Proxy print · ' : ''}
                    Data by CoinGecko API · Not financial advice.
                  </Text>
                </View>
              </Animated.View>
            </GestureDetector>

            {/* Progress Ticks */}
            {cards.length > 1 ? (
              <View style={styles.ticksRow}>
                {cards.map((card, idx) => {
                  const isCur = idx === safeIndex
                  return (
                    <Pressable key={card.id} onPress={() => setActiveIndex(idx)} style={styles.tickBtn}>
                      <View style={[styles.tickBar, isCur ? styles.tickBarOn : styles.tickBarOff]} />
                    </Pressable>
                  )
                })}
              </View>
            ) : null}

            {/* Swipe Up Trigger */}
            <Pressable
              onPress={openImmersive}
              style={[styles.swipeUpBtn, { marginBottom: Math.max(insets.bottom, 12) + 84 }]}
            >
              <MaterialIcons color={brand.roseNeg} name="keyboard-double-arrow-up" size={18} />
              <Text style={styles.swipeUpText}>More on this</Text>
            </Pressable>
          </>
        )}
      </View>

      {/* FULL-SCREEN IMMERSIVE BRIEF MODAL */}
      <Modal
        animationType="slide"
        onRequestClose={() => setImmersiveBrief(false)}
        transparent={false}
        visible={immersive && activeRow != null}
      >
        {activeRow && activeMove ? (
          <View style={styles.immersiveRoot}>
            <RadialGlow color="#DC143C" opacity={0.32} size={420} style={styles.immersiveGlow} />

            {/* Sticky Immersive Header */}
            <View style={[styles.immersiveHeader, { paddingTop: insets.top + 8 }]}>
              <Pressable onPress={() => setImmersiveBrief(false)} style={styles.handleBar} />
              <View style={styles.immersiveHeaderRow}>
                <View style={styles.immersiveTitleRow}>
                  <Text style={styles.immersiveTicker}>${activeRow.ticker}</Text>
                  <Text style={styles.immersiveKicker}>{sourceLabel(activeRow.source).toUpperCase()}</Text>
                </View>

                <View style={styles.immersiveNav}>
                  {cards.length > 1 ? (
                    <>
                      <Pressable onPress={() => stepCard(-1)} style={styles.immersiveIconBtn}>
                        <MaterialIcons color="#FFFFFF" name="chevron-left" size={20} />
                      </Pressable>
                      <Pressable onPress={() => stepCard(1)} style={styles.immersiveIconBtn}>
                        <MaterialIcons color="#FFFFFF" name="chevron-right" size={20} />
                      </Pressable>
                    </>
                  ) : null}
                  <Pressable onPress={() => setImmersiveBrief(false)} style={styles.immersiveCloseBtn}>
                    <MaterialIcons color="#6E0014" name="close" size={18} />
                  </Pressable>
                </View>
              </View>
            </View>

            <ScrollView
              contentContainerStyle={[styles.immersiveScroll, { paddingBottom: insets.bottom + 104 }]}
              showsVerticalScrollIndicator={false}
            >
              {/* Monumental Price + Chart */}
              <View style={styles.immersiveSection}>
                <Text style={styles.immersiveCat}>
                  {categoryLabel} · {activeRow.name}
                </Text>
                <View style={styles.immersivePriceRow}>
                  <Text style={styles.immersivePrice}>{priceText(activeRow)}</Text>
                  <Text
                    style={[
                      styles.immersiveMove,
                      { color: activeMove.direction === 'up' ? brand.mintGlow : brand.roseNeg },
                    ]}
                  >
                    {activeMove.value}
                  </Text>
                </View>

                <View style={styles.tfRow}>
                  {(['15m', '1h', '4h', '1d'] as const).map((item) => {
                    const active = tf === item
                    return (
                      <Pressable
                        key={item}
                        onPress={() => setTf(item)}
                        style={[styles.tfChip, active ? styles.tfChipOn : styles.tfChipOff]}
                      >
                        <Text style={[styles.tfText, active ? styles.tfTextOn : styles.tfTextOff]}>{item}</Text>
                      </Pressable>
                    )
                  })}
                </View>

                {candlePoints.length >= 2 ? (
                  <SmcChartSvg
                    candleTimes={candleTimes}
                    dark
                    entry={tape.data?.reading?.entry ?? activeRow.entry}
                    level={tape.data?.reading?.level ?? activeRow.level}
                    paint={tape.data?.reading?.paint}
                    points={candlePoints}
                  />
                ) : (
                  <Text style={styles.newsMuted}>
                    No {tf} candle series available for ${activeRow.ticker}.
                  </Text>
                )}
              </View>

              {/* Setup Watch / Invalidation Box */}
              <View style={styles.invalidationBox}>
                <GradientBackdrop borderRadius={16} diagonal={false} stops={['#3D040F', '#1A0206']} />
                <View style={styles.invalidationTop}>
                  <Text style={styles.invalidationLabel}>THE READ</Text>
                  <Text style={styles.invalidationLevel}>{activeVerdict?.plain ?? '…'}</Text>
                </View>
                <Text style={styles.invalidationBody}>{activeVerdict?.watchNow ?? `Reading the ${tf} tape…`}</Text>
                {activeRow.risk ? <Text style={styles.invalidationRisk}>{activeRow.risk}</Text> : null}
              </View>

              {/* Technical & Onchain Telemetry Grid */}
              <View style={styles.immersiveSection}>
                <View style={styles.telemetryHead}>
                  <Text style={styles.telemetryKicker}>THE NUMBERS</Text>
                  <Text style={styles.telemetryDriver}>{topDriver(activeRow.factors)}</Text>
                </View>

                <View style={styles.telemetryGrid}>
                  <View style={styles.telemetryCell}>
                    <Text style={styles.cellLabel}>CANDLES</Text>
                    <Text style={styles.cellValue}>
                      {activeRow.tapeScore > 0 ? `${activeRow.tapeScore}/100` : EMPTY}
                    </Text>
                  </View>
                  <View style={styles.telemetryCell}>
                    <Text style={styles.cellLabel}>READ</Text>
                    <Text style={styles.cellValue}>{activeVerdict?.plain ?? '…'}</Text>
                  </View>
                  <View style={styles.telemetryCell}>
                    <Text style={styles.cellLabel}>VOLUME</Text>
                    <Text style={styles.cellValue}>{compactUsd(activeRow.volume24h)}</Text>
                  </View>
                  <View style={styles.telemetryCell}>
                    <Text style={styles.cellLabel}>{activeRow.universe === 'rwa' ? 'POOL' : 'SIZE'}</Text>
                    <Text style={styles.cellValue}>
                      {activeRow.universe === 'rwa'
                        ? reserveUsd(activeRow.liquidityUsd)
                        : compactUsd(activeRow.marketCap)}
                    </Text>
                  </View>
                </View>
              </View>

              {/* Evidence Wire */}
              <View style={styles.immersiveSection}>
                <Text style={styles.telemetryKicker}>WHY</Text>
                {(activeVerdict?.supports ?? []).map((line, i) => (
                  <Text key={`sup-${i}`} style={styles.supportLine}>
                    + {line}
                  </Text>
                ))}
                {(activeVerdict?.contradicts ?? []).map((line, i) => (
                  <Text key={`con-${i}`} style={styles.contradictLine}>
                    ! {line}
                  </Text>
                ))}
              </View>

              {/* Catalysts & News Wire */}
              {activeRow.coinId ? (
                <View style={styles.immersiveSection}>
                  <View style={styles.telemetryHead}>
                    <Text style={styles.telemetryKicker}>WIRE</Text>
                    {newsData?.mood && newsData.mood.total > 0 ? (
                      <Text style={styles.telemetryDriver}>{moodLabel(newsData.mood.verdict)}</Text>
                    ) : null}
                  </View>
                  {newsQuery.isPending ? (
                    <Text style={styles.newsMuted}>Loading CoinGecko headlines…</Text>
                  ) : (newsData?.headlines ?? []).length === 0 ? (
                    <Text style={styles.newsMuted}>No recent headlines for ${activeRow.ticker}.</Text>
                  ) : (
                    (newsData?.headlines ?? []).map((item) => (
                      <Pressable
                        accessibilityLabel={`Open wire: ${item.title}`}
                        key={item.url}
                        onPress={() => setStory(item)}
                        style={styles.newsItem}
                      >
                        <Text style={styles.newsMeta}>
                          {item.source}
                          {postedLabel(item.postedAt) ? ` · ${postedLabel(item.postedAt)}` : ''}
                        </Text>
                        <Text style={styles.newsTitle}>{item.title}</Text>
                      </Pressable>
                    ))
                  )}
                </View>
              ) : null}
              <View style={styles.immersiveSection}>
                <Text style={styles.newsMuted}>
                  Data by CoinGecko API · Not financial advice. Market data for informational verification only.
                </Text>
              </View>
            </ScrollView>

            {/* Sticky Bottom Seal CTA */}
            <View style={[styles.immersiveStickyCta, { paddingBottom: Math.max(insets.bottom, 16) }]}>
              <Pressable
                onPress={() => {
                  setImmersiveBrief(false)
                  router.push({ pathname: '/screener/[id]', params: { id: activeRow.id } })
                }}
                style={({ pressed }) => [styles.sealCta, pressed ? styles.pressed : null]}
              >
                <MaterialIcons color="#7D0016" name="verified" size={19} />
                <Text style={styles.sealCtaText}>Seal ${activeRow.ticker}</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </Modal>

      {/* YOUR BRIEF DECK TICKER MANAGER DRAWER */}
      <Modal
        animationType="slide"
        onRequestClose={() => setShowManageDrawer(false)}
        transparent
        visible={showManageDrawer}
      >
        <Pressable onPress={() => setShowManageDrawer(false)} style={styles.drawerBackdrop}>
          <Pressable onPress={() => {}} style={styles.drawerSheet}>
            <View style={styles.drawerHeader}>
              <View>
                <Text style={styles.drawerTitle}>Your Brief Deck</Text>
                <Text style={styles.drawerSub}>Pin Stocks, RWAs, or Solana pools</Text>
              </View>
              <Pressable onPress={() => setShowManageDrawer(false)} style={styles.drawerClose}>
                <MaterialIcons color="#FFFFFF" name="close" size={18} />
              </Pressable>
            </View>

            <View style={styles.drawerTabs}>
              {(
                [
                  { id: 'rwa', label: 'Stocks & RWA' },
                  { id: 'all', label: 'All Assets' },
                ] as const
              ).map((tab) => {
                const active = pickerFilter === tab.id
                return (
                  <Pressable
                    key={tab.id}
                    onPress={() => setPickerFilter(tab.id)}
                    style={[styles.drawerTab, { borderBottomColor: active ? brand.briefAccent : 'transparent' }]}
                  >
                    <Text style={[styles.drawerTabText, { color: active ? '#FFFFFF' : 'rgba(255,255,255,0.45)' }]}>
                      {tab.label}
                    </Text>
                  </Pressable>
                )
              })}
            </View>

            <ScrollView style={styles.drawerList}>
              {pickerRows.map((row) => {
                const isPinned = followedIds.includes(row.id)
                return (
                  <Pressable
                    key={row.id}
                    onPress={() => {
                      void toggleFollow(row.id, !isPinned, { registerPush: false })
                    }}
                    style={styles.drawerRow}
                  >
                    <View style={styles.drawerRowLeft}>
                      <View style={styles.drawerTickerLine}>
                        <Text style={styles.drawerTicker}>${row.ticker}</Text>
                        <Text style={styles.drawerCat}>{row.assetType}</Text>
                      </View>
                      <Text numberOfLines={1} style={styles.drawerName}>
                        {row.name}
                      </Text>
                    </View>
                    <View style={styles.drawerRowRight}>
                      <Text style={styles.drawerPrice}>{priceText(row)}</Text>
                      <MaterialIcons
                        color={isPinned ? brand.briefAccent : 'rgba(255,255,255,0.3)'}
                        name={isPinned ? 'star' : 'star-border'}
                        size={22}
                      />
                    </View>
                  </Pressable>
                )
              })}
              <View style={styles.immersiveSection}>
                <Text style={styles.newsMuted}>
                  Data by CoinGecko API · Not financial advice. Market data for informational verification only.
                </Text>
              </View>
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>

      <NewsPreview
        author={story?.author}
        image={story?.image}
        mood={newsData?.mood ? moodLabel(newsData.mood.verdict) : undefined}
        onClose={() => setStory(null)}
        postedAt={story?.postedAt}
        source={story?.source ?? ''}
        ticker={activeRow?.ticker}
        title={story?.title ?? ''}
        url={story?.url ?? ''}
        visible={story != null}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  assetName: { color: 'rgba(255, 213, 223, 0.78)', flex: 1, fontFamily: fonts.body, fontSize: 13 },
  briefWord: { color: '#FFFFFF', fontFamily: fonts.display, fontSize: 15, letterSpacing: 2.5 },
  cardCornerGlow: { position: 'absolute', right: -45, top: -55 },
  cardDisclaimer: { color: 'rgba(255,213,223,0.72)', fontFamily: fonts.mono, fontSize: 9.5, textAlign: 'center' },
  cellLabel: { color: 'rgba(255,255,255,0.5)', fontFamily: fonts.mono, fontSize: 9.5, letterSpacing: 1 },
  cellValue: {
    color: '#FFFFFF',
    fontFamily: fonts.monoBold,
    fontSize: 14,
    fontVariant: ['tabular-nums'],
    marginTop: 4,
  },
  centerGlow: {
    left: '50%',
    position: 'absolute',
    top: '42%',
    transform: [{ translateX: -230 }, { translateY: -230 }],
  },
  contradictLine: { color: brand.amberWarn, fontFamily: fonts.body, fontSize: 13, lineHeight: 19 },
  counterText: {
    color: 'rgba(255, 179, 193, 0.7)',
    fontFamily: fonts.mono,
    fontSize: 11,
    fontVariant: ['tabular-nums'],
    letterSpacing: 1.4,
  },
  deckStage: { alignItems: 'center', flex: 1, justifyContent: 'center', paddingHorizontal: 16 },
  depthCard: {
    backgroundColor: 'rgba(110, 0, 22, 0.55)',
    borderColor: 'rgba(255, 153, 173, 0.16)',
    borderCurve: 'continuous',
    borderRadius: 30,
    borderWidth: 1,
    height: 360,
    maxWidth: 340,
    position: 'absolute',
    transform: [{ translateY: 12 }, { scale: 0.93 }],
    width: '86%',
  },
  drawerBackdrop: {
    backgroundColor: 'rgba(0,0,0,0.75)',
    flex: 1,
    justifyContent: 'flex-end',
    padding: 12,
  },
  drawerCat: { color: '#FF7A94', fontFamily: fonts.mono, fontSize: 10, letterSpacing: 1, textTransform: 'uppercase' },
  drawerClose: {
    alignItems: 'center',
    backgroundColor: 'rgba(255,255,255,0.1)',
    borderRadius: 999,
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  drawerHeader: {
    alignItems: 'center',
    borderBottomColor: 'rgba(255,255,255,0.1)',
    borderBottomWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 16,
  },
  drawerList: { paddingHorizontal: 20 },
  drawerName: { color: 'rgba(255,255,255,0.55)', fontFamily: fonts.body, fontSize: 12, marginTop: 2 },
  drawerPrice: {
    color: 'rgba(255,255,255,0.9)',
    fontFamily: fonts.monoBold,
    fontSize: 12.5,
    fontVariant: ['tabular-nums'],
  },
  drawerRow: {
    alignItems: 'center',
    borderBottomColor: 'rgba(255,255,255,0.08)',
    borderBottomWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 14,
  },
  drawerRowLeft: { flex: 1 },
  drawerRowRight: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  drawerSheet: {
    backgroundColor: brand.obsidianBriefSheet,
    borderColor: 'rgba(255, 153, 173, 0.22)',
    borderCurve: 'continuous',
    borderRadius: 28,
    borderWidth: 1,
    maxHeight: '78%',
    overflow: 'hidden',
  },
  drawerSub: { color: 'rgba(255,255,255,0.6)', fontFamily: fonts.mono, fontSize: 10.5, marginTop: 2 },
  drawerTab: { borderBottomWidth: 2, paddingBottom: 8 },
  drawerTabText: { fontFamily: fonts.monoBold, fontSize: 11, letterSpacing: 1.2, textTransform: 'uppercase' },
  drawerTabs: {
    borderBottomColor: 'rgba(255,255,255,0.1)',
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: 20,
    paddingHorizontal: 20,
    paddingTop: 12,
  },
  drawerTicker: { color: '#FFFFFF', fontFamily: fonts.display, fontSize: 16 },
  drawerTickerLine: { alignItems: 'baseline', flexDirection: 'row', gap: 8 },
  drawerTitle: { color: '#FFFFFF', fontFamily: fonts.display, fontSize: 19 },
  emptySub: { color: brand.briefRoseMuted, fontFamily: fonts.body, fontSize: 13, textAlign: 'center' },
  emptyTitle: { color: '#FFFFFF', fontFamily: fonts.display, fontSize: 20 },
  emptyWrap: { alignItems: 'center', gap: 8, paddingHorizontal: 24 },
  handleBar: {
    alignSelf: 'center',
    backgroundColor: 'rgba(255,255,255,0.32)',
    borderRadius: 999,
    height: 4,
    width: 44,
  },
  heroBlock: { gap: 6 },
  heroMove: { fontFamily: fonts.monoBold, fontSize: 12, fontVariant: ['tabular-nums'] },
  heroPrice: {
    color: '#FFFFFF',
    fontFamily: fonts.monoBold,
    fontSize: 22,
    fontVariant: ['tabular-nums'],
    lineHeight: 24,
  },
  heroRow: { alignItems: 'flex-end', flexDirection: 'row', justifyContent: 'space-between' },
  heroTicker: { color: '#FFFFFF', fontFamily: fonts.display, fontSize: 42, letterSpacing: -1.6, lineHeight: 44 },
  immersiveCat: {
    color: brand.briefRoseMuted,
    fontFamily: fonts.mono,
    fontSize: 10,
    letterSpacing: 1.6,
    textTransform: 'uppercase',
  },
  immersiveCloseBtn: {
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 999,
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  immersiveGlow: { left: '50%', position: 'absolute', top: -80, transform: [{ translateX: -210 }] },
  immersiveHeader: {
    backgroundColor: 'rgba(13, 1, 4, 0.9)',
    borderBottomColor: 'rgba(255,255,255,0.1)',
    borderBottomWidth: 1,
    gap: 10,
    paddingBottom: 12,
    paddingHorizontal: 18,
  },
  immersiveHeaderRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  immersiveIconBtn: {
    alignItems: 'center',
    backgroundColor: 'rgba(255,255,255,0.1)',
    borderRadius: 999,
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  immersiveKicker: {
    color: 'rgba(255, 184, 198, 0.75)',
    flexShrink: 1,
    fontFamily: fonts.mono,
    fontSize: 10.5,
    letterSpacing: 1,
  },
  immersiveMove: { fontFamily: fonts.monoBold, fontSize: 14, fontVariant: ['tabular-nums'] },
  immersiveNav: { alignItems: 'center', flexDirection: 'row', gap: 6 },
  immersivePrice: {
    color: '#FFFFFF',
    fontFamily: fonts.monoBold,
    fontSize: 38,
    fontVariant: ['tabular-nums'],
    letterSpacing: -1.2,
    lineHeight: 42,
  },
  immersivePriceRow: { alignItems: 'baseline', flexDirection: 'row', gap: 10, marginTop: 4 },
  immersiveRoot: { backgroundColor: brand.briefStage, flex: 1 },
  immersiveScroll: { gap: 22, paddingHorizontal: 18, paddingTop: 18 },
  immersiveSection: { gap: 10 },
  immersiveStickyCta: {
    backgroundColor: 'rgba(9, 1, 3, 0.95)',
    borderTopColor: 'rgba(255,255,255,0.1)',
    borderTopWidth: 1,
    bottom: 0,
    left: 0,
    paddingHorizontal: 18,
    paddingTop: 12,
    position: 'absolute',
    right: 0,
  },
  immersiveTicker: { color: '#FFFFFF', fontFamily: fonts.display, fontSize: 20 },
  immersiveTitleRow: { alignItems: 'baseline', flex: 1, flexDirection: 'row', gap: 10 },
  invalidationBody: { color: 'rgba(255,255,255,0.88)', fontFamily: fonts.body, fontSize: 13.5, lineHeight: 19 },
  invalidationBox: {
    borderColor: 'rgba(255, 184, 77, 0.45)',
    borderRadius: radii.md,
    borderWidth: 1,
    gap: 6,
    overflow: 'hidden',
    padding: 16,
  },
  invalidationLabel: { color: brand.amberWarn, fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 1.5 },
  invalidationLevel: { color: '#FFFFFF', fontFamily: fonts.monoBold, fontSize: 13 },
  invalidationRisk: { color: brand.roseNeg, fontFamily: fonts.mono, fontSize: 11, marginTop: 2 },
  invalidationTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  kickerLeft: { color: 'rgba(255, 213, 223, 0.8)', flex: 1, fontFamily: fonts.mono, fontSize: 10, letterSpacing: 1.4 },
  kickerRight: { color: 'rgba(255,255,255,0.9)', fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 1 },
  kickerRow: { flexDirection: 'row', gap: 8, justifyContent: 'space-between' },
  metricCell: { flex: 1, gap: 4, paddingHorizontal: 6 },
  metricDivider: { borderLeftColor: 'rgba(255,255,255,0.12)', borderLeftWidth: 1 },
  metricLabel: { fontFamily: fonts.monoBold, fontSize: 9.5, letterSpacing: 1.2 },
  metricValue: { color: '#FFFFFF', fontFamily: fonts.monoBold, fontSize: 13.5, fontVariant: ['tabular-nums'] },
  metricsStrip: {
    borderTopColor: 'rgba(255,255,255,0.14)',
    borderTopWidth: 1,
    flexDirection: 'row',
    paddingTop: 12,
  },
  monolithCard: {
    borderColor: 'rgba(255, 184, 198, 0.28)',
    borderCurve: 'continuous',
    borderRadius: 30,
    borderWidth: 1,
    boxShadow: '0 30px 80px rgba(215, 12, 52, 0.42)',
    gap: 14,
    overflow: 'hidden',
    padding: 22,
    position: 'relative',
  },
  monolithWrap: { maxWidth: 376, width: '100%' },
  newsItem: {
    borderBottomColor: 'rgba(255,255,255,0.1)',
    borderBottomWidth: 1,
    gap: 4,
    paddingVertical: 12,
  },
  newsMeta: { color: 'rgba(255,255,255,0.55)', fontFamily: fonts.mono, fontSize: 10, textTransform: 'uppercase' },
  newsMuted: { color: 'rgba(255,255,255,0.6)', fontFamily: fonts.body, fontSize: 13 },
  newsTitle: { color: '#FFFFFF', fontFamily: fonts.displaySemi, fontSize: 15, lineHeight: 20 },
  pressed: { opacity: 0.9, transform: [{ scale: 0.97 }] },
  pricePair: { alignItems: 'baseline', flexDirection: 'row', gap: 8 },
  priceRow: { alignItems: 'baseline', flexDirection: 'row', gap: 10, justifyContent: 'space-between' },
  rimGlow: { position: 'absolute', right: -90, top: -90 },
  sealCta: {
    alignItems: 'center',
    backgroundColor: brand.briefText,
    borderRadius: radii.md,
    boxShadow: '0 14px 34px rgba(0,0,0,0.4)',
    flexDirection: 'row',
    gap: 8,
    height: 48,
    justifyContent: 'center',
  },
  sealCtaText: { color: '#7D0016', fontFamily: fonts.display, fontSize: 14.5 },
  specularTop: {
    backgroundColor: 'rgba(255,255,255,0.55)',
    height: 1,
    left: 28,
    position: 'absolute',
    right: 28,
    top: 0,
  },
  stageRoot: { backgroundColor: brand.briefStage, flex: 1, overflow: 'hidden' },
  stanceTag: { fontFamily: fonts.monoBold, fontSize: 12.5, letterSpacing: 1.2 },
  supportLine: { color: brand.mintGlow, fontFamily: fonts.body, fontSize: 13, lineHeight: 19 },
  swipeUpBtn: { alignItems: 'center', gap: 2, marginTop: 10 },
  swipeUpText: { color: 'rgba(255,255,255,0.85)', fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 2 },
  telemetryCell: {
    borderColor: 'rgba(255,255,255,0.12)',
    borderWidth: 0.5,
    padding: 12,
    width: '50%',
  },
  telemetryDriver: { color: brand.mintGlow, fontFamily: fonts.monoBold, fontSize: 10, textTransform: 'uppercase' },
  telemetryGrid: {
    borderColor: 'rgba(255,255,255,0.12)',
    borderWidth: 0.5,
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  telemetryHead: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between' },
  telemetryKicker: { color: brand.roseNeg, fontFamily: fonts.monoBold, fontSize: 11, letterSpacing: 1.8 },
  tfChip: {
    alignItems: 'center',
    borderRadius: radii.full,
    borderWidth: 1,
    flex: 1,
    paddingVertical: 6,
  },
  tfChipOff: { backgroundColor: 'rgba(255,255,255,0.08)', borderColor: 'rgba(255,255,255,0.16)' },
  tfChipOn: { backgroundColor: '#FFFFFF', borderColor: '#FFFFFF' },
  tfRow: { flexDirection: 'row', gap: 6, marginTop: 4 },
  tfText: { fontFamily: fonts.monoBold, fontSize: 11.5 },
  tfTextOff: { color: 'rgba(255,255,255,0.8)' },
  tfTextOn: { color: '#7A0016' },
  tickBar: { borderRadius: 999, height: 3 },
  tickBarOff: { backgroundColor: 'rgba(255,255,255,0.28)', width: 12 },
  tickBarOn: { backgroundColor: '#FFFFFF', width: 34 },
  tickBtn: { paddingHorizontal: 2, paddingVertical: 8 },
  ticksRow: { flexDirection: 'row', gap: 4, marginTop: 14 },
  tickersBtn: {
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: radii.full,
    boxShadow: '0 10px 28px rgba(220, 20, 60, 0.42)',
    flexDirection: 'row',
    gap: 4,
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
  tickersBtnText: { color: '#7A0016', fontFamily: fonts.display, fontSize: 12 },
  topBar: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 8,
    zIndex: 10,
  },
  tfBar: { paddingHorizontal: 18, paddingTop: 4 },
  topBarLeft: { alignItems: 'baseline', flexDirection: 'row', gap: 10 },
  topBarRight: { alignItems: 'center', flexDirection: 'row', gap: 8 },
  verdictProse: { color: 'rgba(255,255,255,0.95)', fontFamily: fonts.displaySemi, fontSize: 15.5, lineHeight: 21 },
  waveBleed: { height: 78, marginHorizontal: -22 },
})
