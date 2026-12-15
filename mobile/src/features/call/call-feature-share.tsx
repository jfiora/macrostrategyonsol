import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useState } from 'react'
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native'

import { SheenSweep } from '@/features/design/ui/macro-brand-lockup'
import { ShareReceiptModal } from '@/features/design/ui/share-receipt-modal'
import { ellipsify } from '@/features/wallet/util/ellipsify'
import { resultLabel, shownPrice, sideLabel, whenText, type StoredCall } from '@/lib/call'
import { evidenceLines } from '@/lib/track'
import { explorerTx } from '@/lib/verify'
import { colors, fonts, radii } from '@/theme/theme'
import { VerdictStamp } from './call-feature-stamp'

function Line({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.gridCol}>
      <Text style={styles.gridLabel}>{label}</Text>
      <Text numberOfLines={1} selectable style={styles.gridValue}>
        {value}
      </Text>
    </View>
  )
}

export function ResolvedCall({ call }: { call: StoredCall }) {
  const [showStudio, setShowStudio] = useState(false)
  const lines = evidenceLines(call)
  if (!call.result || !lines) return null

  return (
    <View style={styles.block}>
      <View style={styles.card}>
        <SheenSweep />
        <View style={styles.top}>
          <View>
            <Text style={styles.kicker}>MACROSTRATEGY · VERIFIED THESIS</Text>
            <Text style={styles.asset}>
              ${(call.ticker || call.asset).toUpperCase()} · {sideLabel(call.side)}
            </Text>
          </View>
          <VerdictStamp result={call.result} />
        </View>

        <View style={styles.grid}>
          <Line label="SEALED" value={shownPrice(call.price)} />
          <Line label={call.resolveProxy ? 'SOLANA PROXY' : 'EXPIRY'} value={shownPrice(call.resolvePrice)} />
          <Line label="OUTCOME" value={resultLabel(call.result).toUpperCase()} />
        </View>

        <Pressable onPress={() => void Linking.openURL(explorerTx(call.tx))} style={styles.memoRow}>
          <Text style={styles.memoText}>Memo {ellipsify(call.tx, 5)} ↗</Text>
          <Text style={styles.whenText}>{whenText(call.at)}</Text>
        </Pressable>

        <Text style={styles.brand}>
          {lines[5]} · {lines[6]}
        </Text>
      </View>

      <Pressable
        accessibilityRole="button"
        onPress={() => setShowStudio(true)}
        style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
      >
        <MaterialIcons color="#FFFFFF" name="ios-share" size={18} />
        <Text style={styles.buttonLabel}>Share Proof</Text>
      </Pressable>

      <ShareReceiptModal
        call={call}
        onClose={() => setShowStudio(false)}
        ticker={call.ticker}
        visible={showStudio}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  asset: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 19, marginTop: 2 },
  block: { gap: 10 },
  brand: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10 },
  button: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    boxShadow: '0 6px 16px rgba(147, 0, 25, 0.22)',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'center',
    paddingVertical: 12,
  },
  buttonLabel: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 14 },
  card: {
    backgroundColor: 'rgba(255, 255, 255, 0.94)',
    borderColor: 'rgba(184, 29, 43, 0.35)',
    borderCurve: 'continuous',
    borderRadius: radii.lg,
    borderWidth: 2,
    boxShadow: '0 14px 40px rgba(147, 0, 25, 0.12)',
    gap: 12,
    overflow: 'hidden',
    padding: 16,
  },
  grid: {
    backgroundColor: colors.surfaceContainerLow,
    borderRadius: radii.base,
    flexDirection: 'row',
    gap: 8,
    padding: 11,
  },
  gridCol: { flex: 1, gap: 2 },
  gridLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 9.5 },
  gridValue: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 12.5, fontVariant: ['tabular-nums'] },
  kicker: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 1 },
  memoRow: { flexDirection: 'row', justifyContent: 'space-between' },
  memoText: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 11 },
  pressed: { opacity: 0.9, transform: [{ scale: 0.97 }] },
  top: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  whenText: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
})
