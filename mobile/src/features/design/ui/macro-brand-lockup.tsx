import { useEffect, useId, useState, type ReactNode } from 'react'
import { StyleSheet, Text, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native'
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated'
import Svg, { Defs, Ellipse, LinearGradient, Path, Pattern, RadialGradient, Rect, Stop } from 'react-native-svg'

import { brand, colors, fonts, radii } from '@/theme/theme'
import { ChairmanFlame } from './chairman-flame'

/**
 * Stock-breakout `[M↗]` badge replacing the plain static square:
 * combines rising stock bars with an `M` path whose right peak launches into an upward chart arrow.
 */
function StockTickerMBadge({
  width,
  height,
  fill,
  stroke,
  arrowColor,
}: {
  width: number
  height: number
  fill: string
  stroke: string
  arrowColor: string
}) {
  return (
    <Svg height={height} viewBox="0 0 28 22" width={width}>
      <Rect fill={fill} height="20.5" rx="5" stroke={stroke} strokeWidth="1.2" width="26.5" x="0.75" y="0.75" />
      {/* Mini rising stock bars */}
      <Rect fill={arrowColor} height="4.5" opacity="0.55" rx="0.8" width="2.2" x="3.5" y="13.5" />
      <Rect fill={brand.btcOrange} height="6.5" opacity="0.7" rx="0.8" width="2.2" x="7" y="11.5" />
      {/* Bold M launching into upward stock breakout arrow */}
      <Path
        d="M6.2 16.5 V7.2 L12.2 13.6 L18.2 7.2 L22.2 4.6"
        fill="none"
        stroke="#FFFFFF"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2.35"
      />
      <Path d="M18.2 7.2 V16.5" fill="none" stroke="#FFFFFF" strokeLinecap="round" strokeWidth="2.35" />
      <Path
        d="M18.8 4.4 L23.0 4.0 L22.5 8.2"
        fill="none"
        stroke={arrowColor}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2.1"
      />
    </Svg>
  )
}

/**
 * Chairman-first stock logo lockup:
 * Prioritizes Chairman Flame in his obsidian stock-breakout crest alongside
 * the `MacroStrategy` wordmark and rising-stock `[M↗]` ticker emblem.
 */
export function MacroBrandLockup({
  size = 'md',
  dark = false,
  show8k = false,
  withChairman = true,
  variant = 'wave',
  badgeBg,
  subtitle,
  subtitleColor,
}: {
  size?: 'sm' | 'md' | 'lg'
  dark?: boolean
  show8k?: boolean
  withChairman?: boolean
  variant?: 'wave' | 'stamp'
  badgeBg?: string
  subtitle?: string
  subtitleColor?: string
}) {
  const fontSize = size === 'sm' ? 14.5 : size === 'lg' ? 26 : 17.5
  const lineHeight = size === 'sm' ? 18 : size === 'lg' ? 30 : 21
  const badgeW = size === 'sm' ? 20 : size === 'lg' ? 30 : 23
  const badgeH = size === 'sm' ? 15 : size === 'lg' ? 23 : 18
  const textColor = dark ? brand.briefText : colors.onSurface
  const resolvedBadgeBg = badgeBg ?? (dark ? brand.ember : brand.obsidianSplash)
  const resolvedStroke = badgeBg ? 'rgba(255,255,255,0.28)' : brand.btcOrange
  const resolvedArrow = badgeBg ? '#FFE45E' : brand.mintGlow

  return (
    <View style={[styles.lockupWrap, size === 'sm' ? { gap: 6 } : { gap: 8 }]}>
      {withChairman ? <ChairmanFlame crest orbit={false} size={size} variant={variant} withStocks /> : null}

      <View style={styles.wordmarkCol}>
        <View style={styles.lockupRow}>
          <Text
            adjustsFontSizeToFit
            minimumFontScale={0.85}
            numberOfLines={1}
            style={{
              color: textColor,
              flexShrink: 1,
              fontFamily: fonts.display,
              fontSize,
              letterSpacing: -0.5,
              lineHeight,
            }}
          >
            MacroStrategy
          </Text>
          <View style={{ marginTop: size === 'lg' ? -5 : -2 }}>
            <StockTickerMBadge
              arrowColor={resolvedArrow}
              fill={resolvedBadgeBg}
              height={badgeH}
              stroke={resolvedStroke}
              width={badgeW}
            />
          </View>
          {show8k ? (
            <View style={styles.form8kBadge}>
              <Text style={styles.form8kText}>FORM 8-K</Text>
            </View>
          ) : null}
        </View>
        {subtitle ? (
          <Text numberOfLines={1} style={[styles.subtitleText, subtitleColor ? { color: subtitleColor } : null]}>
            {subtitle}
          </Text>
        ) : null}
      </View>
    </View>
  )
}

/**
 * Phantom ghost SVG emblem, matching PhantomWalletModal.tsx.
 */
export function PhantomMark({ size = 18 }: { size?: number }) {
  return (
    <Svg height={size} viewBox="0 0 128 128" width={size}>
      <Rect fill={brand.phantomLavender} height="128" rx="32" width="128" />
      <Path
        d="M100.6 66.2C97.8 84.1 81.9 97 62.6 97H35.5C32.7 97 30.6 94.4 31.2 91.7C35.8 70.1 52.8 31 76.2 31C92.5 31 103.5 47.4 100.6 66.2Z"
        fill="#FFFDF8"
      />
      <Ellipse cx="64.5" cy="59.5" fill="#1F1A2E" rx="4.5" ry="6.5" />
      <Ellipse cx="81.5" cy="59.5" fill="#1F1A2E" rx="4.5" ry="6.5" />
    </Svg>
  )
}

/**
 * Daylight `.bg-cyber-dots` pattern: 1px crimson dot matrix every 18px.
 */
export function CyberDotsBackdrop() {
  const uid = useId().replace(/:/g, '')
  const patternId = `cyberDots-${uid}`

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Svg height="100%" width="100%">
        <Defs>
          <Pattern height="18" id={patternId} patternUnits="userSpaceOnUse" width="18">
            <Rect fill={brand.cyberDot} height="1.4" rx="0.7" width="1.4" x="8" y="8" />
          </Pattern>
        </Defs>
        <Rect fill={`url(#${patternId})`} height="100%" width="100%" />
      </Svg>
    </View>
  )
}

