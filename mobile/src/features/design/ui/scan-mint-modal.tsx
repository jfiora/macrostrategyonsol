import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { CameraView, useCameraPermissions } from 'expo-camera'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated'

import {
  errorText,
  saveCheckedToken,
  saveSearchCoin,
  useCatalogSearch,
  useTokenCheck,
} from '@/features/screener/data-access/api-client'
import type { CatalogSearchCoin, ScreenerRow } from '@/lib/api-types'
import { EMPTY, compactUsd, reserveUsd, signed, usd } from '@/lib/format'
import { liquidityText, moveOf, priceText } from '@/lib/screener'
import { formatBuySellFlow, formatPoolAge, parseMintFromScan, safetyGradeMeta } from '@/lib/token-check'
import { colors, fonts, radii } from '@/theme/theme'
import { ChairmanFlame } from './chairman-flame'
import { CyberDotsBackdrop, DaylightCard, SheenSweep } from './macro-brand-lockup'

/**
 * Scan Mint & Long-Tail Lookup Modal (Phase C.2):
 * - Real expo-camera QR scanner with crimson reticles and torch toggle
 * - Auto-parses raw base58 mints, solana: URIs, and Jupiter/DexScreener/Birdeye/Pump URLs
 * - 3-Second Safety Grade (A-F) card backed by GET /token-check?mint=...
 * - Live long-tail search backed by GET /catalog?q=... + clipboard paste fallback
 */
