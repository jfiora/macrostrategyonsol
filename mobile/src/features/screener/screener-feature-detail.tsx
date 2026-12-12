import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useRouter } from 'expo-router'
import { useMemo, useState, type ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { CallFeatureTake } from '@/features/call/call-feature-take'
import { CyberDotsBackdrop, DaylightCard } from '@/features/design/ui/macro-brand-lockup'
import { SmcChartSvg } from '@/features/design/ui/sparkline-svg'
import { FollowFeature } from '@/features/follow/follow-feature'
import type { CatalogSearchCoin, ScreenerRow, SessionAsset, TapeBody } from '@/lib/api-types'
import {
  inferBarSeconds,
  SHADOW_HORIZONS,
  shadowEstimate,
  shadowHorizons,
  shadowHorizonsFromBand,
  shadowPctText,
  type ShadowHorizon,
} from '@/lib/shadow'
import { EMPTY, compactUsd, plain, reserveUsd, shortAddress, signed, usd } from '@/lib/format'
import {
  convictionText,
  factorLines,
  hasReading,
  liquidityChangeText,
  liquidityText,
  moveOf,
  sourceLabel,
  tapePath,
  topDriver,
  tradesText,
} from '@/lib/screener'
import { HIGH_RISK_WARNING, isSolanaAddress, tokenCheckToScreenerRow } from '@/lib/token-check'
import { isMarketTf } from '@/lib/timeframe'
import { useMarketTf } from '@/lib/timeframe-store'
import { buildVerdict, withTapeRead, type Stance, type Verdict } from '@/lib/verdict'
import { colors, fonts, radii, stanceTone } from '@/theme/theme'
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
import { ScreenerUiChartModal } from './ui/screener-ui-chart-modal'
import { ScreenerUiModelModal } from './ui/screener-ui-model-modal'
import { ScreenerUiError, ScreenerUiLoading } from './ui/screener-ui-state'
import { TimeframeSelector } from './ui/timeframe-selector'

function closedCandles(body: TapeBody | undefined) {
  return (body?.candles ?? []).filter(
    (candle) => Number.isFinite(candle.c) && candle.c > 0 && Number.isFinite(candle.t),
  )
}

function horizonsForTape(body: TapeBody | undefined, candles: { t: number; c: number }[]): ShadowHorizon[] | null {
  if (!body || candles.length < 20) return null
  const barSeconds =
    body.barSeconds && body.barSeconds > 0
      ? body.barSeconds
      : inferBarSeconds(
          candles.map((candle) => candle.t),
          body.step > 0 ? body.step : 86_400,
        )
  const anchor = body.paint?.shadow?.points.find((point) => point.bars === 1 && point.price > 0 && point.up > 0)
  if (anchor) return shadowHorizonsFromBand(anchor.price, anchor.up, barSeconds)
  return shadowHorizons(
    candles.map((candle) => candle.c),
    barSeconds,
  )
}

function easyFail(stance: Stance, level: string): string {
  if (stance === 'WAIT' || level === EMPTY) return ''
  return stance === 'BULLISH' ? `This call fails under ${level}.` : `This call fails above ${level}.`
}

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
  const [tf] = useMarketTf()
  const screener = useScreener('all', tf)
  const scored = Boolean(screener.data) && !screener.isPlaceholderData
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

  return (
    <Detail
      fetchedAt={fetchedAt}
      highRiskWarning={highRiskWarning}
      row={resolvedRow}
      scored={scored}
      updatedAt={updatedAt}
    />
  )
}

