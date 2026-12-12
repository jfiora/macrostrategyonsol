import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { SmcChartSvg } from '@/features/design/ui/sparkline-svg'
import type { Paint, TapeTimeframe } from '@/lib/api-types'
import { usd } from '@/lib/format'
import { shadowPctText, type ShadowHorizon } from '@/lib/shadow'
import type { Stance } from '@/lib/verdict'
import { colors, fonts, radii } from '@/theme/theme'

import { ScreenerUiBadge } from './screener-ui-badge'
import { ScreenerUiLoading } from './screener-ui-state'

const TFS: TapeTimeframe[] = ['15m', '1h', '4h', '1d']

export function ScreenerUiChartModal({
  visible,
  onClose,
  ticker,
  stance,
  tf,
  onTf,
  horizons,
  points,
  candleTimes,
  paint,
  entry,
  level,
  target,
  targetFromShadow,
  rr,
  atr,
  atrScaled,
  narrative,
  loading,
  error,
  fallback,
}: {
  visible: boolean
  onClose: () => void
  ticker: string
  stance: Stance
  tf: TapeTimeframe
  onTf: (next: TapeTimeframe) => void
  horizons: ShadowHorizon[] | null
  points: number[]
  candleTimes: number[]
  paint?: Paint | null
  entry: number | null
  level: number | null
  target: number | null
  targetFromShadow: boolean
  rr: number | null
  atr: number | null
  atrScaled: boolean
  narrative: string | null
  loading: boolean
  error: string | null
  fallback: boolean
}) {
  const insets = useSafeAreaInsets()
  const active = horizons?.find((item) => item.tf === tf) ?? null
  const last = points.length > 0 ? points[points.length - 1] : null
  const anchor = last ?? active?.price ?? null
  const up = anchor != null && active ? anchor + active.up : null
  const down = anchor != null && active ? Math.max(anchor * 0.01, anchor - active.down) : null

  return (
    <Modal animationType="fade" onRequestClose={onClose} transparent visible={visible}>
      <View style={[styles.screen, { paddingTop: insets.top + 8, paddingBottom: insets.bottom + 12 }]}>
        <View style={styles.header}>
          <View style={styles.headerText}>
            <Text style={styles.kicker}>SHADOW</Text>
            <View style={styles.titleRow}>
              <Text style={styles.title}>${ticker}</Text>
              <ScreenerUiBadge stance={stance} />
            </View>
          </View>
          <Pressable accessibilityLabel="Close chart" onPress={onClose} style={styles.closeBtn}>
            <MaterialIcons color={colors.onSurface} name="close" size={18} />
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
          <View style={styles.tfRow}>
            {TFS.map((item) => {
              const on = tf === item
              const pct = shadowPctText(horizons?.find((horizon) => horizon.tf === item)?.pct ?? 0)
              return (
                <Pressable
                  accessibilityLabel={pct ? `${item} range ${pct}` : item}
                  key={item}
                  onPress={() => onTf(item)}
                  style={[styles.tfChip, on ? styles.tfOn : styles.tfOff]}
                >
                  <Text style={[styles.tfLabel, on ? styles.tfLabelOn : null]}>{item}</Text>
                  {pct ? <Text style={[styles.tfPct, on ? styles.tfLabelOn : null]}>{pct}</Text> : null}
                </Pressable>
              )
            })}
          </View>

          <View style={styles.chartCard}>
            {points.length >= 2 && anchor != null ? (
              <SmcChartSvg
                candleTimes={candleTimes}
                entry={entry}
                level={level}
                paint={paint}
                points={points}
                shadow={
                  active
                    ? {
                        down: active.down,
                        horizon: tf,
                        label: shadowPctText(active.pct),
                        price: anchor,
                        side: stance === 'BULLISH' ? 'long' : stance === 'BEARISH' ? 'short' : null,
                        up: active.up,
                      }
                    : null
                }
              />
            ) : loading ? (
              <ScreenerUiLoading label={`Reading ${tf} tape…`} />
            ) : (
              <Text style={styles.note}>{error ?? `No ${tf} candle series.`}</Text>
            )}
          </View>

          {active && anchor != null ? (
            <View style={styles.rangeRow}>
              <RangeTile label="Upper" tone="up" value={usd(up)} />
              <RangeTile label="Last" tone="mid" value={usd(anchor)} />
              <RangeTile label="Lower" tone="down" value={usd(down)} />
            </View>
          ) : null}

          <Text style={styles.note}>{shadowNote(tf, fallback, targetFromShadow, atrScaled)}</Text>

          <View style={styles.detailCard}>
            <Text style={styles.detailTitle}>Expected</Text>
            {narrative ? <Text style={styles.narrative}>{narrative}</Text> : null}
            <DetailLine label="Entry" value={usd(entry)} />
            <DetailLine label="Invalidation" value={usd(level)} />
            <DetailLine label={targetFromShadow ? 'Target · 1σ' : 'Target'} value={usd(target)} />
            <DetailLine label="Reward / Risk" value={rr != null && Number.isFinite(rr) ? `${rr.toFixed(2)}R` : '—'} />
            <DetailLine label={atrScaled ? `ATR (14) · ${tf}` : 'ATR (14)'} value={usd(atr)} />
          </View>
        </ScrollView>
      </View>
    </Modal>
  )
}

