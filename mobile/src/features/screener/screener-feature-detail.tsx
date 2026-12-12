import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useRouter } from 'expo-router'
import { useMemo, useState, type ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Animated, { FadeIn, FadeInDown, useReducedMotion } from 'react-native-reanimated'

import { CallFeatureTake } from '@/features/call/call-feature-take'
import { CyberDotsBackdrop, DaylightCard } from '@/features/design/ui/macro-brand-lockup'
import { SmcChartSvg } from '@/features/design/ui/sparkline-svg'
import { FollowFeature } from '@/features/follow/follow-feature'
import type { CatalogSearchCoin, ScreenerRow, SessionAsset, TapeTimeframe } from '@/lib/api-types'
import { EMPTY, compactUsd, plain, reserveUsd, shortAddress, signed, usd } from '@/lib/format'
import {
  convictionText,
  factorLines,
  hasReading,
  liquidityChangeText,
  liquidityText,
  moveOf,
  priceLabel,
  sourceLabel,
  tapePath,
  topDriver,
  tradesText,
} from '@/lib/screener'
import { HIGH_RISK_WARNING, isSolanaAddress, tokenCheckToScreenerRow } from '@/lib/token-check'
import { buildVerdict } from '@/lib/verdict'
import { colors, fonts, radii } from '@/theme/theme'
import {
  errorText,
  readCheckedToken,
  readSearchCoin,
  useScreener,
  useSessionAsset,
  useTape,
  useTokenCheck,
} from './data-access/api-client'
import { ScreenerUiAttribution } from './ui/screener-ui-attribution'
import { ScreenerUiBadge, ScreenerUiContext } from './ui/screener-ui-badge'
import { ScreenerUiModeSwitch } from './ui/screener-ui-mode-switch'
import { ScreenerUiModelModal } from './ui/screener-ui-model-modal'
import { ScreenerUiError, ScreenerUiLoading } from './ui/screener-ui-state'

const DETAIL_TFS: TapeTimeframe[] = ['15m', '1h', '4h', '1d']

function scoreText(score: number | null | undefined, available: boolean): string {
  if (!available || score == null || !Number.isFinite(score) || score <= 0) return EMPTY
  return `${score}/100`
}

function searchCoinToRow(coin: CatalogSearchCoin): ScreenerRow {
  return {
    id: coin.id,
    ticker: coin.ticker.toUpperCase(),
    name: coin.name,
    assetType: 'Solana',
    universe: 'solana',
    kind: 'Crypto',
    image: coin.image,
    coinId: coin.id,
    poolAddress: null,
    source: 'coingecko-spot',
    price: coin.price,
    gapOrChangePct: coin.change24h ?? coin.change,
    gapPct: null,
    change24h: coin.change24h ?? coin.change,
    side: null,
    lean: 'neutral',
    verdict: 'Wait',
    convictionLabel: 'Catalog',
    tapeScore: 0,
    convictionScore: 0,
    conviction: {
      score: 0,
      side: null,
      label: 'Catalog',
      tapeComponent: 0,
      contextComponent: 0,
      sentimentComponent: 0,
    },
    factors: { manipulation: 0, structure: 0, zone: 0, poi: 0, volume: 0 },
    entry: null,
    level: null,
    atr: null,
    liquidityUsd: null,
    volume24h: coin.volume24h,
    marketCap: coin.marketCap,
    risk: '',
  }
}

export function ScreenerFeatureDetail({ id }: { id: string }) {
  const screener = useScreener('all')
  const screenerRow = screener.data?.rows.find((item) => item.id === id) ?? null
  const savedCheck = useMemo(() => (screenerRow ? null : readCheckedToken(id)), [id, screenerRow])
  const savedSearch = useMemo(
    () => (screenerRow || savedCheck ? null : readSearchCoin(id)),
    [id, savedCheck, screenerRow],
  )
  const needsMintLookup = !screenerRow && !savedCheck && isSolanaAddress(id)
  const liveTokenCheck = useTokenCheck(needsMintLookup ? id : null)

  const checkData = savedCheck ?? liveTokenCheck.data ?? null

  if (screener.isPending && !checkData && !savedSearch) {
    return <ScreenerUiLoading label="Loading the screener…" />
  }
  if (needsMintLookup && liveTokenCheck.isPending && !checkData) {
    return <ScreenerUiLoading label="Auditing Solana SPL token…" />
  }

  const resolvedRow: ScreenerRow | null =
    screenerRow ?? (checkData ? tokenCheckToScreenerRow(checkData) : savedSearch ? searchCoinToRow(savedSearch) : null)

  if (!resolvedRow) {
    if (!screener.data && screener.isError) {
      return <ScreenerUiError message={errorText(screener.error)} onRetry={() => void screener.refetch()} />
    }
    return <ScreenerUiError message="This asset is not in the screener right now." />
  }

  const highRiskWarning = checkData?.highRisk ? HIGH_RISK_WARNING : null
  const fetchedAt = checkData?.fetchedAt ?? screener.data?.fetchedAt ?? ''
  const updatedAt = screener.dataUpdatedAt || liveTokenCheck.dataUpdatedAt || 0

  return <Detail fetchedAt={fetchedAt} highRiskWarning={highRiskWarning} row={resolvedRow} updatedAt={updatedAt} />
}

function Detail({
  row,
  fetchedAt,
  updatedAt,
  highRiskWarning,
}: {
  row: ScreenerRow
  fetchedAt: string
  updatedAt: number
  highRiskWarning: string | null
}) {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const reduced = useReducedMotion()
  const [pro, setPro] = useState(false)
  const [tf, setTf] = useState<TapeTimeframe>('1d')
  const [showDetailTiles, setShowDetailTiles] = useState(false)
  const [showModelModal, setShowModelModal] = useState(false)

  const tape = useTape(tapePath(row, tf))
  const isRwa = row.universe === 'rwa'
  const desk = useSessionAsset(isRwa ? row.id : null)
  const asset: SessionAsset | null = isRwa ? desk.asset : null
  const verdict = buildVerdict(row)
  const move = moveOf(row)
  const reading = tape.data?.reading

  const validCandles = useMemo(
    () => (tape.data?.candles ?? []).filter((c) => Number.isFinite(c.c) && c.c > 0),
    [tape.data?.candles],
  )
  const candleCloses = useMemo(() => validCandles.map((c) => c.c), [validCandles])
  const candleTimes = useMemo(() => validCandles.map((c) => c.t), [validCandles])
  const livePrice = row.price ?? (candleCloses.length > 0 ? candleCloses[candleCloses.length - 1] : null)
  const effectiveAtr = reading?.atr ?? row.atr ?? null
  const tapeSource = tape.data?.source ?? row.source
  const readingAvailable = hasReading(row) || Boolean(tape.data && (reading?.score ?? 0) > 0)

  return (
    <View style={styles.screen}>
      <CyberDotsBackdrop />

      {/* Contextual Sticky Header */}
      <View style={[styles.stickyHeader, { paddingTop: insets.top + 8 }]}>
        <View style={styles.headerLeft}>
          <Pressable accessibilityLabel="Back to Tape" onPress={() => router.back()} style={styles.backBtn}>
            <MaterialIcons color={colors.onSurface} name="arrow-back" size={18} />
          </Pressable>
          <View style={styles.headerMeta}>
            <View style={styles.tickerLine}>
              <Text style={styles.ticker}>${row.ticker}</Text>
              <ScreenerUiBadge stance={verdict.stance} />
            </View>
            <Text style={styles.priceSub}>
              {usd(livePrice)} ·{' '}
              <Text
                style={{
                  color:
                    move.direction === 'up'
                      ? colors.success
                      : move.direction === 'down'
                        ? colors.primary
                        : colors.onSurfaceVariant,
                }}
              >
                {move.value}
              </Text>{' '}
              · {priceLabel(row)}
            </Text>
          </View>
        </View>

        <View style={styles.universePill}>
          <Text style={styles.universeText}>{row.assetType}</Text>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={[styles.scrollBody, { paddingBottom: insets.bottom + 36 }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Layer 1: 4-Tile Visual Safety & Telemetry Check */}
        <View style={styles.tileGrid}>
          <Pressable onPress={() => setShowDetailTiles((v) => !v)} style={styles.tile}>
            <MaterialIcons
              color={readingAvailable ? colors.success : colors.warning}
              name={readingAvailable ? 'verified-user' : 'warning'}
              size={18}
            />
            <Text style={styles.tileVal}>
              {tapeSource === 'coingecko-onchain'
                ? 'Pool ✓'
                : tapeSource === 'coingecko-rwa-proxy'
                  ? 'RWA Proxy'
                  : tapeSource === 'coingecko-spot'
                    ? 'Spot'
                    : 'No Tape'}
            </Text>
          </Pressable>

          <Pressable onPress={() => setShowDetailTiles((v) => !v)} style={styles.tile}>
            <MaterialIcons color={colors.tertiary} name="water-drop" size={18} />
            <Text numberOfLines={1} style={styles.tileVal}>
              {isRwa ? liquidityText(row) : row.liquidityUsd ? liquidityText(row) : compactUsd(row.volume24h)}
            </Text>
          </Pressable>

          <Pressable onPress={() => setShowDetailTiles((v) => !v)} style={styles.tile}>
            <MaterialIcons color={colors.primary} name="pie-chart" size={18} />
            <Text style={styles.tileVal}>{scoreText(reading?.score ?? row.tapeScore, readingAvailable)}</Text>
          </Pressable>

          <Pressable onPress={() => setShowDetailTiles((v) => !v)} style={styles.tile}>
            <MaterialIcons color={colors.onSurface} name="trending-up" size={18} />
            <Text numberOfLines={1} style={styles.tileVal}>
              {row.convictionLabel || row.verdict}
            </Text>
          </Pressable>
        </View>

        {showDetailTiles ? (
          <DaylightCard style={styles.detailDrawer}>
            <View style={styles.drawerRow}>
              <Text style={styles.drawerText}>Source: {sourceLabel(tapeSource)}</Text>
              <Text style={styles.drawerText}>Pool: {shortAddress(row.poolAddress ?? asset?.pool?.address)}</Text>
            </View>
            {isRwa && asset ? (
              <View style={styles.drawerRow}>
                <Text style={styles.drawerText}>NYSE Close: {usd(asset.sessionClose)}</Text>
                <Text style={styles.drawerText}>Trades: {tradesText(asset.trades)}</Text>
              </View>
            ) : null}
          </DaylightCard>
        ) : null}

        {row.risk ? (
          <View style={styles.riskBanner}>
            <MaterialIcons color={colors.onErrorContainer} name="report" size={18} />
            <Text style={styles.riskText}>{row.risk}</Text>
          </View>
        ) : null}

        {/* Layer 2: Engine Verdict + Multi-Timeframe SMC Chart */}
        <DaylightCard style={styles.engineCard}>
          <View style={styles.engineHeader}>
            <View style={styles.engineTitleCol}>
              <View style={styles.engineTitleRow}>
                <Text style={styles.engineTitle}>Engine · {tape.data?.tf ?? tf}</Text>
                <ScreenerUiContext label={verdict.context} />
                <Pressable
                  accessibilityLabel="Read more about the SMC and Wyckoff accuracy model"
                  onPress={() => setShowModelModal(true)}
                  style={styles.readMorePill}
                >
                  <MaterialIcons color={colors.primary} name="info-outline" size={13} />
                  <Text style={styles.readMoreText}>Read more</Text>
                </Pressable>
              </View>
              <Text style={styles.engineSummary}>{reading?.line || verdict.headline}</Text>
            </View>
          </View>

          {/* Timeframe Chips: 15m | 1h | 4h | 1d */}
          <View style={styles.tfRow}>
            {DETAIL_TFS.map((item) => {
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

          <ScreenerUiModeSwitch onChange={setPro} pro={pro} />

          {/* SMC Chart from real closed candles + real paint.boxes / paint.band */}
          <View style={styles.chartBox}>
            {candleCloses.length >= 2 ? (
              <SmcChartSvg
                candleTimes={candleTimes}
                entry={reading?.entry ?? row.entry}
                height={146}
                level={reading?.level ?? row.level}
                paint={tape.data?.paint ?? reading?.paint}
                points={candleCloses}
              />
            ) : tape.isPending ? (
              <ScreenerUiLoading label={`Reading ${tf} closed-candle tape…`} />
            ) : tape.isError ? (
              <Text style={styles.noChartText}>
                Could not load {tf} chart ({errorText(tape.error)}).
              </Text>
            ) : (
              <Text style={styles.noChartText}>No {tf} candle series available for this asset.</Text>
            )}

            <View style={styles.chartFooter}>
              <Text style={styles.chartMeta}>Tape {scoreText(reading?.score ?? row.tapeScore, readingAvailable)}</Text>
              <Text style={styles.chartDriver}>
                {readingAvailable ? topDriver(reading?.factors ?? row.factors) : EMPTY}
              </Text>
            </View>
          </View>

          {/* Supports / Contradicts */}
          <View style={styles.evidenceSplit}>
            <Evidence lines={verdict.supports} title="Supports" tone="emerald" />
            <Evidence lines={verdict.contradicts} title="Contradicts" tone="amber" />
          </View>

          <View style={styles.watchBox}>
            <Text style={styles.watchLabel}>WHAT TO WATCH NOW</Text>
            <Text style={styles.watchBody}>{verdict.watchNow}</Text>
          </View>

          {/* Pro Mode Technical Breakdown */}
          {pro ? (
            <Animated.View entering={reduced ? FadeIn.duration(150) : FadeInDown.duration(200)} style={styles.proStack}>
              <Section
                action={
                  <Pressable onPress={() => setShowModelModal(true)} style={styles.sectionLink}>
                    <Text style={styles.sectionLinkText}>How it works</Text>
                  </Pressable>
                }
                note={
                  tape.data?.volumeQuality === 'unavailable'
                    ? 'Closed-candle tape. Spot intraday has no per-bar volume; remaining factors are rescaled to 100.'
                    : 'Factors from the closed-candle tape. Shown only when a tape exists.'
                }
                title="Structure (SMC + Wyckoff)"
              >
                {readingAvailable ? (
                  factorLines(reading?.factors ?? row.factors).map((factor) => (
                    <Line
                      key={factor.key}
                      label={factor.label}
                      value={
                        factor.key === 'volume' && tape.data?.volumeQuality === 'unavailable'
                          ? `${EMPTY} (rescaled)`
                          : `${factor.value}/${factor.max}`
                      }
                    />
                  ))
                ) : (
                  <Text style={styles.figure}>{EMPTY}</Text>
                )}
              </Section>

              <Section note="Reference prices from the last closed candle. Not orders." title="Levels & Conviction">
                <Line label="Entry" value={usd(reading ? reading.entry : row.entry)} />
                <Line label="Invalidation" value={usd(reading ? reading.level : row.level)} />
                {reading?.target != null ? <Line label="Target (TP1)" value={usd(reading.target)} /> : null}
                {reading?.rr != null ? <Line label="Reward / Risk" value={`${reading.rr.toFixed(2)}R`} /> : null}
                <Line label="ATR (14)" value={usd(effectiveAtr)} />
                <Line
                  label="Conviction"
                  value={readingAvailable && row.convictionScore > 0 ? convictionText(row) : EMPTY}
                />
              </Section>

              {isRwa ? (
                <Section
                  note="The Solana price is the tokenized print, a proxy for the stock, not the official quote."
                  title="NYSE Close & Pools"
                >
                  <Line label="NYSE close" value={usd(asset?.sessionClose)} />
                  <Line label="Tokenized price on Solana (proxy)" value={usd(asset?.priceNow)} />
                  <Line label="Gap vs NYSE close" value={signed(asset?.gap)} />
                  <Line label="Reserve at NYSE close" value={reserveUsd(asset?.pool?.reserveAtClose)} />
                  <Line label="Reserve change since close" value={liquidityChangeText(asset?.pool?.liquidityRatio)} />
                  <Line label="Issuer spread" value={signed(asset?.paritySpan)} />
                  <Line label="Trades" value={tradesText(asset?.trades)} />
                  {asset?.issuers?.map((issuer) => (
                    <Line
                      key={issuer.name}
                      label={issuer.name}
                      value={`${usd(issuer.price)} · parity ${plain(issuer.parity, 3)}`}
                    />
                  ))}
                </Section>
              ) : null}
            </Animated.View>
          ) : null}
        </DaylightCard>

        <FollowFeature assetId={row.id} />

        {/* Layer 3: Seal Call (1-sig MWA Memo v2 + 15m/1h/4h/24h + Range) */}
        <CallFeatureTake
          assetId={row.id}
          atr={effectiveAtr}
          engine={row.side === 'long' || row.side === 'short' ? row.side : 'wait'}
          highRiskWarning={highRiskWarning}
          note={
            row.universe === 'rwa'
              ? 'Paper thesis on devnet. The sealed price is the tokenized CoinGecko print, a proxy for the stock, not the official quote. No funds move.'
              : tapeSource === 'coingecko-spot'
                ? 'Paper thesis on devnet. The sealed price is the CoinGecko spot print, a proxy. No funds move.'
                : 'Paper thesis on devnet. The sealed price is the live CoinGecko price on this screen. No funds move.'
          }
          price={livePrice}
          rwa={row.universe === 'rwa'}
          ticker={row.ticker}
        />

        <ScreenerUiAttribution fetchedAt={fetchedAt} updatedAt={updatedAt} />
      </ScrollView>

      <ScreenerUiModelModal onClose={() => setShowModelModal(false)} tape={tape.data} visible={showModelModal} />
    </View>
  )
}

function Evidence({ title, lines, tone }: { title: string; lines: string[]; tone: 'emerald' | 'amber' }) {
  const accent = tone === 'emerald' ? colors.success : colors.warning
  const shown = lines.length > 0 ? lines : [EMPTY]
  return (
    <View style={[styles.evidenceCard, { borderLeftColor: accent }]}>
      <Text style={[styles.evidenceTitle, { color: accent }]}>{title}</Text>
      {shown.map((line, idx) => (
        <Text key={`${title}-${idx}`} style={styles.evidenceLine}>
          {line}
        </Text>
      ))}
    </View>
  )
}

function Section({
  title,
  note,
  action,
  children,
}: {
  title: string
  note?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <View style={styles.proSection}>
      <View style={styles.proHeaderRow}>
        <Text style={styles.proTitle}>{title}</Text>
        {action}
      </View>
      {children}
      {note ? <Text style={styles.proNote}>{note}</Text> : null}
    </View>
  )
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.lineRow}>
      <Text style={styles.lineLabel}>{label}</Text>
      <Text selectable style={styles.figure}>
        {value}
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  backBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: 999,
    borderWidth: 1,
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  chartBox: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: 8,
    padding: 12,
  },
  chartDriver: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 11 },
  chartFooter: {
    borderTopColor: colors.hairline,
    borderTopWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingTop: 8,
  },
  chartMeta: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  detailDrawer: { gap: 4, padding: 12 },
  drawerRow: { flexDirection: 'row', justifyContent: 'space-between' },
  drawerText: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  engineCard: { gap: 12 },
  engineHeader: { flexDirection: 'row', justifyContent: 'space-between' },
  engineSummary: { color: colors.primary, fontFamily: fonts.body, fontSize: 12.5, marginTop: 4 },
  engineTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 16 },
  engineTitleCol: { flex: 1, gap: 4 },
  engineTitleRow: { alignItems: 'center', flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  evidenceCard: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderLeftWidth: 3,
    borderRadius: radii.base,
    borderWidth: 1,
    gap: 4,
    padding: 12,
  },
  evidenceLine: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 13, lineHeight: 18 },
  evidenceSplit: { gap: 8 },
  evidenceTitle: { fontFamily: fonts.monoBold, fontSize: 10.5, letterSpacing: 0.6, textTransform: 'uppercase' },
  figure: {
    color: colors.onSurface,
    fontFamily: fonts.monoBold,
    fontSize: 12.5,
    fontVariant: ['tabular-nums'],
    textAlign: 'right',
  },
  headerLeft: { alignItems: 'center', flex: 1, flexDirection: 'row', gap: 10 },
  headerMeta: { flex: 1 },
  lineLabel: { color: colors.onSurfaceVariant, flex: 1, fontFamily: fonts.body, fontSize: 13 },
  lineRow: { flexDirection: 'row', gap: 12, justifyContent: 'space-between' },
  noChartText: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.body,
    fontSize: 12.5,
    paddingVertical: 16,
    textAlign: 'center',
  },
  priceSub: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.mono,
    fontSize: 11,
    fontVariant: ['tabular-nums'],
    marginTop: 2,
  },
  proHeaderRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  proNote: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 11.5, marginTop: 2 },
  proSection: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.base,
    borderWidth: 1,
    gap: 6,
    padding: 12,
  },
  proStack: { gap: 10 },
  proTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 14 },
  readMorePill: {
    alignItems: 'center',
    backgroundColor: colors.crimsonSoft,
    borderColor: colors.crimsonLine,
    borderRadius: radii.full,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  readMoreText: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 10.5 },
  sectionLink: { paddingHorizontal: 4, paddingVertical: 2 },
  sectionLinkText: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 11 },
  riskBanner: {
    alignItems: 'center',
    backgroundColor: colors.errorContainer,
    borderColor: 'rgba(186, 26, 26, 0.3)',
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  riskText: { color: colors.onErrorContainer, flex: 1, fontFamily: fonts.label, fontSize: 12 },
  screen: { backgroundColor: colors.background, flex: 1 },
  scrollBody: { gap: 14, paddingHorizontal: 16, paddingTop: 14 },
  stickyHeader: {
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
    borderBottomColor: colors.hairline,
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: 10,
    justifyContent: 'space-between',
    paddingBottom: 10,
    paddingHorizontal: 16,
  },
  tfChip: {
    borderRadius: radii.full,
    borderWidth: 1,
    flex: 1,
    alignItems: 'center',
    paddingVertical: 6,
  },
  tfChipOff: { backgroundColor: colors.surfaceContainerLow, borderColor: colors.hairline },
  tfChipOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  tfRow: { flexDirection: 'row', gap: 6 },
  tfText: { fontFamily: fonts.monoBold, fontSize: 11.5 },
  tfTextOff: { color: colors.onSurface },
  tfTextOn: { color: '#FFFFFF' },
  ticker: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 19 },
  tickerLine: { alignItems: 'center', flexDirection: 'row', gap: 8 },
  tile: {
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.9)',
    borderColor: colors.hairline,
    borderRadius: radii.md,
    borderWidth: 1,
    flex: 1,
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 10,
  },
  tileGrid: { flexDirection: 'row', gap: 6 },
  tileVal: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 11, fontVariant: ['tabular-nums'] },
  universePill: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  universeText: { color: colors.onSurfaceVariant, fontFamily: fonts.monoBold, fontSize: 11 },
  watchBody: { color: colors.onSurface, fontFamily: fonts.body, fontSize: 13.5, lineHeight: 19 },
  watchBox: {
    backgroundColor: colors.crimsonSoft,
    borderColor: colors.crimsonLine,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: 4,
    padding: 12,
  },
  watchLabel: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 0.8 },
})