function Detail({
  row,
  fetchedAt,
  updatedAt,
  highRiskWarning,
  scored,
}: {
  row: ScreenerRow
  fetchedAt: string
  updatedAt: number
  highRiskWarning: string | null
  scored: boolean
}) {
  const insets = useSafeAreaInsets()
  const router = useRouter()
  const [pro, setPro] = useState(false)
  const [showWhy, setShowWhy] = useState(false)
  const [showChart, setShowChart] = useState(false)
  const [tf, setTf] = useMarketTf()
  const [showDetailTiles, setShowDetailTiles] = useState(false)
  const [showModelModal, setShowModelModal] = useState(false)

  const tape = useTape(tapePath(row, tf))
  const dayTape = useTape(tf === '1d' ? null : tapePath(row, '1d'))
  const isRwa = row.universe === 'rwa'
  const desk = useSessionAsset(isRwa ? row.id : null)
  const asset: SessionAsset | null = isRwa ? desk.asset : null
  const tapeMatches = tape.data?.tf === tf
  const canRead = tapeMatches || scored
  const verdict = canRead
    ? buildVerdict(tapeMatches ? withTapeRead(row, tape.data, tf) : row, {
        tf,
        htf: tapeMatches ? (tape.data?.engineV2?.htfBias ?? null) : null,
      })
    : null
  const move = moveOf(row)
  const reading = tape.data?.reading

  const selectedCandles = useMemo(() => closedCandles(tape.data), [tape.data])
  const dayCandles = useMemo(
    () => (tf === '1d' ? selectedCandles : closedCandles(dayTape.data)),
    [dayTape.data, selectedCandles, tf],
  )
  const shadowCandles = selectedCandles.length >= 20 ? selectedCandles : dayCandles
  const shadowBody =
    selectedCandles.length >= 20
      ? tape.data
      : dayCandles.length >= 20
        ? tf === '1d'
          ? tape.data
          : dayTape.data
        : undefined
  const horizons = useMemo(() => horizonsForTape(shadowBody, shadowCandles), [shadowBody, shadowCandles])
  const activeShadow = horizons?.find((item) => item.tf === tf) ?? null
  const chartCandles =
    selectedCandles.length >= 2 ? selectedCandles : !tape.isPending && dayCandles.length >= 2 ? dayCandles : []
  const chartFallback = chartCandles === dayCandles && selectedCandles.length < 2 && dayCandles.length >= 2
  const chartCloses = chartCandles.map((candle) => candle.c)
  const chartTimes = chartCandles.map((candle) => candle.t)
  const chartReading = chartFallback ? dayTape.data?.reading : reading
  const chartPaint = chartFallback ? dayTape.data?.paint : (tape.data?.paint ?? reading?.paint)
  const candleCloses = selectedCandles.map((candle) => candle.c)
  const livePrice = row.price ?? (candleCloses.length > 0 ? candleCloses[candleCloses.length - 1] : null)
  const estimate = useMemo(() => {
    const listedBar = shadowBody?.barSeconds
    const barSeconds =
      listedBar != null && listedBar > 0
        ? listedBar
        : inferBarSeconds(
            shadowCandles.map((candle) => candle.t),
            shadowBody != null && shadowBody.step > 0 ? shadowBody.step : 86_400,
          )
    const horizonSeconds = SHADOW_HORIZONS.find((item) => item.tf === tf)?.seconds ?? barSeconds
    return shadowEstimate({
      barSeconds,
      candles: chartCandles,
      entry: chartReading?.entry ?? row.entry ?? activeShadow?.price ?? null,
      horizon: activeShadow,
      horizonSeconds,
      level: chartReading?.level ?? row.level ?? null,
      sameBar: !chartFallback && selectedCandles.length >= 15,
      stance: verdict?.stance ?? 'WAIT',
      tapeAtr: (chartFallback ? dayTape.data?.reading?.atr : reading?.atr) ?? row.atr ?? null,
      tapeRr: chartReading?.rr ?? null,
      tapeTarget: chartReading?.target ?? null,
    })
  }, [
    activeShadow,
    chartCandles,
    chartFallback,
    chartReading?.entry,
    chartReading?.level,
    chartReading?.rr,
    chartReading?.target,
    dayTape.data?.reading?.atr,
    reading?.atr,
    row.atr,
    row.entry,
    row.level,
    selectedCandles.length,
    shadowBody,
    shadowCandles,
    tf,
    verdict?.stance,
  ])
  const effectiveAtr = reading?.atr ?? row.atr ?? estimate.atrBar
  const tapeSource = tape.data?.source ?? row.source
  const readingAvailable = hasReading(row) || Boolean(tape.data && (reading?.score ?? 0) > 0)
  const invalidation = usd(reading ? reading.level : row.level)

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
              {verdict ? <ScreenerUiBadge stance={verdict.stance} /> : <Text style={styles.priceSub}>…</Text>}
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
              </Text>
              {isRwa ? ' · not the NYSE quote' : ''}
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
        {pro ? (
          <>
            <View style={styles.tileGrid}>
              <Pressable onPress={() => setShowDetailTiles((v) => !v)} style={styles.tile}>
                <MaterialIcons
                  color={readingAvailable ? colors.success : colors.warning}
                  name={readingAvailable ? 'verified-user' : 'warning'}
                  size={18}
                />
                <Text style={styles.tileVal}>
                  {tapeSource === 'coingecko-onchain'
                    ? 'Solana pool'
                    : tapeSource === 'coingecko-rwa-proxy'
                      ? 'Price chart'
                      : tapeSource === 'coingecko-spot'
                        ? 'Global price'
                        : 'No candles'}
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
                  {verdict?.plain ?? '…'}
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
          </>
        ) : null}

        {row.risk ? (
          <View style={styles.riskBanner}>
            <MaterialIcons color={colors.onErrorContainer} name="report" size={18} />
            <Text style={styles.riskText}>{row.risk}</Text>
          </View>
        ) : null}

        {/* Layer 2: Engine Verdict + Multi-Timeframe SMC Chart */}
        <DaylightCard style={styles.engineCard}>
          <TimeframeSelector fill onChange={setTf} value={tf} />
          {!verdict ? <Text style={styles.noChartText}>Reading the {tf} tape…</Text> : null}
          {pro && verdict ? (
            <View style={styles.engineTitleRow}>
              <Text style={styles.engineTitle}>The model</Text>
              <ScreenerUiContext label={verdict.context} />
              <Pressable
                accessibilityLabel="Read more about the SMC and Wyckoff accuracy model"
                onPress={() => setShowModelModal(true)}
                style={styles.infoBtn}
              >
                <MaterialIcons color={colors.primary} name="info-outline" size={16} />
              </Pressable>
            </View>
          ) : null}

          {pro || !verdict ? null : (
            <EasyRead
              fail={easyFail(verdict.stance, invalidation)}
              onToggleModel={() => {
                setPro(true)
                setShowWhy(false)
              }}
              onToggleWhy={() => setShowWhy((open) => !open)}
              verdict={verdict}
              whyOpen={showWhy}
            />
          )}

          {pro ? (
            <Pressable accessibilityLabel="Open chart" onPress={() => setShowChart(true)} style={styles.chartBox}>
              {chartCloses.length >= 2 ? (
                <SmcChartSvg
                  candleTimes={chartTimes}
                  entry={(chartReading?.entry ?? row.entry) || null}
                  level={(chartReading?.level ?? row.level) || null}
                  paint={chartPaint}
                  points={chartCloses}
                  quiet
                  shadow={
                    activeShadow && chartCloses.length > 0
                      ? {
                          down: activeShadow.down,
                          horizon: tf,
                          label: shadowPctText(activeShadow.pct),
                          price: chartCloses[chartCloses.length - 1],
                          side: verdict?.stance === 'BULLISH' ? 'long' : verdict?.stance === 'BEARISH' ? 'short' : null,
                          up: activeShadow.up,
                        }
                      : null
                  }
                />
              ) : tape.isPending || (tf !== '1d' && dayTape.isLoading) ? (
                <ScreenerUiLoading label={`Reading ${tf} tape…`} />
              ) : (
                <Text style={styles.noChartText}>
                  {tape.isError ? errorText(tape.error) : `No ${tf} candle series.`}
                </Text>
              )}
              <View style={styles.openChart}>
                <Text style={styles.openChartText}>Open chart</Text>
                <MaterialIcons color={colors.primary} name="open-in-full" size={14} />
              </View>
            </Pressable>
          ) : null}

          {pro && verdict ? (
            <View style={styles.proStack}>
              {reading?.line ? <Text style={styles.engineSummary}>{reading.line}</Text> : null}
              <View style={styles.evidenceSplit}>
                <Evidence lines={verdict.supports} title="For this read" tone="emerald" />
                <Evidence lines={verdict.contradicts} title="The risk" tone="amber" />
              </View>
              <View style={styles.watchBox}>
                <Text style={styles.watchLabel}>IN ONE SENTENCE</Text>
                <Text style={styles.watchBody}>{verdict.watchNow}</Text>
              </View>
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

              <Section
                note="Entry and invalidation come from the setup. Target is the ±1σ edge when the tape has no structural target. Not a forecast."
                title="Levels & Conviction"
              >
                <Line label="Entry" value={usd(reading ? reading.entry : row.entry)} />
                <Line label="Invalidation" value={usd(reading ? reading.level : row.level)} />
                <Line label={estimate.targetFromShadow ? 'Target · 1σ' : 'Target'} value={usd(estimate.target)} />
                <Line
                  label="Reward / Risk"
                  value={estimate.rr != null && Number.isFinite(estimate.rr) ? `${estimate.rr.toFixed(2)}R` : EMPTY}
                />
                <Line label={estimate.atrScaled ? `ATR (14) · ${tf}` : 'ATR (14)'} value={usd(estimate.atr)} />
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
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setPro(false)
                  setShowChart(false)
                }}
                style={styles.modelLink}
              >
                <Text style={styles.modelLinkText}>Hide the model</Text>
              </Pressable>
            </View>
          ) : null}
        </DaylightCard>

        <FollowFeature assetId={row.id} />

        {/* Layer 3: Seal Call (1-sig MWA Memo v2 + 15m/1h/4h/24h + Range) */}
        <CallFeatureTake
          assetId={row.id}
          atr={effectiveAtr}
          engine={verdict?.stance === 'BULLISH' ? 'long' : verdict?.stance === 'BEARISH' ? 'short' : 'wait'}
          marketTf={tf}
          onMarketTf={setTf}
          highRiskWarning={highRiskWarning}
          note={
            row.universe === 'rwa'
              ? 'Paper only. The sealed price is the Solana price, not the NYSE quote. No funds move.'
              : tapeSource === 'coingecko-spot'
                ? 'Paper only. This is CoinGecko’s global price, not a Solana pool. No funds move.'
                : 'Paper only. The sealed price is the CoinGecko price on this screen. No funds move.'
          }
          price={livePrice}
          rwa={row.universe === 'rwa'}
          ticker={row.ticker}
        />

        <ScreenerUiAttribution fetchedAt={fetchedAt} updatedAt={updatedAt} />
      </ScrollView>

      <ScreenerUiModelModal onClose={() => setShowModelModal(false)} tape={tape.data} visible={showModelModal} />
      <ScreenerUiChartModal
        atr={estimate.atr}
        atrScaled={estimate.atrScaled}
        candleTimes={chartTimes}
        entry={chartReading?.entry ?? row.entry ?? null}
        error={tape.isError ? errorText(tape.error) : null}
        fallback={chartFallback}
        horizons={horizons}
        level={chartReading?.level ?? row.level ?? null}
        loading={chartCloses.length < 2 && (tape.isPending || (tf !== '1d' && dayTape.isLoading))}
        narrative={chartReading?.line ?? null}
        onClose={() => setShowChart(false)}
        onTf={(next) => {
          if (isMarketTf(next)) setTf(next)
        }}
        paint={chartPaint}
        points={chartCloses}
        rr={estimate.rr}
        stance={verdict?.stance ?? 'WAIT'}
        target={estimate.target}
        targetFromShadow={estimate.targetFromShadow}
        tf={tf}
        ticker={row.ticker}
        visible={showChart}
      />
    </View>
  )
}