export function ScanMintModal({
  visible,
  rows,
  onClose,
  onSelectAsset,
}: {
  visible: boolean
  rows: ScreenerRow[]
  onClose: () => void
  onSelectAsset: (id: string) => void
}) {
  const reduced = useReducedMotion()
  const [permission, requestPermission] = useCameraPermissions()
  const [flashOn, setFlashOn] = useState(false)
  const [cameraActive, setCameraActive] = useState(true)
  const [query, setQuery] = useState('')
  const [scannedMint, setScannedMint] = useState<string | null>(null)
  const [selectedRowId, setSelectedRowId] = useState<string | null>(null)
  const lastScannedRef = useRef<string | null>(null)

  const scanY = useSharedValue(0)
  useEffect(() => {
    if (!visible || reduced) return
    scanY.value = withRepeat(
      withSequence(
        withTiming(164, { duration: 1200, easing: Easing.inOut(Easing.ease) }),
        withTiming(0, { duration: 1200, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    )
  }, [reduced, scanY, visible])

  const scanStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: scanY.value }],
  }))

  // Determine whether the user entered/scanned a Solana mint or a text search query
  const parsedQueryMint = useMemo(() => parseMintFromScan(query), [query])
  const activeMint = scannedMint ?? parsedQueryMint
  const searchTerm = activeMint ? '' : query.trim()

  const tokenCheck = useTokenCheck(visible ? activeMint : null)
  const catalogSearch = useCatalogSearch(visible ? searchTerm : '')

  const recentRows = useMemo(
    () => [...rows].sort((a, b) => (a.universe === 'rwa' ? 0 : 1) - (b.universe === 'rwa' ? 0 : 1)).slice(0, 6),
    [rows],
  )

  const localMatchedRows = useMemo(() => {
    if (!searchTerm) return []
    const q = searchTerm.toLowerCase()
    return rows
      .filter(
        (r) =>
          r.ticker.toLowerCase().includes(q) ||
          r.name.toLowerCase().includes(q) ||
          (r.poolAddress ?? '').toLowerCase().includes(q) ||
          r.id.toLowerCase().includes(q),
      )
      .slice(0, 5)
  }, [rows, searchTerm])

  const remoteSearchHits = useMemo(() => {
    const localIds = new Set(localMatchedRows.map((r) => r.id))
    return (catalogSearch.data?.cryptos ?? []).filter((c) => !localIds.has(c.id)).slice(0, 6)
  }, [catalogSearch.data?.cryptos, localMatchedRows])

  const selectedRow = useMemo(() => {
    if (activeMint || searchTerm) return null
    if (selectedRowId) {
      const hit = rows.find((r) => r.id === selectedRowId)
      if (hit) return hit
    }
    return rows[0] ?? null
  }, [activeMint, rows, searchTerm, selectedRowId])

  function handleBarcodeScanned(event: { data?: string }) {
    if (!event.data) return
    const mint = parseMintFromScan(event.data)
    if (!mint || mint === lastScannedRef.current) return
    lastScannedRef.current = mint
    setScannedMint(mint)
    setQuery(mint)
    setCameraActive(false)
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
  }

  async function handlePaste() {
    try {
      const text = (await Clipboard.getStringAsync()).trim()
      if (!text) return
      const mint = parseMintFromScan(text)
      if (mint) {
        lastScannedRef.current = mint
        setScannedMint(mint)
        setQuery(mint)
        setCameraActive(false)
      } else {
        setScannedMint(null)
        setQuery(text)
      }
      void Haptics.selectionAsync()
    } catch {
      // Clipboard unavailable on device; ignore silently
    }
  }

  function handleClear() {
    lastScannedRef.current = null
    setScannedMint(null)
    setQuery('')
    setCameraActive(true)
  }

  function handleOpenCheckedToken() {
    if (!tokenCheck.data) return
    saveCheckedToken(tokenCheck.data)
    onClose()
    onSelectAsset(tokenCheck.data.assetId || tokenCheck.data.mint)
  }

  function handleOpenSearchCoin(coin: CatalogSearchCoin) {
    saveSearchCoin(coin)
    onClose()
    onSelectAsset(coin.id)
  }

  const checkData = tokenCheck.data ?? null
  const gradeMeta = checkData ? safetyGradeMeta(checkData.grade) : null
  const gradeColors =
    gradeMeta?.tone === 'success'
      ? { bg: colors.successContainer, border: colors.success, text: colors.onSuccessContainer }
      : gradeMeta?.tone === 'warning'
        ? { bg: colors.warningContainer, border: colors.warning, text: colors.onWarningContainer }
        : { bg: colors.errorContainer, border: colors.primary, text: colors.primary }

  const move = selectedRow ? moveOf(selectedRow) : null

  return (
    <Modal animationType="slide" onRequestClose={onClose} transparent visible={visible}>
      <View style={styles.backdrop}>
        <View style={styles.container}>
          <CyberDotsBackdrop />

          {/* Header */}
          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <Pressable accessibilityLabel="Back to Tape" onPress={onClose} style={styles.roundBtn}>
                <MaterialIcons color={colors.onSurface} name="arrow-back" size={18} />
              </Pressable>
              <View>
                <Text style={styles.title}>Scan Mint</Text>
                <Text style={styles.subtitle}>SOLANA SPL · 3s SAFETY CHECK</Text>
              </View>
            </View>

            <Pressable
              accessibilityLabel="Toggle camera torch"
              onPress={() => setFlashOn((v) => !v)}
              style={[styles.roundBtn, flashOn ? styles.flashOn : null]}
            >
              <MaterialIcons
                color={flashOn ? colors.onPrimary : colors.onSurface}
                name={flashOn ? 'flashlight-off' : 'flashlight-on'}
                size={19}
              />
            </Pressable>
          </View>

          <ScrollView
            contentContainerStyle={styles.body}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {/* Real Camera QR Viewfinder (with clean permission / emulator fallback) */}
            <View style={styles.viewfinder}>
              {permission?.granted && cameraActive && visible ? (
                <CameraView
                  barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                  enableTorch={flashOn}
                  facing="back"
                  onBarcodeScanned={handleBarcodeScanned}
                  style={StyleSheet.absoluteFill}
                />
              ) : (
                <View style={styles.cameraFallback}>
                  <ChairmanFlame size="md" variant="wave" />
                  {permission?.granted ? (
                    <Pressable
                      onPress={() => {
                        lastScannedRef.current = null
                        setCameraActive(true)
                      }}
                      style={styles.enableCamBtn}
                    >
                      <MaterialIcons color="#FFFFFF" name="qr-code-scanner" size={16} />
                      <Text style={styles.enableCamText}>Resume QR Scanner</Text>
                    </Pressable>
                  ) : (
                    <Pressable onPress={() => void requestPermission()} style={styles.enableCamBtn}>
                      <MaterialIcons color="#FFFFFF" name="photo-camera" size={16} />
                      <Text style={styles.enableCamText}>Enable Camera QR Scanner</Text>
                    </Pressable>
                  )}
                </View>
              )}

              <Animated.View pointerEvents="none" style={[styles.scanLaser, scanStyle]} />
              <View pointerEvents="none" style={[styles.reticle, styles.reticleTL]} />
              <View pointerEvents="none" style={[styles.reticle, styles.reticleTR]} />
              <View pointerEvents="none" style={[styles.reticle, styles.reticleBL]} />
              <View pointerEvents="none" style={[styles.reticle, styles.reticleBR]} />

              <View pointerEvents="none" style={styles.hintPill}>
                <Text style={styles.viewfinderHint}>
                  {activeMint
                    ? `MINT ${activeMint.slice(0, 6)}…${activeMint.slice(-4)}`
                    : 'SCAN SPL MINT QR · JUP / DEXSCREENER / SOLANA'}
                </Text>
              </View>
            </View>

            {/* Paste Mint or Live CoinGecko Search Input */}
            <View style={styles.section}>
              <View style={styles.sectionRow}>
                <Text style={styles.kicker}>MINT ADDRESS OR LIVE SEARCH</Text>
                <Pressable onPress={() => void handlePaste()} style={styles.pasteToggle}>
                  <MaterialIcons color={colors.primary} name="content-paste" size={15} />
                  <Text style={styles.pasteText}>Paste mint</Text>
                </Pressable>
              </View>

              <View style={styles.inputRow}>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChangeText={(text) => {
                    setQuery(text)
                    const maybeMint = parseMintFromScan(text)
                    setScannedMint(maybeMint)
                  }}
                  placeholder="Paste SPL mint, URL, or search any token…"
                  placeholderTextColor={colors.outline}
                  style={styles.input}
                  value={query}
                />
                {query ? (
                  <Pressable accessibilityLabel="Clear input" onPress={handleClear} style={styles.clearBtn}>
                    <MaterialIcons color={colors.onSurfaceVariant} name="close" size={16} />
                  </Pressable>
                ) : null}
              </View>

              <ScrollView contentContainerStyle={styles.chipsRow} horizontal showsHorizontalScrollIndicator={false}>
                {recentRows.map((item) => {
                  const active = !activeMint && !searchTerm && selectedRow?.id === item.id
                  return (
                    <Pressable
                      key={item.id}
                      onPress={() => {
                        setSelectedRowId(item.id)
                        setScannedMint(null)
                        setQuery('')
                      }}
                      style={[styles.chip, active ? styles.chipActive : null]}
                    >
                      <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>${item.ticker}</Text>
                    </Pressable>
                  )
                })}
              </ScrollView>
            </View>

            {/* 3-Second Safety Grade Result for an SPL Mint */}
            {activeMint ? (
              tokenCheck.isPending && !checkData ? (
                <DaylightCard crimsonBorder style={styles.previewCard}>
                  <View style={styles.loadingRow}>
                    <ActivityIndicator color={colors.primary} size="small" />
                    <Text style={styles.loadingText}>Running 3-second CoinGecko Onchain audit…</Text>
                  </View>
                </DaylightCard>
              ) : tokenCheck.isError && !checkData ? (
                <DaylightCard style={styles.previewCard}>
                  <Text style={styles.errorText}>{errorText(tokenCheck.error)}</Text>
                </DaylightCard>
              ) : checkData && gradeMeta ? (
                <DaylightCard crimsonBorder style={styles.previewCard}>
                  <SheenSweep />
                  <View style={styles.gradeHeader}>
                    <View
                      style={[styles.gradeBadge, { backgroundColor: gradeColors.bg, borderColor: gradeColors.border }]}
                    >
                      <Text style={[styles.gradeLetter, { color: gradeColors.text }]}>{checkData.grade}</Text>
                      <Text style={[styles.gradeSub, { color: gradeColors.text }]}>{checkData.safetyScore}/100</Text>
                    </View>

                    <View style={styles.previewLeft}>
                      <Text style={styles.detectedTag}>3-SECOND SAFETY GRADE · {gradeMeta.label.toUpperCase()}</Text>
                      <Text numberOfLines={1} style={styles.detectedTitle}>
                        ${checkData.symbol ?? checkData.mint.slice(0, 6)} · {checkData.name ?? 'Solana SPL'}
                      </Text>
                      <Text style={styles.poolPairText}>{checkData.poolPair ?? 'No active DEX pool'}</Text>
                    </View>

                    <View style={styles.previewRight}>
                      <Text style={styles.detectedPrice}>{usd(checkData.priceUsd)}</Text>
                      <Text
                        style={[
                          styles.detectedMove,
                          {
                            color:
                              checkData.priceChange24h == null
                                ? colors.onSurfaceVariant
                                : checkData.priceChange24h >= 0
                                  ? colors.success
                                  : colors.primary,
                          },
                        ]}
                      >
                        {signed(checkData.priceChange24h)}
                      </Text>
                    </View>
                  </View>

                  {/* 4 Telemetry Metrics (missing values render as —, never 0) */}
                  <View style={styles.metricsGrid}>
                    <View style={styles.metricCell}>
                      <Text style={styles.metricLabel}>LIQUIDITY</Text>
                      <Text numberOfLines={1} style={styles.metricVal}>
                        {reserveUsd(checkData.liquidityUsd)}
                      </Text>
                    </View>
                    <View style={styles.metricCell}>
                      <Text style={styles.metricLabel}>24H VOL</Text>
                      <Text numberOfLines={1} style={styles.metricVal}>
                        {compactUsd(checkData.volume24hUsd)}
                      </Text>
                    </View>
                    <View style={styles.metricCell}>
                      <Text style={styles.metricLabel}>POOL AGE</Text>
                      <Text numberOfLines={1} style={styles.metricVal}>
                        {formatPoolAge(checkData.poolAgeHours)}
                      </Text>
                    </View>
                    <View style={styles.metricCell}>
                      <Text style={styles.metricLabel}>24H FLOW</Text>
                      <Text numberOfLines={1} style={styles.metricVal}>
                        {formatBuySellFlow(checkData.buys24h, checkData.sells24h)}
                      </Text>
                    </View>
                  </View>

                  {/* Factual CoinGecko Reasons */}
                  <View style={styles.reasonsBox}>
                    {checkData.reasons.slice(0, 4).map((reason, idx) => (
                      <Text key={`reason-${idx}`} style={styles.reasonLine}>
                        • {reason}
                      </Text>
                    ))}
                  </View>

                  {gradeMeta.warning ? (
                    <View style={styles.warningBanner}>
                      <MaterialIcons color={colors.primary} name="warning" size={16} />
                      <Text style={styles.warningText}>{gradeMeta.warning}</Text>
                    </View>
                  ) : null}

                  <View style={styles.previewFooter}>
                    <Text numberOfLines={1} style={styles.poolMeta}>
                      Mint {checkData.mint.slice(0, 4)}…{checkData.mint.slice(-4)}
                    </Text>
                    <Pressable
                      onPress={handleOpenCheckedToken}
                      style={({ pressed }) => [styles.ctaBtn, pressed ? styles.pressed : null]}
                    >
                      <Text style={styles.ctaText}>Seal call</Text>
                    </Pressable>
                  </View>
                </DaylightCard>
              ) : null
            ) : searchTerm ? (
              /* Live Search Results (local screener + GET /catalog?q=...) */
              <View style={styles.searchStack}>
                {localMatchedRows.map((item) => (
                  <Pressable
                    key={`local-${item.id}`}
                    onPress={() => {
                      onClose()
                      onSelectAsset(item.id)
                    }}
                  >
                    <DaylightCard style={styles.searchRow}>
                      <View style={styles.searchLeft}>
                        <Text style={styles.searchTicker}>${item.ticker}</Text>
                        <Text numberOfLines={1} style={styles.searchName}>
                          {item.name} · {item.assetType}
                        </Text>
                      </View>
                      <View style={styles.searchRight}>
                        <Text style={styles.searchPrice}>{priceText(item)}</Text>
                        <MaterialIcons color={colors.primary} name="chevron-right" size={18} />
                      </View>
                    </DaylightCard>
                  </Pressable>
                ))}

                {catalogSearch.isPending ? (
                  <DaylightCard style={styles.previewCard}>
                    <View style={styles.loadingRow}>
                      <ActivityIndicator color={colors.primary} size="small" />
                      <Text style={styles.loadingText}>Searching CoinGecko catalog…</Text>
                    </View>
                  </DaylightCard>
                ) : null}

                {remoteSearchHits.map((coin) => (
                  <Pressable key={`cg-${coin.id}`} onPress={() => handleOpenSearchCoin(coin)}>
                    <DaylightCard style={styles.searchRow}>
                      <View style={styles.searchLeft}>
                        <Text style={styles.searchTicker}>${coin.ticker}</Text>
                        <Text numberOfLines={1} style={styles.searchName}>
                          {coin.name} · CoinGecko
                        </Text>
                      </View>
                      <View style={styles.searchRight}>
                        <Text style={styles.searchPrice}>{usd(coin.price)}</Text>
                        <MaterialIcons color={colors.primary} name="chevron-right" size={18} />
                      </View>
                    </DaylightCard>
                  </Pressable>
                ))}

                {!catalogSearch.isPending && localMatchedRows.length === 0 && remoteSearchHits.length === 0 ? (
                  <DaylightCard>
                    <Text style={styles.emptyText}>
                      No matches for “{searchTerm}”. Try a ticker, name, or paste a Solana SPL mint address.
                    </Text>
                  </DaylightCard>
                ) : null}
              </View>
            ) : selectedRow ? (
              /* Quick Tracked Asset Card */
              <DaylightCard crimsonBorder style={styles.previewCard}>
                <SheenSweep />
                <View style={styles.previewTop}>
                  <View style={styles.previewLeft}>
                    <Text style={styles.detectedTag}>TRACKED ON COINGECKO</Text>
                    <Text style={styles.detectedTitle}>
                      ${selectedRow.ticker} · {selectedRow.verdict.toUpperCase()}
                    </Text>
                  </View>
                  <View style={styles.previewRight}>
                    <Text style={styles.detectedPrice}>{priceText(selectedRow)}</Text>
                    {move ? (
                      <Text
                        style={[
                          styles.detectedMove,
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
                    ) : null}
                  </View>
                </View>

                <View style={styles.previewFooter}>
                  <Text style={styles.poolMeta}>
                    {selectedRow.assetType} · Reserve {liquidityText(selectedRow)}
                  </Text>
                  <Pressable
                    onPress={() => {
                      onClose()
                      onSelectAsset(selectedRow.id)
                    }}
                    style={({ pressed }) => [styles.ctaBtn, pressed ? styles.pressed : null]}
                  >
                    <Text style={styles.ctaText}>Seal call</Text>
                  </Pressable>
                </View>
              </DaylightCard>
            ) : (
              <DaylightCard>
                <Text style={styles.emptyText}>No assets loaded yet ({EMPTY}). Pull Tape to refresh.</Text>
              </DaylightCard>
            )}

            <Text style={styles.attribution}>
              Data by CoinGecko API · Not financial advice. Market data for informational verification only.
            </Text>
          </ScrollView>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  attribution: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10, textAlign: 'center' },
  backdrop: {
    backgroundColor: 'rgba(39, 24, 23, 0.45)',
    flex: 1,
    justifyContent: 'center',
    padding: 16,
  },
  body: { gap: 14, padding: 16 },
  cameraFallback: {
    alignItems: 'center',
    gap: 12,
    justifyContent: 'center',
    paddingVertical: 14,
  },
  chip: {
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  chipActive: {
    backgroundColor: colors.crimsonSoft,
    borderColor: 'rgba(184, 29, 43, 0.4)',
  },
  chipText: { color: colors.onSurface, fontFamily: fonts.mono, fontSize: 11.5 },
  chipTextActive: { color: colors.primary, fontFamily: fonts.monoBold },
  chipsRow: { gap: 8, paddingVertical: 2 },
  clearBtn: { padding: 6 },
  container: {
    backgroundColor: colors.background,
    borderColor: colors.hairline,
    borderCurve: 'continuous',
    borderRadius: radii.xl,
    borderWidth: 1,
    boxShadow: '0 24px 60px rgba(147, 0, 25, 0.22)',
    maxHeight: '90%',
    overflow: 'hidden',
  },
  ctaBtn: {
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  ctaText: { color: colors.onPrimary, fontFamily: fonts.labelBold, fontSize: 12 },
  detectedMove: { fontFamily: fonts.monoBold, fontSize: 11, fontVariant: ['tabular-nums'] },
  detectedPrice: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 14.5, fontVariant: ['tabular-nums'] },
  detectedTag: { color: colors.success, fontFamily: fonts.monoBold, fontSize: 9.5, letterSpacing: 0.6 },
  detectedTitle: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 16.5, marginTop: 2 },
  emptyText: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 13, textAlign: 'center' },
  enableCamBtn: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  enableCamText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 12 },
  errorText: { color: colors.primary, fontFamily: fonts.body, fontSize: 12.5 },
  flashOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  gradeBadge: {
    alignItems: 'center',
    borderRadius: radii.md,
    borderWidth: 1.5,
    justifyContent: 'center',
    minWidth: 50,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  gradeHeader: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  gradeLetter: { fontFamily: fonts.display, fontSize: 22, lineHeight: 24 },
  gradeSub: { fontFamily: fonts.monoBold, fontSize: 9.5 },
  header: {
    alignItems: 'center',
    backgroundColor: 'rgba(255,255,255,0.88)',
    borderBottomColor: colors.hairline,
    borderBottomWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  headerLeft: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  hintPill: {
    backgroundColor: 'rgba(18, 9, 10, 0.72)',
    borderRadius: radii.full,
    bottom: 10,
    paddingHorizontal: 10,
    paddingVertical: 4,
    position: 'absolute',
  },
  input: {
    color: colors.onSurface,
    flex: 1,
    fontFamily: fonts.mono,
    fontSize: 12,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  inputRow: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    flexDirection: 'row',
    paddingRight: 8,
  },
  kicker: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  loadingRow: { alignItems: 'center', flexDirection: 'row', gap: 10, justifyContent: 'center', paddingVertical: 8 },
  loadingText: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11.5 },
  metricCell: {
    backgroundColor: colors.surfaceContainerLow,
    borderRadius: radii.base,
    flex: 1,
    gap: 2,
    paddingHorizontal: 6,
    paddingVertical: 7,
  },
  metricLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 8.5 },
  metricVal: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 11, fontVariant: ['tabular-nums'] },
  metricsGrid: { flexDirection: 'row', gap: 6 },
  pasteText: { color: colors.primary, fontFamily: fonts.labelBold, fontSize: 12 },
  pasteToggle: { alignItems: 'center', flexDirection: 'row', gap: 4 },
  poolMeta: { color: colors.onSurfaceVariant, flex: 1, fontFamily: fonts.mono, fontSize: 11 },
  poolPairText: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5, marginTop: 1 },
  pressed: { opacity: 0.88, transform: [{ scale: 0.96 }] },
  previewCard: { gap: 10, overflow: 'hidden' },
  previewFooter: {
    alignItems: 'center',
    borderTopColor: colors.hairline,
    borderTopWidth: 1,
    flexDirection: 'row',
    gap: 10,
    paddingTop: 10,
  },
  previewLeft: { flex: 1 },
  previewRight: { alignItems: 'flex-end' },
  previewTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  reasonLine: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 11.5, lineHeight: 16 },
  reasonsBox: { gap: 3 },
  reticle: {
    borderColor: colors.crimson,
    height: 24,
    position: 'absolute',
    width: 24,
  },
  reticleBL: { borderBottomLeftRadius: 6, borderBottomWidth: 2.5, borderLeftWidth: 2.5, bottom: 14, left: 14 },
  reticleBR: { borderBottomRightRadius: 6, borderBottomWidth: 2.5, borderRightWidth: 2.5, bottom: 14, right: 14 },
  reticleTL: { borderLeftWidth: 2.5, borderTopLeftRadius: 6, borderTopWidth: 2.5, left: 14, top: 14 },
  reticleTR: { borderRightWidth: 2.5, borderTopRightRadius: 6, borderTopWidth: 2.5, right: 14, top: 14 },
  roundBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: 999,
    borderWidth: 1,
    height: 38,
    justifyContent: 'center',
    width: 38,
  },
  scanLaser: {
    backgroundColor: colors.crimson,
    boxShadow: '0 0 12px rgba(184, 29, 43, 0.75)',
    height: 2,
    left: 24,
    position: 'absolute',
    right: 24,
    top: 20,
  },
  searchLeft: { flex: 1, gap: 2 },
  searchName: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12 },
  searchPrice: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 12.5, fontVariant: ['tabular-nums'] },
  searchRight: { alignItems: 'center', flexDirection: 'row', gap: 4 },
  searchRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', padding: 12 },
  searchStack: { gap: 8 },
  searchTicker: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 15 },
  section: { gap: 8 },
  sectionRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  subtitle: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10 },
  title: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 17 },
  viewfinder: {
    alignItems: 'center',
    backgroundColor: '#190B0D',
    borderColor: colors.hairline,
    borderCurve: 'continuous',
    borderRadius: radii.lg,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: 204,
    overflow: 'hidden',
    position: 'relative',
  },
  viewfinderHint: { color: '#FFFFFF', fontFamily: fonts.monoBold, fontSize: 9.5, letterSpacing: 0.7 },
  warningBanner: {
    alignItems: 'center',
    backgroundColor: colors.errorContainer,
    borderColor: 'rgba(186, 26, 26, 0.35)',
    borderRadius: radii.base,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  warningText: { color: colors.primary, flex: 1, fontFamily: fonts.labelBold, fontSize: 11.5 },
})