function shadowNote(tf: string, fallback: boolean, targetFromShadow: boolean, atrScaled: boolean) {
  const head = fallback
    ? `${tf} tape unavailable. The fan is the ±1σ move, scaled from the 1d path.`
    : 'The fan is the ±1σ move from the last 20 closed bars.'
  const target = targetFromShadow ? ' Target is that edge.' : ''
  const atr = atrScaled ? ` ATR is the 14-bar range scaled to ${tf}.` : ''
  return `${head}${target}${atr} Not a forecast.`
}

function RangeTile({ label, value, tone }: { label: string; value: string; tone: 'up' | 'mid' | 'down' }) {
  const color = tone === 'up' ? colors.success : tone === 'down' ? colors.tertiary : colors.onSurface
  return (
    <View style={styles.rangeTile}>
      <Text style={styles.rangeLabel}>{label}</Text>
      <Text style={[styles.rangeValue, { color }]}>{value}</Text>
    </View>
  )
}

function DetailLine({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.detailLine}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text selectable style={styles.detailValue}>
        {value}
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  body: { gap: 14, paddingBottom: 12 },
  chartCard: {
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.md,
    borderWidth: 1,
    padding: 10,
  },
  closeBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: 999,
    borderWidth: 1,
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  detailCard: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: 8,
    padding: 14,
  },
  detailLabel: { color: colors.onSurfaceVariant, flex: 1, fontFamily: fonts.body, fontSize: 13 },
  detailLine: { flexDirection: 'row', gap: 12, justifyContent: 'space-between' },
  detailTitle: { color: colors.onSurface, fontFamily: fonts.displaySemi, fontSize: 15 },
  detailValue: {
    color: colors.onSurface,
    fontFamily: fonts.monoBold,
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  header: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginBottom: 12 },
  headerText: { flex: 1, gap: 4 },
  kicker: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 0.8 },
  narrative: { color: colors.onSurface, fontFamily: fonts.body, fontSize: 13, lineHeight: 18 },
  note: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12, lineHeight: 17 },
  rangeLabel: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.monoBold,
    fontSize: 10,
    letterSpacing: 0.4,
  },
  rangeRow: { flexDirection: 'row', gap: 8 },
  rangeTile: {
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.base,
    borderWidth: 1,
    flex: 1,
    gap: 3,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  rangeValue: { fontFamily: fonts.monoBold, fontSize: 13, fontVariant: ['tabular-nums'] },
  screen: { backgroundColor: colors.background, flex: 1, paddingHorizontal: 16 },
  tfChip: { alignItems: 'center', borderRadius: radii.full, borderWidth: 1, flex: 1, paddingVertical: 7 },
  tfLabel: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 12 },
  tfLabelOn: { color: '#FFFFFF' },
  tfOff: { backgroundColor: colors.surfaceContainerLow, borderColor: colors.hairline },
  tfOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  tfPct: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 9, marginTop: 1 },
  tfRow: { flexDirection: 'row', gap: 6 },
  title: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 22 },
  titleRow: { alignItems: 'center', flexDirection: 'row', gap: 8 },
})