/**
 * Hardware-accelerated SVG linear gradient backdrop for dark monolith cards and CTAs.
 */
export function GradientBackdrop({
  stops,
  borderRadius = 0,
  diagonal = true,
}: {
  stops: readonly [string, ...string[]]
  borderRadius?: number
  diagonal?: boolean
}) {
  const uid = useId().replace(/:/g, '')
  const gradId = `grad-${uid}`

  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius, overflow: 'hidden' }]}>
      <Svg height="100%" preserveAspectRatio="none" viewBox="0 0 100 100" width="100%">
        <Defs>
          <LinearGradient id={gradId} x1="0%" x2={diagonal ? '100%' : '100%'} y1="0%" y2={diagonal ? '100%' : '0%'}>
            {stops.map((color, idx) => (
              <Stop
                key={`${idx}-${color}`}
                offset={`${Math.round((idx / Math.max(1, stops.length - 1)) * 100)}%`}
                stopColor={color}
              />
            ))}
          </LinearGradient>
        </Defs>
        <Rect fill={`url(#${gradId})`} height="100" width="100" x="0" y="0" />
      </Svg>
    </View>
  )
}

/**
 * Radial ambient glow sphere (for Brief spotlight, Hot Right Now corner flare, Share card glow).
 */
export function RadialGlow({
  color,
  size = 240,
  opacity = 0.45,
  style,
}: {
  color: string
  size?: number
  opacity?: number
  style?: StyleProp<ViewStyle>
}) {
  const uid = useId().replace(/:/g, '')
  const glowId = `radial-${uid}`

  return (
    <View pointerEvents="none" style={[{ height: size, width: size }, style]}>
      <Svg height="100%" viewBox="0 0 100 100" width="100%">
        <Defs>
          <RadialGradient cx="50%" cy="50%" id={glowId} r="50%">
            <Stop offset="0%" stopColor={color} stopOpacity={opacity} />
            <Stop offset="60%" stopColor={color} stopOpacity={opacity * 0.3} />
            <Stop offset="100%" stopColor={color} stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Rect fill={`url(#${glowId})`} height="100" width="100" x="0" y="0" />
      </Svg>
    </View>
  )
}

/**
 * Subtle glass sheen sweep across collector / sealed cards (`.animate-sheen`).
 */
