import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import type { EngineV2Reading, TapeBody } from '@/lib/api-types'
import { EMPTY, usd } from '@/lib/format'
import { colors, fonts, radii } from '@/theme/theme'

function barGranularityLabel(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return EMPTY
  if (seconds < 3600) return `${Math.round(seconds / 60)}m bars`
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h bars`
  return `${Math.round(seconds / 86_400)}d bars`
}

function stateLabel(state: EngineV2Reading['state']): string {
  switch (state) {
    case 'triggered':
      return 'Triggered'
    case 'in_zone':
      return 'In POI Zone'
    case 'awaiting_retest':
      return 'Awaiting Retest'
    case 'displacement_confirmed':
      return 'Displacement / CHoCH'
    case 'liquidity_taken':
      return 'Liquidity Taken'
    case 'blocked':
      return 'Blocked (Guardrail)'
    default:
      return 'Idle'
  }
}

function killzoneLabel(kz: EngineV2Reading['liquidity']['killzone']): string {
  switch (kz) {
    case 'asia':
      return 'Asia'
    case 'london':
      return 'London'
    case 'ny_open':
      return 'NY Open'
    case 'ny_session':
      return 'NY Session'
    default:
      return 'Off-Hours'
  }
}

function schematicLabel(s: NonNullable<EngineV2Reading['wyckoff']>['schematic']): string {
  switch (s) {
    case 'accumulation':
      return 'Accumulation'
    case 'distribution':
      return 'Distribution'
    case 're_accumulation':
      return 'Re-Accumulation'
    case 're_distribution':
      return 'Re-Distribution'
  }
}

/**
 * Educational & Live Transparency Modal explaining how MacroStrategy combines
 * Smart Money Concepts (SMC) + Wyckoff into one deterministic AMD sequence,
 * why it targets intraday top-down horizons, and the exact data-honesty guardrails.
 */
export function ScreenerUiModelModal({
  visible,
  tape,
  onClose,
}: {
  visible: boolean
  tape?: TapeBody | null
  onClose: () => void
}) {
  const v2 = tape?.engineV2 ?? null
  const isProxyGranularity =
    tape?.barSeconds != null && tape?.step != null && Math.abs(tape.barSeconds - tape.step) > 60
  const volumeUnavailable = tape?.volumeQuality === 'unavailable'

  return (
    <Modal animationType="fade" onRequestClose={onClose} transparent visible={visible}>
      <Pressable onPress={onClose} style={styles.backdrop}>
        <Pressable onPress={() => {}} style={styles.sheet}>
          <View style={styles.header}>
            <View style={styles.headerText}>
              <Text style={styles.kicker}>DETERMINISTIC ACCURACY MODEL</Text>
              <Text style={styles.title}>SMC + Wyckoff (Unified AMD)</Text>
            </View>
            <Pressable accessibilityLabel="Close model details" onPress={onClose} style={styles.closeBtn}>
              <MaterialIcons color={colors.onSurface} name="close" size={18} />
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
            {/* Section 1: Live Telemetry & V2 Gates for Current Tape */}
            {tape ? (
              <View style={styles.card}>
                <Text style={styles.sectionTitle}>Live Tape & Sequence Check</Text>
                <View style={styles.kvRow}>
                  <Text style={styles.kvLabel}>Candle granularity</Text>
                  <Text style={[styles.kvVal, isProxyGranularity ? styles.warnText : null]}>
                    {barGranularityLabel(tape.barSeconds ?? tape.step)}
                    {isProxyGranularity ? ` (requested ${tape.tf})` : ''}
                  </Text>
                </View>
                <View style={styles.kvRow}>
                  <Text style={styles.kvLabel}>Volume source</Text>
                  <Text style={[styles.kvVal, volumeUnavailable ? styles.warnText : null]}>
                    {volumeUnavailable ? 'Unavailable (rescaled)' : 'Per-bar volume'}
                  </Text>
                </View>
                {v2 ? (
                  <>
                    <View style={styles.kvRow}>
                      <Text style={styles.kvLabel}>AMD State / Grade</Text>
                      <Text style={styles.kvVal}>
                        {stateLabel(v2.state)} · Grade {v2.grade}
                      </Text>
                    </View>
                    <View style={styles.kvRow}>
                      <Text style={styles.kvLabel}>Session / HTF Bias</Text>
                      <Text style={styles.kvVal}>
                        {killzoneLabel(v2.liquidity.killzone)}
                        {v2.htfBias ? ` · ${v2.htfBias.tf} ${v2.htfBias.trend}` : ''}
                      </Text>
                    </View>
                    {v2.wyckoff ? (
                      <View style={styles.kvRow}>
                        <Text style={styles.kvLabel}>Wyckoff Range</Text>
                        <Text style={styles.kvVal}>
                          {schematicLabel(v2.wyckoff.schematic)} · Phase {v2.wyckoff.phase}
                          {v2.wyckoff.volumeConfirmed ? ' (vol ✓)' : ' (price-only)'}
                        </Text>
                      </View>
                    ) : null}
                    {v2.plan ? (
                      <View style={styles.kvRow}>
                        <Text style={styles.kvLabel}>Structural Plan</Text>
                        <Text style={styles.kvVal}>
                          TP1 {usd(v2.plan.tp1)} ({v2.plan.rr.toFixed(1)}R) · Stop {usd(v2.plan.stop)}
                        </Text>
                      </View>
                    ) : null}
                    <Text style={styles.narrative}>{v2.narrative}</Text>

                    {v2.gates.length > 0 ? (
                      <View style={styles.gateList}>
                        {v2.gates.map((gate) => (
                          <View key={gate.id} style={styles.gateRow}>
                            <MaterialIcons
                              color={gate.passed ? colors.success : colors.onSurfaceVariant}
                              name={gate.passed ? 'check-circle' : 'radio-button-unchecked'}
                              size={15}
                            />
                            <View style={styles.gateTextCol}>
                              <Text style={styles.gateLabel}>{gate.label}</Text>
                              <Text style={styles.gateDetail}>{gate.detail}</Text>
                            </View>
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : null}

            {/* Section 2: Why Both Wyckoff and SMC */}
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>Why SMC + Wyckoff Together?</Text>
              <Text style={styles.copy}>
                Neither methodology works in isolation. Both describe the same institutional cycle—building a position,
                sweeping resting stops, and repricing toward opposing liquidity—from two complementary lenses:
              </Text>
              <View style={styles.bulletBox}>
                <Text style={styles.bulletHead}>1. Wyckoff — Macro Context & Ranges</Text>
                <Text style={styles.copy}>
                  Identifies horizontal Accumulation and Distribution ranges, Phases A–E, Effort vs. Result (volume
                  against candle spread), Springs/UTADs, and Cause-to-Effect targets. Volume confirmation is only marked
                  active when real per-bar DEX volume exists.
                </Text>
              </View>
              <View style={styles.bulletBox}>
                <Text style={styles.bulletHead}>2. SMC — Precision Execution Structure</Text>
                <Text style={styles.copy}>
                  Maps causal fractal swings (zero look-ahead), Break of Structure (BOS) and Change of Character
                  (CHoCH), Liquidity Pools (EQH/EQL, PDH/PDL, Asia/London/NY ranges), Order Blocks & Fair Value Gaps
                  with fresh/tested/mitigated tracking, and Discount/Premium dealing ranges.
                </Text>
              </View>
              <View style={styles.bulletBox}>
                <Text style={styles.bulletHead}>3. Unified AMD Pipeline</Text>
                <Text style={styles.copy}>
                  Range & Liquidity → Manipulation Sweep (Spring/UTAD) → Displacement & CHoCH → Unmitigated POI Retest →
                  Opposing Liquidity Target (minimum R:R gate enforced).
                </Text>
              </View>
            </View>

            {/* Section 3: Intraday Top-Down Horizon & Guardrails */}
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>Intraday Focus & Data Honesty</Text>
              <Text style={styles.copy}>
                • Top-down intraday (15m–4h with 4h/1d bias), not 1–5m scalping: Solana DEX fees/slippage and mobile
                signing latency erode sub-minute scalps.
              </Text>
              <Text style={styles.copy}>
                • Strictly closed candles only—no intrabar repainting and no look-ahead swings.
              </Text>
              <Text style={styles.copy}>
                • Hard guardrails block thin pools (&lt;$10k reserve), wide off-hours RWA issuer divergence (≥2.5%), and
                weak Risk/Reward ratios.
              </Text>
              <Text style={styles.copy}>
                • Technical scores rank structural confluence; they are not win probabilities. True accuracy is measured
                by walk-forward out-of-sample backtests and verified on-chain track records with visible N.
              </Text>
            </View>

            <Text style={styles.disclaimer}>
              Deterministic market diagnostics · Data by CoinGecko API · Not financial advice.
            </Text>
          </ScrollView>

          <Pressable onPress={onClose} style={({ pressed }) => [styles.doneBtn, pressed ? styles.pressed : null]}>
            <Text style={styles.doneText}>Got it</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  )
}

const styles = StyleSheet.create({
  backdrop: {
    alignItems: 'center',
    backgroundColor: 'rgba(15, 23, 42, 0.56)',
    flex: 1,
    justifyContent: 'center',
    padding: 16,
  },
  body: {
    gap: 12,
    paddingBottom: 6,
  },
  bulletBox: {
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.sm,
    borderWidth: 1,
    gap: 3,
    padding: 10,
  },
  bulletHead: {
    color: colors.onSurface,
    fontFamily: fonts.displaySemi,
    fontSize: 12.5,
  },
  card: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: 7,
    padding: 12,
  },
  closeBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: 999,
    borderWidth: 1,
    height: 32,
    justifyContent: 'center',
    width: 32,
  },
  copy: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.body,
    fontSize: 12.5,
    lineHeight: 18,
  },
  disclaimer: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.mono,
    fontSize: 10.5,
    textAlign: 'center',
  },
  doneBtn: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    marginTop: 10,
    paddingVertical: 12,
  },
  doneText: {
    color: '#FFFFFF',
    fontFamily: fonts.displaySemi,
    fontSize: 14,
  },
  gateDetail: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.mono,
    fontSize: 10.5,
  },
  gateLabel: {
    color: colors.onSurface,
    fontFamily: fonts.body,
    fontSize: 12,
  },
  gateList: {
    borderTopColor: colors.hairline,
    borderTopWidth: 1,
    gap: 6,
    marginTop: 4,
    paddingTop: 8,
  },
  gateRow: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: 8,
  },
  gateTextCol: {
    flex: 1,
    gap: 1,
  },
  header: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  headerText: {
    flex: 1,
    gap: 2,
    paddingRight: 8,
  },
  kicker: {
    color: colors.primary,
    fontFamily: fonts.monoBold,
    fontSize: 10,
    letterSpacing: 0.9,
  },
  kvLabel: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.body,
    fontSize: 12,
  },
  kvRow: {
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'space-between',
  },
  kvVal: {
    color: colors.onSurface,
    flexShrink: 1,
    fontFamily: fonts.monoBold,
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
    textAlign: 'right',
  },
  narrative: {
    color: colors.primary,
    fontFamily: fonts.body,
    fontSize: 12,
    lineHeight: 17,
    marginTop: 2,
  },
  pressed: { opacity: 0.85 },
  sectionTitle: {
    color: colors.onSurface,
    fontFamily: fonts.displaySemi,
    fontSize: 14,
  },
  sheet: {
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.lg,
    borderWidth: 1,
    maxHeight: '86%',
    padding: 16,
    width: '100%',
  },
  title: {
    color: colors.onSurface,
    fontFamily: fonts.display,
    fontSize: 18,
  },
  warnText: {
    color: colors.warning,
  },
})
