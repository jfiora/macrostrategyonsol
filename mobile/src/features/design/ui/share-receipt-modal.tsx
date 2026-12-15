import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import * as Haptics from 'expo-haptics'
import * as Sharing from 'expo-sharing'
import QRCode from 'qrcode'
import { useMemo, useRef, useState } from 'react'
import { Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import Svg, { Path, Rect } from 'react-native-svg'
import { captureRef } from 'react-native-view-shot'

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
import { signed } from '@/lib/format'
import { explorerTx } from '@/lib/verify'
import { colors, fonts, radii, shareCardThemes, type ShareCardThemeId } from '@/theme/theme'
import { GradientBackdrop, MacroBrandLockup, RadialGlow } from './macro-brand-lockup'
import { WaveSparklineSvg } from './sparkline-svg'

/** Real scannable QR code SVG pointing to the verified Solana Devnet Explorer transaction. */
function ExplorerQrSvg({ url, size = 64 }: { url: string; size?: number }) {
  const qr = useMemo(() => {
    try {
      const code = QRCode.create(url, { errorCorrectionLevel: 'M' })
      const count = code.modules.size
      const data = code.modules.data
      const parts: string[] = []
      for (let r = 0; r < count; r += 1) {
        for (let c = 0; c < count; c += 1) {
          if (data[r * count + c]) {
            parts.push(`M${c + 2} ${r + 2}h1v1h-1z`)
          }
        }
      }
      return { viewSize: count + 4, path: parts.join('') }
    } catch {
      return null
    }
  }, [url])

  if (!qr) return null

  return (
    <View style={styles.qrBox}>
      <Svg height={size} viewBox={`0 0 ${qr.viewSize} ${qr.viewSize}`} width={size}>
        <Rect fill="#FFFFFF" height={qr.viewSize} width={qr.viewSize} x="0" y="0" />
        <Path d={qr.path} fill="#09090B" />
      </Svg>
    </View>
  )
}

/**
 * Honest price trajectory: uses real price points when available, or a clean straight
 * segment from Sealed -> Expiry/Mark with zero synthetic sine waves.
 */
function honestTrajectoryPoints(
  realPoints: number[] | undefined,
  entry: number | null,
  exit: number | null,
): number[] | null {
  const cleaned = (realPoints ?? []).filter((p) => Number.isFinite(p) && p > 0)
  if (cleaned.length >= 2) return cleaned
  if (entry && entry > 0 && exit && exit > 0) return [entry, exit]
  if (entry && entry > 0) return [entry, entry]
  return null
}

/**
 * Editorial Evidence Share Card Studio (Phase C.4):
 * - 3 visual themes (Obsidian, Crimson Seal, Editorial)
 * - Honest CoinGecko entry/expiry prints and real trajectory (never Math.sin)
 * - Real scannable QR code pointing to Solana Explorer Devnet transaction
 * - Unified "Data by CoinGecko API" attribution and non-financial-advice disclaimer
 */
export function ShareReceiptModal({
  visible,
  call,
  ticker,
  markPrice = null,
  trajectoryPoints,
  onClose,
  onOpenEvidence,
}: {
  visible: boolean
  call: StoredCall | null
  ticker?: string
  markPrice?: number | null
  trajectoryPoints?: number[]
  onClose: () => void
  onOpenEvidence?: (assetId: string) => void
}) {
  const [themeId, setThemeId] = useState<ShareCardThemeId>('edgar')
  const [sharing, setSharing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const cardRef = useRef<View>(null)

  const theme = shareCardThemes[themeId]
  const displayTicker = (ticker || call?.ticker || call?.asset || 'ASSET').toUpperCase()
  const delta = useMemo(() => (call ? computeCallDelta(call, markPrice) : null), [call, markPrice])
  const isMiss = call?.result === 'loss'
  const isPositive = call?.result === 'win' ? true : isMiss ? false : delta != null ? delta >= 0 : true
  const trajectory = useMemo(
    () => honestTrajectoryPoints(trajectoryPoints, call?.price ?? null, call?.resolvePrice ?? markPrice),
    [call?.price, call?.resolvePrice, markPrice, trajectoryPoints],
  )

  if (!call) return null

  const txUrl = explorerTx(call.tx)
  const deltaColor = isPositive ? theme.pnlUp : theme.pnlDown
  const outcomeLabel = call.result ? resultLabel(call.result).toUpperCase() : `SEALED ${call.horizon.toUpperCase()}`
  const exitShown = shownPrice(call.resolvePrice ?? markPrice)
  const deltaShown = delta != null ? signed(delta) : shownPrice(call.price)
  const stampColor = isMiss ? '#FF5266' : theme.accent
  const rangeMeta = call.side === 'range' && call.bandPct ? ` ${formatBandPct(call.bandPct)}` : ''

  async function handleShareImage() {
    if (!cardRef.current || sharing || !call) return
    setSharing(true)
    setError(null)
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    try {
      await new Promise((resolve) => setTimeout(resolve, 180))
      const uri = await captureRef(cardRef.current as never, { format: 'png', quality: 1, result: 'tmpfile' })
      if (!(await Sharing.isAvailableAsync())) {
        setError('Sharing is not available on this device.')
        return
      }
      await Sharing.shareAsync(uri, {
        dialogTitle: `Share MacroStrategy Evidence ($${displayTicker})`,
        mimeType: 'image/png',
      })
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not share card.')
    } finally {
      setSharing(false)
    }
  }

  function handlePostOnX() {
    if (!call) return
    const text = buildXShareText({
      call,
      ticker: displayTicker,
      markPrice,
      explorerUrl: txUrl,
    })
    void Linking.openURL(`https://x.com/intent/tweet?text=${encodeURIComponent(text)}`)
  }

  return (
    <Modal animationType="fade" onRequestClose={onClose} transparent visible={visible}>
      <View style={styles.backdrop}>
        <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
          <View style={styles.sheet}>
            {/* Top Controls: Theme Selector + Close */}
            <View style={styles.topBar}>
              <View style={styles.themeBar}>
                {(Object.values(shareCardThemes) as (typeof shareCardThemes)[ShareCardThemeId][]).map((t) => {
                  const active = themeId === t.id
                  return (
                    <Pressable
                      key={t.id}
                      onPress={() => setThemeId(t.id)}
                      style={[styles.themeChip, active ? styles.themeChipActive : null]}
                    >
                      <View style={[styles.swatch, { backgroundColor: t.swatch }]} />
                      <Text style={[styles.themeLabel, { color: active ? '#09090B' : 'rgba(255,255,255,0.78)' }]}>
                        {t.label}
                      </Text>
                    </Pressable>
                  )
                })}
              </View>

              <Pressable accessibilityLabel="Close share card" onPress={onClose} style={styles.closeBtn}>
                <MaterialIcons color="#FFFFFF" name="close" size={18} />
              </Pressable>
            </View>

            {/* CAPTUREABLE EVIDENCE CARD */}
            <View collapsable={false} ref={cardRef as never} style={[styles.card, { borderColor: theme.border }]}>
              <GradientBackdrop borderRadius={26} stops={[theme.bgStart, theme.bgMid, theme.bgEnd]} />
              <RadialGlow color={theme.accent} opacity={0.22} size={220} style={styles.cardFlare} />

              {/* 1. Masthead + Verdict Stamp */}
              <View style={[styles.cardHeader, { borderBottomColor: theme.hairline }]}>
                <View style={styles.cardBrandCol}>
                  <MacroBrandLockup
                    badgeBg={theme.brandBlockBg}
                    dark={!theme.isLight}
                    size="md"
                    subtitle="VERIFY THE NOISE · SEAL THE THESIS"
                    subtitleColor={theme.textMuted}
                    variant="stamp"
                  />
                </View>

                <View style={[styles.stampBox, { borderColor: stampColor }]}>
                  <Text style={[styles.stampText, { color: stampColor }]}>{outcomeLabel}</Text>
                </View>
              </View>

              {/* 2. Ticker + Directional Delta */}
              <View style={styles.heroBlock}>
                <View style={styles.tickerRow}>
                  <Text style={[styles.heroTicker, { color: theme.textPrimary }]}>${displayTicker}</Text>
                  <Text style={[styles.sideMeta, { color: theme.accent }]}>
                    {sideLabel(call.side).toUpperCase()}
                    {rangeMeta} · {call.horizon.toUpperCase()}
                  </Text>
                </View>
                <Text style={[styles.heroDelta, { color: deltaColor }]}>{deltaShown}</Text>
                {call.resolveProxy ? (
                  <Text style={[styles.proxyNote, { color: theme.textMuted }]}>
                    Expiry print is the tokenized Solana price (proxy, not the official NYSE quote).
                  </Text>
                ) : null}
              </View>

              {/* 3. Honest Trajectory (real prices or clean Sealed -> Expiry line) */}
              {trajectory ? (
                <View style={styles.waveWrap}>
                  <WaveSparklineSvg
                    baselineY
                    fillColor={deltaColor}
                    glowColor={deltaColor}
                    height={68}
                    points={trajectory}
                    strokeColor={deltaColor}
                  />
                </View>
              ) : null}

              {/* 4. Institutional Ledger Strip */}
              <View style={[styles.ledgerGrid, { borderBottomColor: theme.hairline, borderTopColor: theme.hairline }]}>
                <View style={styles.ledgerCell}>
                  <Text style={[styles.ledgerLabel, { color: theme.textMuted }]}>SEALED</Text>
                  <Text numberOfLines={1} style={[styles.ledgerVal, { color: theme.textPrimary }]}>
                    {shownPrice(call.price)}
                  </Text>
                </View>
                <View style={styles.ledgerCell}>
                  <Text style={[styles.ledgerLabel, { color: theme.textMuted }]}>
                    {call.result ? 'EXPIRY' : 'MARK'}
                  </Text>
                  <Text numberOfLines={1} style={[styles.ledgerVal, { color: theme.textPrimary }]}>
                    {exitShown}
                  </Text>
                </View>
                <View style={styles.ledgerCell}>
                  <Text style={[styles.ledgerLabel, { color: theme.textMuted }]}>CLUSTER</Text>
                  <Text numberOfLines={1} style={[styles.ledgerVal, { color: theme.textPrimary }]}>
                    DEVNET
                  </Text>
                </View>
              </View>

              {/* 5. Footer Proof + Attribution + Scannable Solana Explorer QR */}
              <View style={styles.cardFooter}>
                <View style={styles.footerTextCol}>
                  <Text style={[styles.footerHandle, { color: theme.textPrimary }]}>
                    {ellipsify(call.address, 4)} · MEMO {ellipsify(call.tx, 4)}
                  </Text>
                  <Text style={[styles.footerCg, { color: theme.textMuted }]}>
                    Data by CoinGecko API · {whenText(call.at)}
                  </Text>
                  <Text style={[styles.footerNote, { color: theme.textMuted }]}>
                    Not financial advice. Market data for informational verification only.
                  </Text>
                </View>

                <Pressable accessibilityLabel="Open on Solana Explorer" onPress={() => void Linking.openURL(txUrl)}>
                  <ExplorerQrSvg size={64} url={txUrl} />
                </Pressable>
              </View>
            </View>

            {error ? <Text style={styles.errorText}>{error}</Text> : null}

            {/* Action Buttons */}
            <View style={styles.actions}>
              <Pressable
                disabled={sharing}
                onPress={() => void handleShareImage()}
                style={({ pressed }) => [styles.primaryBtn, pressed ? styles.pressed : null]}
              >
                <MaterialIcons color="#FFFFFF" name="ios-share" size={18} />
                <Text style={styles.primaryBtnText}>{sharing ? 'Preparing PNG…' : 'Share PNG'}</Text>
              </Pressable>

              <Pressable
                onPress={handlePostOnX}
                style={({ pressed }) => [styles.xBtn, pressed ? styles.pressed : null]}
              >
                <MaterialIcons color="#09090B" name="open-in-new" size={17} />
                <Text style={styles.xBtnText}>Post on X</Text>
              </Pressable>
            </View>

            {onOpenEvidence ? (
              <Pressable
                onPress={() => {
                  onClose()
                  onOpenEvidence(call.asset)
                }}
                style={styles.recallBtn}
              >
                <Text style={styles.recallText}>Open ${displayTicker} Evidence →</Text>
              </Pressable>
            ) : null}
          </View>
        </ScrollView>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'row', gap: 10 },
  backdrop: {
    backgroundColor: 'rgba(0, 0, 0, 0.8)',
    flex: 1,
    justifyContent: 'center',
  },
  card: {
    borderCurve: 'continuous',
    borderRadius: 26,
    borderWidth: 1,
    boxShadow: '0 34px 90px rgba(0, 0, 0, 0.68)',
    gap: 14,
    overflow: 'hidden',
    padding: 20,
    position: 'relative',
  },
  cardBrandCol: { flex: 1 },
  cardFlare: { position: 'absolute', right: -60, top: -60 },
  cardFooter: { alignItems: 'center', flexDirection: 'row', gap: 12 },
  cardHeader: {
    alignItems: 'center',
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: 10,
    justifyContent: 'space-between',
    paddingBottom: 12,
  },
  closeBtn: {
    alignItems: 'center',
    backgroundColor: 'rgba(255,255,255,0.12)',
    borderColor: 'rgba(255,255,255,0.18)',
    borderRadius: 999,
    borderWidth: 1,
    height: 38,
    justifyContent: 'center',
    width: 38,
  },
  errorText: { color: '#FFB84D', fontFamily: fonts.body, fontSize: 12, textAlign: 'center' },
  footerCg: { fontFamily: fonts.monoBold, fontSize: 9.5, marginTop: 3 },
  footerHandle: { fontFamily: fonts.monoBold, fontSize: 10.5 },
  footerNote: { fontFamily: fonts.body, fontSize: 10, lineHeight: 13, marginTop: 2 },
  footerTextCol: { flex: 1 },
  heroBlock: { gap: 4 },
  heroDelta: {
    fontFamily: fonts.monoBold,
    fontSize: 42,
    fontVariant: ['tabular-nums'],
    letterSpacing: -1.4,
    lineHeight: 46,
  },
  heroTicker: { fontFamily: fonts.display, fontSize: 30, letterSpacing: -0.8, lineHeight: 34 },
  ledgerCell: { flex: 1, gap: 2 },
  ledgerGrid: {
    borderBottomWidth: 1,
    borderTopWidth: 1,
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 10,
  },
  ledgerLabel: { fontFamily: fonts.monoBold, fontSize: 9, letterSpacing: 0.8 },
  ledgerVal: { fontFamily: fonts.monoBold, fontSize: 12.5, fontVariant: ['tabular-nums'] },
  pressed: { opacity: 0.88, transform: [{ scale: 0.97 }] },
  primaryBtn: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    flex: 1.4,
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'center',
    paddingVertical: 13,
  },
  primaryBtnText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 13.5 },
  proxyNote: { fontFamily: fonts.body, fontSize: 11, lineHeight: 15, marginTop: 2 },
  qrBox: {
    backgroundColor: '#FFFFFF',
    borderRadius: 6,
    overflow: 'hidden',
    padding: 3,
  },
  recallBtn: { alignItems: 'center', paddingVertical: 6 },
  recallText: { color: 'rgba(255,255,255,0.78)', fontFamily: fonts.mono, fontSize: 11.5 },
  scrollContent: { flexGrow: 1, justifyContent: 'center', padding: 16 },
  sheet: { alignSelf: 'center', gap: 14, maxWidth: 410, width: '100%' },
  sideMeta: { fontFamily: fonts.monoBold, fontSize: 10.5, letterSpacing: 1.1 },
  stampBox: {
    borderRadius: 4,
    borderWidth: 2,
    paddingHorizontal: 8,
    paddingVertical: 3,
    transform: [{ rotate: '-4deg' }],
  },
  stampText: { fontFamily: fonts.monoBold, fontSize: 9.5, letterSpacing: 1.1 },
  swatch: { borderColor: 'rgba(0,0,0,0.2)', borderRadius: 999, borderWidth: 1, height: 10, width: 10 },
  themeBar: {
    backgroundColor: 'rgba(255,255,255,0.1)',
    borderColor: 'rgba(255,255,255,0.16)',
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 4,
    padding: 4,
  },
  themeChip: {
    alignItems: 'center',
    borderRadius: 999,
    flexDirection: 'row',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  themeChipActive: { backgroundColor: '#FFFFFF' },
  themeLabel: { fontFamily: fonts.monoBold, fontSize: 10.5 },
  tickerRow: { alignItems: 'baseline', flexDirection: 'row', justifyContent: 'space-between' },
  topBar: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  waveWrap: { height: 68, marginHorizontal: -20 },
  xBtn: {
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: radii.full,
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    justifyContent: 'center',
    paddingVertical: 13,
  },
  xBtnText: { color: '#09090B', fontFamily: fonts.labelBold, fontSize: 13.5 },
})
