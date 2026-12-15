import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import type { Address } from '@solana/kit'
import { useMobileWallet } from '@wallet-ui/react-native-kit'
import * as Haptics from 'expo-haptics'
import * as Notifications from 'expo-notifications'
import { useEffect, useMemo, useState, useSyncExternalStore, type ComponentProps } from 'react'
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native'

import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { ChairmanFlame } from '@/features/design/ui/chairman-flame'
import { DaylightCard, SheenSweep, WaxSealBadge } from '@/features/design/ui/macro-brand-lockup'
import { ShareReceiptModal } from '@/features/design/ui/share-receipt-modal'
import { useGetBalance } from '@/features/wallet/data-access/use-get-balance'
import { DevnetFaucetButton } from '@/features/wallet/ui/devnet-faucet-button'
import { ellipsify } from '@/features/wallet/util/ellipsify'
import { executeWalletSignAndSendTransaction } from '@/features/wallet/util/execute-wallet-sign-and-send-transaction'
import { formatError } from '@/features/wallet/util/format-error'
import type { TapeTimeframe } from '@/lib/api-types'
import {
  AUTH_TTL_SEC,
  HORIZONS,
  buildXShareText,
  computeRangeBandPct,
  createLocalCall,
  draftCall,
  formatBandPct,
  hasSealablePrice,
  isDevnetRpc,
  memoV2ForTerms,
  nowMs,
  randomNonce,
  resolutionRuleText,
  shownPrice,
  sideLabel,
  tfToHorizon,
  waitForConfirmation,
  whenText,
  type CallHorizon,
  type CallSide,
  type SealableSide,
  type StoredCall,
} from '@/lib/call'
import { explorerTx } from '@/lib/verify'
import { colors, fonts, radii } from '@/theme/theme'
import { ResolvedCall } from './call-feature-share'
import {
  listLocalCalls,
  localCallsSnapshot,
  resolveExpiredLocalCalls,
  saveLocalCall,
  subscribeLocalCalls,
} from './data-access/local-calls-store'

type IconName = ComponentProps<typeof MaterialIcons>['name']

const MIN_LAMPORTS_FOR_MEMO = 10_000n

const SIDES: {
  side: SealableSide
  title: string
  icon: IconName
  activeBg: string
  activeBorder: string
  activeText: string
}[] = [
  {
    side: 'long',
    title: 'Long',
    icon: 'trending-up',
    activeBg: colors.successContainer,
    activeBorder: colors.success,
    activeText: colors.onSuccessContainer,
  },
  {
    side: 'range',
    title: 'Wait',
    icon: 'drag-handle',
    activeBg: colors.warningContainer,
    activeBorder: colors.warning,
    activeText: colors.onWarningContainer,
  },
  {
    side: 'short',
    title: 'Short',
    icon: 'trending-down',
    activeBg: colors.errorContainer,
    activeBorder: colors.primary,
    activeText: colors.primary,
  },
]

type Step = 'idle' | 'memo' | 'confirm'

const STEP_TEXT: Record<Exclude<Step, 'idle'>, string> = {
  memo: 'Approve Memo in your wallet…',
  confirm: 'Confirming on Solana devnet…',
}

function actionSideName(side: SealableSide): string {
  if (side === 'long') return 'Long'
  if (side === 'short') return 'Short'
  return 'Wait'
}

async function scheduleLocalExpiryReminder(call: StoredCall, displayTicker: string) {
  try {
    const expiresMs = Date.parse(call.expiresAt)
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now() + 5_000) return
    const perm = await Notifications.getPermissionsAsync()
    if (perm.status !== 'granted') return
    await Notifications.scheduleNotificationAsync({
      content: {
        title: `MacroStrategy · $${displayTicker} thesis expired`,
        body: `Your ${call.horizon} ${sideLabel(call.side)} call reached expiry. Open Calls to check the CoinGecko print.`,
        data: { asset: call.asset, callId: call.id },
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: new Date(expiresMs),
      },
    })
  } catch {
    // Local notification scheduling is a best-effort fallback; never block sealing.
  }
}

function LowBalanceNotice({ address }: { address: Address }) {
  const balance = useGetBalance(address)
  const lamports = balance.data?.value
  if (lamports === undefined || lamports >= MIN_LAMPORTS_FOR_MEMO) return null
  return (
    <View style={styles.faucetBox}>
      <Text style={styles.faucetText}>
        Devnet balance is {(Number(lamports) / 1_000_000_000).toFixed(4)} SOL. Request free devnet SOL to cover the Memo
        fee.
      </Text>
      <DevnetFaucetButton address={String(address)} compact />
    </View>
  )
}

