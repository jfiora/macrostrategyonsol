import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import type { Address } from '@solana/kit'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMobileWallet } from '@wallet-ui/react-native-kit'
import * as Haptics from 'expo-haptics'
import * as Notifications from 'expo-notifications'
import { useMemo, useState, type ComponentProps } from 'react'
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native'

import { useAppCluster } from '@/features/cluster/data-access/cluster-provider'
import { ChairmanFlame } from '@/features/design/ui/chairman-flame'
import { DaylightCard, SheenSweep, WaxSealBadge } from '@/features/design/ui/macro-brand-lockup'
import { useGetBalance } from '@/features/wallet/data-access/use-get-balance'
import { DevnetFaucetButton } from '@/features/wallet/ui/devnet-faucet-button'
import { ellipsify } from '@/features/wallet/util/ellipsify'
import { executeWalletSignAndSendTransaction } from '@/features/wallet/util/execute-wallet-sign-and-send-transaction'
import { formatError } from '@/features/wallet/util/format-error'
import {
  AUTH_TTL_SEC,
  HORIZONS,
  computeRangeBandPct,
  draftCall,
  fetchAddressCalls,
  fetchCall,
  formatBandPct,
  hasSealablePrice,
  isDevnetRpc,
  memoV2ForTerms,
  nowMs,
  randomNonce,
  resolutionRuleText,
  shownPrice,
  sideLabel,
  submitCall,
  v2CallRequest,
  waitForConfirmation,
  whenText,
  type CallHorizon,
  type CallSide,
  type SealableSide,
  type StoredCall,
} from '@/lib/call'
import { SOCIAL_BASE_URL } from '@/lib/config'
import { horizonForMarketTf, marketTfForHorizon, type MarketTf } from '@/lib/timeframe'
import { explorerTx } from '@/lib/verify'
import { colors, fonts, radii } from '@/theme/theme'
import { ResolvedCall } from './call-feature-share'
import { saveCallId } from './data-access/social-client'

type IconName = ComponentProps<typeof MaterialIcons>['name']

const MIN_LAMPORTS_FOR_MEMO = 10_000n

const SIDES: {
  side: SealableSide
  title: string
  hint: string
  icon: IconName
  activeBg: string
  activeBorder: string
  activeText: string
}[] = [
  {
    side: 'long',
    title: 'Up',
    hint: 'Price goes up',
    icon: 'trending-up',
    activeBg: colors.successContainer,
    activeBorder: colors.success,
    activeText: colors.onSuccessContainer,
  },
  {
    side: 'range',
    title: 'Flat',
    hint: 'Price stays near here',
    icon: 'drag-handle',
    activeBg: colors.warningContainer,
    activeBorder: colors.warning,
    activeText: colors.onWarningContainer,
  },
  {
    side: 'short',
    title: 'Down',
    hint: 'Price goes down',
    icon: 'trending-down',
    activeBg: colors.errorContainer,
    activeBorder: colors.primary,
    activeText: colors.primary,
  },
]

type Step = 'idle' | 'memo' | 'confirm' | 'save'

const STEP_TEXT: Record<Exclude<Step, 'idle'>, string> = {
  memo: 'Approve the signature in your wallet…',
  confirm: 'Confirming on Solana…',
  save: 'Saving the call…',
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
        body: `Your ${call.horizon} ${sideLabel(call.side)} call reached its time. Open Theses to see the CoinGecko price.`,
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

function OpenCall({ call }: { call: StoredCall }) {
  const bandSuffix = call.side === 'range' && call.bandPct ? ` ${formatBandPct(call.bandPct)}` : ''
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

      <Pressable onPress={() => void Linking.openURL(explorerTx(call.tx))}>
        <Text selectable style={styles.explorerLink}>
          {explorerTx(call.tx)}
        </Text>
      </Pressable>
      <Text style={styles.openMeta}>
        Expires {whenText(call.expiresAt)} · Paper. No funds are in play. Wallet only pays the devnet memo fee.
      </Text>
    </View>
  )
}

