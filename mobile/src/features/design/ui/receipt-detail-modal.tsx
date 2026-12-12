import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { Linking, Modal, Pressable, StyleSheet, Text, View } from 'react-native'

import { ellipsify } from '@/features/wallet/util/ellipsify'
import { resultLabel, shownPrice, sideLabel, whenText, type StoredCall } from '@/lib/call'
import { EMPTY, signed } from '@/lib/format'
import { explorerTx } from '@/lib/verify'
import { colors, fonts, radii } from '@/theme/theme'
import { SheenSweep, WaxSealBadge } from './macro-brand-lockup'

/**
 * Sealed Thesis Inspector Modal:
 * Verdict stamp, 3-column SEALED / EXPIRY / DELTA grid (down uses tertiary, never crimson),
 * Solana Devnet Memo proof box, and Share Proof / Open Evidence actions.
 */
export function ReceiptDetailModal({
  visible,
  call,
  ticker,
  markPrice = null,
  onClose,
  onShareCard,
  onOpenEvidence,
}: {
  visible: boolean
  call: StoredCall | null
  ticker?: string
  markPrice?: number | null
  onClose: () => void
  onShareCard: (call: StoredCall) => void
  onOpenEvidence?: (assetId: string) => void
}) {
  if (!call) return null

  const exit = call.resolvePrice ?? markPrice
  const delta =
    call.price && call.price > 0 && exit && exit > 0
      ? call.side === 'long'
        ? ((exit - call.price) / call.price) * 100
        : call.side === 'short'
          ? -((exit - call.price) / call.price) * 100
          : -Math.abs(((exit - call.price) / call.price) * 100)
      : null

  const stampTone =
    call.result === 'loss' ? 'miss' : call.result === 'flat' ? 'flat' : call.result === 'win' ? 'success' : 'crimson'
  const badgeText = call.result ? resultLabel(call.result).toUpperCase() : 'OPEN THESIS'
  const displayTicker = (ticker || call.asset).toUpperCase()

  return (
    <Modal animationType="fade" onRequestClose={onClose} transparent visible={visible}>
      <Pressable onPress={onClose} style={styles.backdrop}>
        <Pressable onPress={() => {}} style={styles.card}>
          <SheenSweep />

          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <Text style={styles.handle}>{ellipsify(call.address, 4)} · Verified Onchain</Text>
              <Text style={styles.title}>
                ${displayTicker} · {sideLabel(call.side)}
              </Text>
            </View>
            <WaxSealBadge label={badgeText} tone={stampTone} />
          </View>

          <View style={styles.grid}>
            <View style={styles.gridCol}>
              <Text style={styles.gridLabel}>SEALED</Text>
              <Text selectable style={styles.gridValue}>
                {shownPrice(call.price)}
              </Text>
            </View>
            <View style={styles.gridCol}>
              <Text style={styles.gridLabel}>{call.result ? 'EXPIRY' : 'MARK'}</Text>
              <Text selectable style={styles.gridValue}>
                {shownPrice(exit)}
              </Text>
            </View>
            <View style={[styles.gridCol, styles.alignEnd]}>
              <Text style={styles.gridLabel}>DELTA</Text>
              <Text
                selectable
                style={[
                  styles.gridValue,
                  {
                    color: delta == null ? colors.onSurfaceVariant : delta >= 0 ? colors.success : colors.primary,
                  },
                ]}
              >
                {delta != null ? signed(delta) : EMPTY}
              </Text>
            </View>
          </View>

          {/* Solana Devnet Memo Proof */}
          <Pressable onPress={() => void Linking.openURL(explorerTx(call.tx))} style={styles.proofBox}>
            <View style={styles.proofTop}>
              <Text style={styles.proofKicker}>SOLANA DEVNET MEMO</Text>
              <Text style={styles.proofVerified}>VERIFIED ✓</Text>
            </View>
            <Text selectable style={styles.txHash}>
              {call.tx}
            </Text>
            <Text style={styles.proofSub}>
              {whenText(call.at)} · {call.resolveProxy ? 'Tokenized Solana proxy print' : 'Data by CoinGecko API'}
            </Text>
          </Pressable>

          <Text style={styles.disclaimer}>Data by CoinGecko API · Paper thesis · Not financial advice.</Text>

          <View style={styles.footer}>
            <Pressable
              onPress={() => {
                onClose()
                onShareCard(call)
              }}
              style={({ pressed }) => [styles.primaryBtn, pressed ? styles.pressed : null]}
            >
              <MaterialIcons color="#FFFFFF" name="ios-share" size={18} />
              <Text style={styles.primaryText}>Share Proof</Text>
            </Pressable>

            {onOpenEvidence ? (
              <Pressable
                onPress={() => {
                  onClose()
                  onOpenEvidence(call.asset)
                }}
                style={({ pressed }) => [styles.secondaryBtn, pressed ? styles.pressed : null]}
              >
                <Text style={styles.secondaryText}>Read</Text>
              </Pressable>
            ) : null}
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  )
}

const styles = StyleSheet.create({
  alignEnd: { alignItems: 'flex-end' },
  backdrop: {
    alignItems: 'center',
    backgroundColor: 'rgba(39, 24, 23, 0.42)',
    flex: 1,
    justifyContent: 'center',
    padding: 16,
  },
  card: {
    backgroundColor: 'rgba(255, 255, 255, 0.97)',
    borderColor: 'rgba(184, 29, 43, 0.35)',
    borderCurve: 'continuous',
    borderRadius: radii.lg,
    borderWidth: 2,
    boxShadow: '0 20px 50px rgba(147, 0, 25, 0.2)',
    gap: 14,
    maxWidth: 380,
    overflow: 'hidden',
    padding: 20,
    width: '100%',
  },
  disclaimer: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10, textAlign: 'center' },
  footer: {
    borderTopColor: colors.hairline,
    borderTopWidth: 1,
    flexDirection: 'row',
    gap: 10,
    paddingTop: 12,
  },
  grid: {
    backgroundColor: colors.surfaceContainerLow,
    borderRadius: radii.base,
    flexDirection: 'row',
    gap: 8,
    padding: 12,
  },
  gridCol: { flex: 1, gap: 2 },
  gridLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10 },
  gridValue: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 13.5, fontVariant: ['tabular-nums'] },
  handle: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  header: { alignItems: 'center', flexDirection: 'row', gap: 10, justifyContent: 'space-between' },
  headerLeft: { flex: 1 },
  pressed: { opacity: 0.88, transform: [{ scale: 0.97 }] },
  primaryBtn: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    boxShadow: '0 6px 16px rgba(147, 0, 25, 0.22)',
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    justifyContent: 'center',
    paddingVertical: 11,
  },
  primaryText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 13.5 },
  proofBox: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.base,
    borderWidth: 1,
    gap: 4,
    padding: 12,
  },
  proofKicker: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 10.5 },
  proofSub: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10 },
  proofTop: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  proofVerified: { color: colors.success, fontFamily: fonts.monoBold, fontSize: 10.5 },
  secondaryBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  secondaryText: { color: colors.onSurface, fontFamily: fonts.labelBold, fontSize: 13 },
  title: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 19, marginTop: 2 },
  txHash: { color: colors.onSurface, fontFamily: fonts.mono, fontSize: 10.5 },
})