function OpenCall({
  call,
  ticker,
  markPrice,
  onShareCard,
}: {
  call: StoredCall
  ticker?: string
  markPrice: number | null
  onShareCard: (c: StoredCall) => void
}) {
  const bandSuffix = call.side === 'range' && call.bandPct ? ` ${formatBandPct(call.bandPct)}` : ''
  const txUrl = explorerTx(call.tx)

  function handleQuickPostX() {
    const text = buildXShareText({ call, ticker, markPrice, explorerUrl: txUrl })
    void Linking.openURL(`https://x.com/intent/tweet?text=${encodeURIComponent(text)}`)
  }

  return (
    <View style={styles.openBox}>
      <View style={styles.openHeader}>
        <View style={styles.liveRow}>
          <View style={styles.liveDot} />
          <Text style={styles.openTitle}>SEALED ON SOLANA</Text>
        </View>
        <WaxSealBadge label={`OPEN ${call.horizon.toUpperCase()}`} tone="crimson" />
      </View>

      <View style={styles.openGrid}>
        <View style={styles.openCol}>
          <Text style={styles.openLabel}>STANCE</Text>
          <Text style={styles.openValue}>
            {sideLabel(call.side)}
            {bandSuffix}
          </Text>
        </View>
        <View style={styles.openCol}>
          <Text style={styles.openLabel}>SEALED</Text>
          <Text style={styles.openValue}>{shownPrice(call.price)}</Text>
        </View>
        <View style={styles.openCol}>
          <Text style={styles.openLabel}>MEMO</Text>
          <Text style={styles.openValue}>{ellipsify(call.tx, 4)}</Text>
        </View>
      </View>

      <View style={styles.openActions}>
        <Pressable onPress={() => onShareCard(call)} style={({ pressed }) => [styles.shareBtn, pressed && styles.pressed]}>
          <MaterialIcons color="#FFFFFF" name="ios-share" size={16} />
          <Text style={styles.shareBtnText}>Share Card</Text>
        </Pressable>
        <Pressable onPress={handleQuickPostX} style={({ pressed }) => [styles.xQuickBtn, pressed && styles.pressed]}>
          <MaterialIcons color={colors.onSurface} name="open-in-new" size={15} />
          <Text style={styles.xQuickBtnText}>Post on X</Text>
        </Pressable>
      </View>

      <Pressable onPress={() => void Linking.openURL(txUrl)}>
        <Text selectable style={styles.explorerLink}>
          {txUrl}
        </Text>
      </Pressable>
      <Text style={styles.openMeta}>
        Expires {whenText(call.expiresAt)} · Paper call on Solana Devnet. Wallet only pays the devnet memo fee.
      </Text>
    </View>
  )
}