export function SheenSweep() {
  const reduced = useReducedMotion()
  const [width, setWidth] = useState(340)
  const tx = useSharedValue(-120)

  useEffect(() => {
    if (reduced) return
    tx.value = withRepeat(
      withSequence(
        withTiming(width + 140, { duration: 1500, easing: Easing.inOut(Easing.ease) }),
        withTiming(width + 140, { duration: 2300 }),
        withTiming(-120, { duration: 0 }),
      ),
      -1,
      false,
    )
  }, [reduced, tx, width])

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: tx.value }, { skewX: '-20deg' }],
  }))

  const onLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width
    if (w > 0) setWidth(w)
  }

  if (reduced) return null

  return (
    <View onLayout={onLayout} pointerEvents="none" style={[StyleSheet.absoluteFill, { overflow: 'hidden' }]}>
      <Animated.View style={[styles.sheenStrip, animatedStyle]} />
    </View>
  )
}

/**
 * Tilted Crimson Wax-Seal Stamp badge (`CONFIRMED`, `SEALED`, `MISSED`, `FLAT`) using DESIGN_SYSTEM.md tokens.
 */
export function WaxSealBadge({
  label,
  tone = 'crimson',
}: {
  label: string
  tone?: 'crimson' | 'miss' | 'orange' | 'success' | 'flat'
}) {
  const borderColor =
    tone === 'miss'
      ? colors.primary
      : tone === 'orange'
        ? brand.btcOrange
        : tone === 'success'
          ? colors.crimson
          : tone === 'flat'
            ? colors.outline
            : colors.crimson
  const backgroundColor =
    tone === 'miss'
      ? colors.errorContainer
      : tone === 'orange'
        ? 'rgba(247, 147, 26, 0.14)'
        : tone === 'success'
          ? colors.crimsonSoft
          : tone === 'flat'
            ? colors.surfaceContainer
            : colors.crimsonSoft
  const textColor =
    tone === 'miss'
      ? colors.primary
      : tone === 'orange'
        ? brand.btcOrange
        : tone === 'success'
          ? colors.crimson
          : tone === 'flat'
            ? colors.onSurfaceVariant
            : colors.crimson

  return (
    <View
      style={{
        backgroundColor,
        borderColor,
        borderRadius: radii.sm - 2,
        borderWidth: 2,
        paddingHorizontal: 10,
        paddingVertical: 4,
        transform: [{ rotate: '-4deg' }],
      }}
    >
      <Text
        style={{
          color: textColor,
          fontFamily: fonts.monoBold,
          fontSize: 10,
          letterSpacing: 1.1,
          textTransform: 'uppercase',
        }}
      >
        {label}
      </Text>
    </View>
  )
}

/**
 * Hairline-bordered light card container with continuous corners.
 */
export function DaylightCard({
  children,
  style,
  crimsonBorder = false,
  rail = false,
}: {
  children: ReactNode
  style?: StyleProp<ViewStyle>
  crimsonBorder?: boolean
  /** Bitcoin-orange filing rail. Marks a receipt, not a journal card. */
  rail?: boolean
}) {
  return (
    <View
      style={[
        styles.daylightCard,
        crimsonBorder ? styles.daylightCardCrimson : null,
        rail ? styles.daylightRail : null,
        style,
      ]}
    >
      {children}
    </View>
  )
}

const styles = StyleSheet.create({
  daylightCard: {
    backgroundColor: 'rgba(255, 255, 255, 0.92)',
    borderColor: colors.hairline,
    borderCurve: 'continuous',
    borderRadius: radii.lg,
    borderWidth: 1,
    boxShadow: '0 6px 24px rgba(39, 24, 23, 0.04)',
    padding: 16,
  },
  daylightCardCrimson: {
    borderColor: 'rgba(184, 29, 43, 0.25)',
    boxShadow: '0 12px 36px rgba(147, 0, 25, 0.09)',
  },
  daylightRail: {
    borderLeftColor: brand.btcOrange,
    borderLeftWidth: 3,
  },
  form8kBadge: {
    backgroundColor: colors.crimsonSoft,
    borderColor: colors.crimson,
    borderRadius: 6,
    borderWidth: 1.5,
    marginLeft: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    transform: [{ rotate: '-5deg' }],
  },
  form8kText: {
    color: colors.crimson,
    fontFamily: fonts.monoBold,
    fontSize: 9.5,
    letterSpacing: 0.9,
  },
  lockupRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 6,
  },
  lockupWrap: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 1,
  },
  sheenStrip: {
    backgroundColor: 'rgba(255, 255, 255, 0.35)',
    bottom: 0,
    position: 'absolute',
    top: 0,
    width: 72,
  },
  subtitleText: {
    color: colors.onSurfaceVariant,
    fontFamily: fonts.mono,
    fontSize: 10,
    letterSpacing: 0.4,
    marginTop: 2,
  },
  wordmarkCol: {
    flexShrink: 1,
    justifyContent: 'center',
  },
})