function EasyRead({
  verdict,
  fail,
  whyOpen,
  onToggleWhy,
  onToggleModel,
}: {
  verdict: Verdict
  fail: string
  whyOpen: boolean
  onToggleWhy: () => void
  onToggleModel: () => void
}) {
  const tone = stanceTone[verdict.stance]
  return (
    <View style={styles.easy}>
      <Text style={styles.easyKicker}>The read</Text>
      <Text style={[styles.easyStance, { color: tone.fg }]}>{verdict.plain}</Text>
      <Text style={styles.easyBody}>{verdict.watchNow}</Text>
      {verdict.facts.length > 0 ? (
        <View style={styles.easyFacts}>
          {verdict.facts.map((fact) => (
            <Text key={fact} style={styles.easyFact}>
              {fact}
            </Text>
          ))}
        </View>
      ) : null}
      {fail ? <Text style={styles.easyFail}>{fail}</Text> : null}
      <Pressable accessibilityRole="button" onPress={onToggleWhy} style={styles.modelLink}>
        <Text style={styles.modelLinkText}>{whyOpen ? 'Hide the reason' : 'Why this read'}</Text>
      </Pressable>
      {whyOpen ? (
        <View style={styles.whyStack}>
          {verdict.supports.map((line) => (
            <Text key={`for-${line}`} style={styles.whyFor}>
              {line}
            </Text>
          ))}
          {verdict.contradicts.map((line) => (
            <Text key={`risk-${line}`} style={styles.whyRisk}>
              {line}
            </Text>
          ))}
        </View>
      ) : null}
      <Pressable accessibilityRole="button" onPress={onToggleModel} style={styles.modelLink}>
        <Text style={styles.modelLinkText}>See the model</Text>
      </Pressable>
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
  detailDrawer: { gap: 4, padding: 12 },
  drawerRow: { flexDirection: 'row', justifyContent: 'space-between' },
  drawerText: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  easy: { gap: 12 },
  easyBody: { color: colors.onSurface, fontFamily: fonts.body, fontSize: 16, lineHeight: 22 },
  easyFact: {
    color: colors.onSurface,
    fontFamily: fonts.monoBold,
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  easyFacts: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  easyFail: { color: colors.onSurface, fontFamily: fonts.bodyMedium, fontSize: 15, lineHeight: 20 },
  easyKicker: { color: colors.onSurfaceVariant, fontFamily: fonts.bodyMedium, fontSize: 13 },
  easyStance: { fontFamily: fonts.display, fontSize: 40, letterSpacing: -0.4 },
  estimate: { gap: 14 },
  estimateCopy: { flex: 1, gap: 2 },
  estimateInvalid: { color: colors.onSurface, flex: 1, fontFamily: fonts.bodyMedium, fontSize: 15, lineHeight: 20 },
  estimateKicker: { color: colors.onSurfaceVariant, fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 1.1 },
  estimatePrice: {
    color: colors.onSurface,
    fontFamily: fonts.monoBold,
    fontSize: 22,
    fontVariant: ['tabular-nums'],
  },
  estimateStance: { fontFamily: fonts.display, fontSize: 32, letterSpacing: 0.2 },
  estimateTop: { alignItems: 'flex-end', flexDirection: 'row', justifyContent: 'space-between' },
  hChip: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.md,
    borderWidth: 1,
    flex: 1,
    gap: 2,
    paddingVertical: 8,
  },
  hOn: { color: '#FFFFFF' },
  hPct: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 12, fontVariant: ['tabular-nums'] },
  hTf: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10 },
  horizonRow: { flexDirection: 'row', gap: 6 },
  invalidRow: { alignItems: 'center', flexDirection: 'row', gap: 8 },
  invalidTick: { borderRadius: 2, height: 18, width: 3 },
  meterBlock: { gap: 6, position: 'relative' },
  meterDot: {
    backgroundColor: colors.surfaceContainerLowest,
    borderRadius: 999,
    borderWidth: 3,
    height: 14,
    marginLeft: -7,
    position: 'absolute',
    top: -3,
    width: 14,
  },
  meterDown: { backgroundColor: colors.tertiary, borderBottomLeftRadius: 999, borderTopLeftRadius: 999, height: 8 },
  meterHigh: { color: colors.success, fontFamily: fonts.monoBold, fontSize: 11, fontVariant: ['tabular-nums'] },
  meterLabels: { flexDirection: 'row', justifyContent: 'space-between' },
  meterLow: { color: colors.tertiary, fontFamily: fonts.monoBold, fontSize: 11, fontVariant: ['tabular-nums'] },
  meterTrack: { borderRadius: 999, flexDirection: 'row', height: 8, overflow: 'hidden' },
  meterUp: { backgroundColor: colors.success, borderBottomRightRadius: 999, borderTopRightRadius: 999, height: 8 },
  engineCard: { gap: 12 },
  engineSummary: { color: colors.onSurface, fontFamily: fonts.body, fontSize: 13, lineHeight: 18 },
  engineTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 16 },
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
  modelLink: { alignSelf: 'flex-start', justifyContent: 'center', minHeight: 44 },
  modelLinkText: { color: colors.primary, fontFamily: fonts.bodyMedium, fontSize: 15 },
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
  infoBtn: { alignItems: 'center', height: 28, justifyContent: 'center', marginLeft: 'auto', width: 28 },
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
  openChart: { alignItems: 'center', flexDirection: 'row', gap: 4, justifyContent: 'center' },
  openChartText: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 12 },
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
  whyFor: { color: colors.onSuccessContainer, fontFamily: fonts.body, fontSize: 14, lineHeight: 20 },
  whyRisk: { color: colors.onWarningContainer, fontFamily: fonts.body, fontSize: 14, lineHeight: 20 },
  whyStack: { gap: 8 },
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