export function CallFeatureTake({
  assetId,
  ticker,
  price,
  atr = null,
  selectedTf,
  trajectoryPoints,
  note,
  rwa,
  engine,
  highRiskWarning = null,
}: {
  assetId: string
  ticker?: string
  price: number | null
  atr?: number | null
  selectedTf?: TapeTimeframe
  trajectoryPoints?: number[]
  note: string
  rwa: boolean
  engine: CallSide
  highRiskWarning?: string | null
}) {
  const wallet = useMobileWallet()
  const { client, cluster } = useAppCluster()
  const account = wallet.account
  const address = account ? String(account.address) : ''
  const initialSide: SealableSide = engine === 'long' || engine === 'short' ? engine : 'range'

  const [selectedSide, setSelectedSide] = useState<SealableSide>(initialSide)
  const [customHorizon, setCustomHorizon] = useState<{ tf?: TapeTimeframe; value: CallHorizon } | null>(null)
  const [step, setStep] = useState<Step>('idle')
  const [error, setError] = useState<string | null>(null)
  const [shareCall, setShareCall] = useState<StoredCall | null>(null)

  const horizon: CallHorizon =
    customHorizon && customHorizon.tf === selectedTf
      ? customHorizon.value
      : selectedTf
        ? tfToHorizon(selectedTf)
        : '1h'

  // Auto-resolve any expired call on this asset using the live CoinGecko price.
  useEffect(() => {
    if (!address || !hasSealablePrice(price)) return
    const map = new Map<string, number>([[assetId, price]])
    resolveExpiredLocalCalls(address, map)
  }, [address, assetId, price])

  const callsVersion = useSyncExternalStore(subscribeLocalCalls, localCallsSnapshot, localCallsSnapshot)

  const assetCalls = useMemo(() => {
    if (!address || callsVersion < 0) return []
    return listLocalCalls(address).filter((c) => c.asset === assetId)
  }, [address, assetId, callsVersion])

  const devnet = cluster.id === 'solana:devnet' && isDevnetRpc(cluster.url)
  const sealable = assetId.length > 0 && assetId.length <= 80 && hasSealablePrice(price)
  const bandPct = useMemo(() => computeRangeBandPct(price, atr, horizon), [atr, horizon, price])

  const latestCall = assetCalls[0] ?? null
  const priorCount = Math.max(0, assetCalls.length - 1)

  const engineNormalized: SealableSide | 'wait' = engine === 'wait' ? 'range' : engine
  const backingEngine = selectedSide === engineNormalized
  const stanceModeText =
    engine === 'wait'
      ? `Engine stance: Wait · Your call: ${actionSideName(selectedSide)}`
      : backingEngine
        ? `Aligned with Engine (${sideLabel(engine)})`
        : `Contrarian vs Engine (${sideLabel(engine)} → ${actionSideName(selectedSide)})`

  const rulePreview = resolutionRuleText({
    side: selectedSide,
    horizon,
    price,
    bandPct,
  })

  async function take(side: SealableSide) {
    if (!account || !devnet || step !== 'idle') return
    const terms = draftCall({
      asset: assetId,
      side,
      price,
      nowMs: nowMs(),
      horizon,
      bandPct: side === 'range' ? bandPct : undefined,
    })
    if (!terms) {
      setError('No CoinGecko price, so this call cannot be sealed.')
      return
    }
    setError(null)
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
    try {
      setStep('memo')
      const nonce = randomNonce()
      const exp = Math.floor(nowMs() / 1000) + AUTH_TTL_SEC
      const kind = rwa ? 'rwa' : 'crypto'
      const memo = await memoV2ForTerms(terms, { nonce, exp, kind, engine })
      // Single MWA wallet signature: legacy Memo v2 signed in wallet and broadcast directly to Devnet RPC.
      const tx = await executeWalletSignAndSendTransaction({
        account,
        client,
        text: memo,
        signTransactions: wallet.signTransactions,
        signAndSendTransactions: wallet.signAndSendTransactions,
      })
      setStep('confirm')
      await waitForConfirmation({ rpcUrl: cluster.url, signature: tx })
      const created = createLocalCall({
        id: nonce,
        address: String(account.address),
        terms,
        ticker: ticker || assetId,
        tx,
        memo,
        kind,
      })
      saveLocalCall(created)
      void scheduleLocalExpiryReminder(created, (ticker || assetId).toUpperCase())
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      // Open Share Card Studio immediately so the user can post directly to X.
      setShareCall(created)
    } catch (err) {
      setError(formatError(err))
    } finally {
      setStep('idle')
    }
  }

  return (
    <DaylightCard crimsonBorder style={styles.card}>
      <SheenSweep />

      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <ChairmanFlame size="md" variant="stamp" />
          <View>
            <Text style={styles.title}>Seal Onchain Call</Text>
            <Text style={styles.subtitle}>1-Tap MWA Memo · Solana Devnet · {horizon}</Text>
          </View>
        </View>
        <View style={styles.pricePill}>
          <Text style={styles.pricePillText}>{shownPrice(price)}</Text>
        </View>
      </View>

      <Text style={styles.note}>{note}</Text>

      {highRiskWarning ? (
        <View style={styles.highRiskBox}>
          <MaterialIcons color={colors.primary} name="warning" size={16} />
          <Text style={styles.highRiskText}>{highRiskWarning}</Text>
        </View>
      ) : null}

      {latestCall?.result ? <ResolvedCall call={latestCall} /> : null}
      {latestCall && !latestCall.result ? (
        <OpenCall call={latestCall} markPrice={price} onShareCard={setShareCall} ticker={ticker} />
      ) : null}
      {priorCount > 0 ? (
        <Text style={styles.historyHint}>
          +{priorCount} earlier sealed {priorCount === 1 ? 'call' : 'calls'} on this asset (view all in Calls).
        </Text>
      ) : null}

      {/* Engine Alignment Indicator */}
      <View
        style={[
          styles.modeBanner,
          backingEngine && engine !== 'wait' ? styles.modeBannerBack : styles.modeBannerChallenge,
        ]}
      >
        <Text
          style={[
            styles.modeBannerText,
            { color: backingEngine && engine !== 'wait' ? colors.onSuccessContainer : colors.primary },
          ]}
        >
          {stanceModeText}
        </Text>
      </View>

      {/* Timeframe / Horizon Selector: 15m | 1h | 4h | 24h */}
      <View style={styles.horizonRow}>
        <Text style={styles.horizonKicker}>TIMEFRAME</Text>
        <View style={styles.horizonPills}>
          {HORIZONS.map((h) => {
            const active = horizon === h
            return (
              <Pressable
                key={h}
                onPress={() => {
                  setCustomHorizon({ tf: selectedTf, value: h })
                  void Haptics.selectionAsync()
                }}
                style={[styles.horizonChip, active ? styles.horizonChipOn : styles.horizonChipOff]}
              >
                <Text style={[styles.horizonText, active ? styles.horizonTextOn : styles.horizonTextOff]}>{h}</Text>
              </Pressable>
            )
          })}
        </View>
      </View>

      {/* 3-Card Stance Selector: Long | Wait (Range) | Short */}
      <View style={styles.directionGrid}>
        {SIDES.map((item) => {
          const active = selectedSide === item.side
          return (
            <Pressable
              key={item.side}
              onPress={() => {
                setSelectedSide(item.side)
                void Haptics.selectionAsync()
              }}
              style={[
                styles.dirCard,
                active
                  ? { backgroundColor: item.activeBg, borderColor: item.activeBorder, borderWidth: 2 }
                  : styles.dirCardIdle,
              ]}
            >
              <MaterialIcons color={active ? item.activeText : colors.onSurface} name={item.icon} size={22} />
              <Text style={[styles.dirLabel, { color: active ? item.activeText : colors.onSurface }]}>
                {item.title}
              </Text>
              {item.side === 'range' ? (
                <Text style={[styles.dirSub, { color: active ? item.activeText : colors.onSurfaceVariant }]}>
                  {formatBandPct(bandPct)}
                </Text>
              ) : null}
            </Pressable>
          )
        })}
      </View>

      {/* Exact Pre-Sign Resolution Rule */}
      <View style={styles.ruleBox}>
        <Text style={styles.ruleLabel}>RESOLUTION RULE</Text>
        <Text style={styles.ruleText}>{rulePreview}</Text>
      </View>

      {account && devnet ? <LowBalanceNotice address={account.address} /> : null}
      {!devnet ? <Text style={styles.metaText}>Switch cluster to Solana Devnet to seal calls.</Text> : null}

      {!account ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setError(null)
            void wallet.connect().catch((err: unknown) => setError(formatError(err)))
          }}
          style={({ pressed }) => [styles.primaryBtn, pressed ? styles.pressed : null]}
        >
          <MaterialIcons color="#FFFFFF" name="verified" size={18} />
          <Text style={styles.primaryBtnText}>Connect Solana Wallet</Text>
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          disabled={step !== 'idle' || !sealable || !devnet}
          onPress={() => void take(selectedSide)}
          style={({ pressed }) => [
            styles.primaryBtn,
            step !== 'idle' || !sealable || !devnet ? styles.disabled : null,
            pressed ? styles.pressed : null,
          ]}
        >
          <MaterialIcons color="#FFFFFF" name="verified" size={18} />
          <Text style={styles.primaryBtnText}>
            {step !== 'idle' ? STEP_TEXT[step] : `Seal ${horizon} ${actionSideName(selectedSide)} & Share`}
          </Text>
        </Pressable>
      )}

      {!sealable ? <Text style={styles.metaText}>No CoinGecko price, so this call cannot be sealed.</Text> : null}
      {error ? <Text style={styles.errorText}>{error}</Text> : null}

      <ShareReceiptModal
        call={shareCall}
        markPrice={price}
        onClose={() => setShareCall(null)}
        ticker={ticker}
        trajectoryPoints={trajectoryPoints}
        visible={shareCall != null}
      />
    </DaylightCard>
  )
}