export function CallFeatureTake({
  assetId,
  ticker,
  price,
  atr = null,
  note,
  rwa,
  engine,
  marketTf,
  onMarketTf,
  highRiskWarning = null,
}: {
  assetId: string
  ticker?: string
  price: number | null
  atr?: number | null
  note: string
  rwa: boolean
  engine: CallSide
  marketTf: MarketTf
  onMarketTf: (tf: MarketTf) => void
  highRiskWarning?: string | null
}) {
  const wallet = useMobileWallet()
  const queryClient = useQueryClient()
  const { client, cluster } = useAppCluster()
  const account = wallet.account
  const address = account ? String(account.address) : ''
  const initialSide: SealableSide = engine === 'long' || engine === 'short' ? engine : 'range'

  const [selectedSide, setSelectedSide] = useState<SealableSide>(initialSide)
  const horizon: CallHorizon = horizonForMarketTf(marketTf)
  const [latestCreated, setLatestCreated] = useState<StoredCall | null>(null)
  const [step, setStep] = useState<Step>('idle')
  const [error, setError] = useState<string | null>(null)

  const devnet = cluster.id === 'solana:devnet' && isDevnetRpc(cluster.url)
  const sealable = assetId.length > 0 && assetId.length <= 80 && hasSealablePrice(price)
  const bandPct = useMemo(() => computeRangeBandPct(price, atr, horizon), [atr, horizon, price])

  const walletCalls = useQuery({
    queryKey: ['social-address-calls', SOCIAL_BASE_URL, address],
    enabled: Boolean(address) && SOCIAL_BASE_URL != null,
    refetchInterval: (query) => {
      const list = query.state.data ?? []
      return list.some((c) => c.asset === assetId && c.result == null) ? 15_000 : false
    },
    queryFn: () => fetchAddressCalls(SOCIAL_BASE_URL as string, address, 'all'),
  })

  const assetCalls = useMemo(() => {
    const list = (walletCalls.data ?? []).filter((c) => c.asset === assetId)
    if (latestCreated && latestCreated.asset === assetId && !list.some((c) => c.id === latestCreated.id)) {
      return [latestCreated, ...list]
    }
    return list
  }, [assetId, latestCreated, walletCalls.data])

  const latestCall = assetCalls[0] ?? null
  const priorCount = Math.max(0, assetCalls.length - 1)

  const engineNormalized: SealableSide | 'wait' = engine === 'wait' ? 'range' : engine
  const backingEngine = selectedSide === engineNormalized
  const readWord = engine === 'long' ? 'Up' : engine === 'short' ? 'Down' : 'Flat'
  const stanceModeText =
    engine === 'wait'
      ? `The ${marketTf} read has no side. You picked ${sideLabel(selectedSide)}.`
      : backingEngine
        ? `Same side as the ${marketTf} read.`
        : `You picked ${sideLabel(selectedSide)}. The ${marketTf} read is ${readWord}.`

  const rulePreview = resolutionRuleText({
    side: selectedSide,
    horizon,
    price,
    bandPct,
  })

  async function take(side: SealableSide) {
    if (!account || !SOCIAL_BASE_URL || !devnet || step !== 'idle') return
    const terms = draftCall({
      asset: assetId,
      side,
      price,
      nowMs: nowMs(),
      horizon,
      bandPct: side === 'range' ? bandPct : undefined,
    })
    if (!terms) {
      setError('No CoinGecko price, so this thesis cannot be sealed.')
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
      // Single MWA wallet signature: devnet Memo v2 authenticates the call directly.
      const tx = await executeWalletSignAndSendTransaction({
        account,
        client,
        text: memo,
        getTransactionSigner: wallet.getTransactionSigner,
      })
      setStep('confirm')
      await waitForConfirmation({ rpcUrl: cluster.url, signature: tx })
      setStep('save')
      const request = v2CallRequest({
        address: String(account.address),
        terms,
        nonce,
        exp,
        tx,
        kind,
        engine,
      })
      const created = await submitCall(SOCIAL_BASE_URL, request)
      const confirmed = await fetchCall(SOCIAL_BASE_URL, created.id).catch(() => created)
      saveCallId(address, assetId, confirmed.id)
      setLatestCreated(confirmed)
      void scheduleLocalExpiryReminder(confirmed, (ticker || assetId).toUpperCase())
      void queryClient.invalidateQueries({ queryKey: ['social-address-calls'] })
      void queryClient.invalidateQueries({ queryKey: ['social-feed'] })
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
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
            <Text style={styles.title}>Seal this call</Text>
            <Text style={styles.subtitle}>Paper only. Resolves in {horizon}. No funds move.</Text>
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
      {latestCall && !latestCall.result ? <OpenCall call={latestCall} /> : null}
      {priorCount > 0 ? (
        <Text style={styles.historyHint}>
          +{priorCount} earlier sealed {priorCount === 1 ? 'thesis' : 'theses'} on this asset (all preserved in Theses).
        </Text>
      ) : null}

      {/* Back vs Challenge Engine Indicator */}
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

      {/* Horizon Selector: 15m | 1h | 4h | 24h */}
      <View style={styles.horizonRow}>
        <Text style={styles.horizonKicker}>TIME</Text>
        <View style={styles.horizonPills}>
          {HORIZONS.map((h) => {
            const active = horizon === h
            return (
              <Pressable
                key={h}
                onPress={() => {
                  onMarketTf(marketTfForHorizon(h))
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

      {/* 3-Card Stance Selector: Bullish | Range | Bearish */}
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
              <Text style={[styles.dirSub, { color: active ? item.activeText : colors.onSurfaceVariant }]}>
                {item.side === 'range' ? `Within ${formatBandPct(bandPct)}` : item.hint}
              </Text>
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

      {!SOCIAL_BASE_URL ? (
        <Text style={styles.metaText}>Set EXPO_PUBLIC_SOCIAL_URL and rebuild to seal a thesis.</Text>
      ) : null}
      {!devnet ? <Text style={styles.metaText}>Theses are devnet only.</Text> : null}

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
          <Text style={styles.primaryBtnText}>Connect Wallet to Seal</Text>
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          disabled={step !== 'idle' || !sealable || !devnet || !SOCIAL_BASE_URL}
          onPress={() => void take(selectedSide)}
          style={({ pressed }) => [
            styles.primaryBtn,
            step !== 'idle' || !sealable || !devnet || !SOCIAL_BASE_URL ? styles.disabled : null,
            pressed ? styles.pressed : null,
          ]}
        >
          <MaterialIcons color="#FFFFFF" name="verified" size={18} />
          <Text style={styles.primaryBtnText}>
            {step !== 'idle' ? STEP_TEXT[step] : `Seal ${sideLabel(selectedSide)} for ${horizon}`}
          </Text>
        </Pressable>
      )}

      {!sealable ? <Text style={styles.metaText}>No CoinGecko price, so this thesis cannot be sealed.</Text> : null}
      {error ? <Text style={styles.errorText}>{error}</Text> : null}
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
  openBox: {
    backgroundColor: colors.surfaceContainerLow,
    borderColor: colors.crimsonLine,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: 8,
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
  subtitle: { color: colors.onSurfaceVariant, fontFamily: fonts.mono, fontSize: 11 },
  title: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 18 },
})