const styles = StyleSheet.create({
  card: { gap: 12, overflow: 'hidden' },
  dirCard: {
    alignItems: 'center',
    borderCurve: 'continuous',
    borderRadius: radii.md,
    flex: 1,
    gap: 3,
    paddingVertical: 11,
  },
  dirCardIdle: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderWidth: 1,
  },
  dirLabel: { fontFamily: fonts.displaySemi, fontSize: 13.5 },
  dirSub: { fontFamily: fonts.mono, fontSize: 10 },
  directionGrid: { flexDirection: 'row', gap: 8 },
  disabled: { opacity: 0.45 },
  errorText: { color: colors.warning, fontFamily: fonts.body, fontSize: 12.5 },
  explorerLink: { color: colors.tertiary, fontFamily: fonts.mono, fontSize: 10.5 },
  faucetBox: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.crimsonLine,
    borderRadius: radii.base,
    borderWidth: 1,
    gap: 8,
    padding: 10,
  },
  faucetText: { color: colors.onSurface, fontFamily: fonts.body, fontSize: 12, lineHeight: 16 },
  header: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  headerLeft: { alignItems: 'center', flexDirection: 'row', gap: 10 },
  highRiskBox: {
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
  highRiskText: { color: colors.primary, flex: 1, fontFamily: fonts.labelBold, fontSize: 11.5 },
  historyHint: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  horizonChip: {
    borderRadius: radii.full,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  horizonChipOff: { backgroundColor: colors.surfaceContainerLow, borderColor: colors.hairline },
  horizonChipOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  horizonKicker: { color: colors.onSurfaceVariant, fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 0.8 },
  horizonPills: { flexDirection: 'row', gap: 6 },
  horizonRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  horizonText: { fontFamily: fonts.monoBold, fontSize: 11.5 },
  horizonTextOff: { color: colors.onSurface },
  horizonTextOn: { color: '#FFFFFF' },
  liveDot: { backgroundColor: colors.success, borderRadius: 999, height: 8, width: 8 },
  liveRow: { alignItems: 'center', flexDirection: 'row', gap: 6 },
  metaText: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12.5 },
  modeBanner: {
    borderRadius: radii.base,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  modeBannerBack: {
    backgroundColor: colors.successContainer,
    borderColor: 'rgba(21, 128, 61, 0.25)',
  },
  modeBannerChallenge: {
    backgroundColor: colors.crimsonSoft,
    borderColor: colors.crimsonLine,
  },
  modeBannerText: { fontFamily: fonts.monoBold, fontSize: 11, textAlign: 'center' },
  note: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 12.5, lineHeight: 17 },
  openActions: { flexDirection: 'row', gap: 8 },
  openBox: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.crimsonLine,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: 10,
    padding: 12,
  },
  openCol: { flex: 1, gap: 2 },
  openGrid: { flexDirection: 'row', gap: 8 },
  openHeader: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  openLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 9.5 },
  openMeta: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 10.5 },
  openTitle: { color: colors.crimson, fontFamily: fonts.display, fontSize: 13.5 },
  openValue: { color: colors.onSurface, fontFamily: fonts.monoBold, fontSize: 12, fontVariant: ['tabular-nums'] },
  pressed: { opacity: 0.9, transform: [{ scale: 0.97 }] },
  pricePill: {
    backgroundColor: colors.crimsonSoft,
    borderColor: colors.crimsonLine,
    borderRadius: radii.full,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  pricePillText: { color: colors.primary, fontFamily: fonts.monoBold, fontSize: 12, fontVariant: ['tabular-nums'] },
  primaryBtn: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    boxShadow: '0 8px 20px rgba(147, 0, 25, 0.24)',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'center',
    paddingVertical: 13,
  },
  primaryBtnText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 14 },
  ruleBox: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.hairline,
    borderRadius: radii.base,
    borderWidth: 1,
    gap: 3,
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  ruleLabel: { color: colors.onSurfaceVariant, fontFamily: fonts.monoBold, fontSize: 9.5, letterSpacing: 0.8 },
  ruleText: { color: colors.onSurface, fontFamily: fonts.mono, fontSize: 11.5, lineHeight: 16 },
  shareBtn: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    justifyContent: 'center',
    paddingVertical: 9,
  },
  shareBtnText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 12.5 },
  subtitle: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  title: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 18 },
  xQuickBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    justifyContent: 'center',
    paddingVertical: 9,
  },
  xQuickBtnText: { color: colors.onSurface, fontFamily: fonts.labelBold, fontSize: 12.5 },
})
