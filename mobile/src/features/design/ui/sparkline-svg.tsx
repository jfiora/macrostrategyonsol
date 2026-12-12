import { useId, useMemo, useState } from 'react'
import { View } from 'react-native'
import Svg, { Circle, Defs, G, Line, LinearGradient, Path, Rect, Stop, Text as SvgText } from 'react-native-svg'

import type { Paint } from '@/lib/api-types'
import { usd } from '@/lib/format'
import { brand, colors, fonts } from '@/theme/theme'

function buildPointsGeometry(
  points: number[],
  w: number,
  h: number,
  padX: number,
  padY: number,
  domain?: { min: number; max: number },
) {
  const safe = points.length >= 2 ? points : points.length === 1 ? [points[0], points[0]] : [1, 1]
  const min = domain ? domain.min : Math.min(...safe)
  const max = domain ? domain.max : Math.max(...safe)
  const range = max - min || Math.max(Math.abs(min) * 0.01, 1e-9)

  const yOf = (price: number) => {
    const clamped = Math.min(max, Math.max(min, price))
    return padY + (h - padY * 2) - ((clamped - min) / range) * (h - padY * 2)
  }

  const coords = safe.map((v, i) => {
    const x = padX + (i / Math.max(1, safe.length - 1)) * (w - padX * 2)
    const y = yOf(v)
    return { x, y }
  })

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
  const last = coords[coords.length - 1]
  const first = coords[0]
  const areaPath = `${linePath} L${last.x.toFixed(1)} ${h} L${first.x.toFixed(1)} ${h} Z`

  return { areaPath, coords, first, last, linePath, min, max, yOf }
}

/**
 * Compact 7d / trend sparkline used in Live Markets rows (`56x24`).
 */
export function SparklineSvg({
  points,
  positive,
  width = 56,
  height = 24,
}: {
  points: number[]
  positive: boolean
  width?: number
  height?: number
}) {
  const stroke = positive ? colors.success : '#C8062B'
  const { linePath } = useMemo(() => buildPointsGeometry(points, 64, 24, 2, 3), [points])

  return (
    <Svg height={height} viewBox="0 0 64 24" width={width}>
      <Path d={linePath} fill="none" stroke={stroke} strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.1" />
    </Svg>
  )
}

/**
 * Full-bleed kinetic sparkline wave with gradient area fill & glowing dot (Brief monolith & Share cards).
 * Never synthesizes fake waves: renders the provided points faithfully.
 */
export function WaveSparklineSvg({
  points,
  height = 82,
  strokeColor = '#FFFFFF',
  fillColor = '#FFFFFF',
  glowColor = '#FF4D6D',
  baselineY,
}: {
  points: number[]
  height?: number
  strokeColor?: string
  fillColor?: string
  glowColor?: string
  baselineY?: boolean
}) {
  const uid = useId().replace(/:/g, '')
  const gradId = `waveArea-${uid}`
  const { areaPath, first, last, linePath } = useMemo(() => buildPointsGeometry(points, 320, 82, 4, 12), [points])

  return (
    <Svg height={height} preserveAspectRatio="none" viewBox="0 0 320 82" width="100%">
      <Defs>
        <LinearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
          <Stop offset="0%" stopColor={fillColor} stopOpacity="0.28" />
          <Stop offset="100%" stopColor={fillColor} stopOpacity="0" />
        </LinearGradient>
      </Defs>
      {baselineY ? (
        <Line
          stroke="rgba(255,255,255,0.22)"
          strokeDasharray="4 4"
          strokeWidth="1"
          x1="4"
          x2="316"
          y1={first.y}
          y2={first.y}
        />
      ) : null}
      <Path d={areaPath} fill={`url(#${gradId})`} />
      <Path
        d={linePath}
        fill="none"
        stroke={strokeColor}
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2.5"
      />
      <Circle cx={last.x} cy={last.y} fill={glowColor} opacity="0.45" r="8" />
      <Circle cx={last.x} cy={last.y} fill={strokeColor} r="3.8" />
    </Svg>
  )
}

/** √time edge. Vol opens with the square root of the horizon, not as a straight wedge. */
function fanEdge(x0: number, y0: number, x1: number, yEdge: number) {
  const steps = 24
  let d = ''
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const x = x0 + (x1 - x0) * t
    const y = y0 + (yEdge - y0) * Math.sqrt(t)
    d += `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`
  }
  return d
}

function fanFill(x0: number, y0: number, x1: number, yEdge: number) {
  return `${fanEdge(x0, y0, x1, yEdge)} L${x1.toFixed(1)} ${y0.toFixed(1)} Z`
}

/**
 * SMC / Wyckoff technical chart scaled strictly to real closed-candle prices.
 * Renders real `paint.boxes` (FVG / OB), `paint.band` (high / low / eq), `entry`, and `level`.
 * When `paint.boxes` is empty, renders NO fabricated FVG box.
 * `shadow` is the ±1σ range for the selected horizon, drawn forward of the last close.
 */
export function SmcChartSvg({
  points,
  candleTimes,
  paint,
  entry = null,
  level = null,
  shadow = null,
  quiet = false,
  dark = false,
}: {
  points: number[]
  candleTimes?: number[]
  paint?: Paint | null
  entry?: number | null
  level?: number | null
  shadow?: {
    price: number
    up: number
    down: number
    label: string
    horizon?: string
    side?: 'long' | 'short' | null
  } | null
  /** Line and shadow only. Skips boxes and level labels so a small preview stays readable. */
  quiet?: boolean
  dark?: boolean
}) {
  const uid = useId().replace(/:/g, '')
  const gradId = `smcArea-${uid}`
  const [boxWidth, setBoxWidth] = useState(0)
  const w = 340
  const h = 220
  const padX = 12
  const padY = 18

  const { areaPath, last, linePath, boxes, bandLines, entryLine, levelLine, plotRight, wedge } = useMemo(() => {
    const validPoints = points.filter((p) => Number.isFinite(p) && p > 0)
    const shadowBand =
      shadow &&
      shadow.price > 0 &&
      Number.isFinite(shadow.price) &&
      shadow.up > 0 &&
      Number.isFinite(shadow.up) &&
      shadow.down >= 0 &&
      Number.isFinite(shadow.down)
        ? shadow
        : null
    const shownPoints = shadowBand ? validPoints.slice(-12) : validPoints
    const rawMin = shownPoints.length > 0 ? Math.min(...shownPoints) : 1
    const rawMax = shownPoints.length > 0 ? Math.max(...shownPoints) : 1
    const padBound = (rawMax - rawMin || rawMin * 0.05) * 0.25
    const loGuard = rawMin - padBound * 2
    const hiGuard = rawMax + padBound * 2
    const inGuard = (v: number | null | undefined): v is number =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 && v >= loGuard && v <= hiGuard

    let min = rawMin
    let max = rawMax
    if (shadowBand) {
      const half = Math.max(shadowBand.up, shadowBand.down, shadowBand.price * 0.004)
      const span = (half * 2) / 0.72
      min = shadowBand.price - span / 2
      max = shadowBand.price + span / 2
    } else {
      const include = (v: number | null | undefined) => {
        if (!inGuard(v)) return
        if (v < min) min = v
        if (v > max) max = v
      }
      include(entry)
      include(level)
      if (paint?.band) {
        include(paint.band.high)
        include(paint.band.low)
        include(paint.band.eq)
      }
      for (const box of paint?.boxes ?? []) {
        include(box.top)
        include(box.bottom)
      }
    }

    const lane = 0
    const plotRight = w - padX - lane
    const geom = buildPointsGeometry(shownPoints, plotRight + padX, h, padX, padY, { min, max })

    const shownTimes = shadowBand && candleTimes ? candleTimes.slice(-shownPoints.length) : candleTimes
    const xForTime = (t: number): number => {
      if (!shownTimes || shownTimes.length < 2) return padX + (plotRight - padX) * 0.45
      const idx = shownTimes.findIndex((ct) => ct >= t)
      const clampedIdx = idx < 0 ? Math.max(0, shownTimes.length - 6) : idx
      return padX + (clampedIdx / Math.max(1, shownTimes.length - 1)) * (plotRight - padX)
    }

    const realBoxes = (paint?.boxes ?? [])
      .filter((b) => Number.isFinite(b.top) && Number.isFinite(b.bottom) && b.top > 0 && b.bottom > 0)
      .slice(-3)
      .map((b, i) => {
        const yTop = geom.yOf(Math.max(b.top, b.bottom))
        const yBot = geom.yOf(Math.min(b.top, b.bottom))
        const x = Math.min(plotRight - 56, Math.max(padX, xForTime(b.t)))
        const boxH = Math.max(12, yBot - yTop)
        return {
          key: `${b.kind}-${b.t}-${i}`,
          x,
          y: Math.min(h - padY - boxH, Math.max(padY, yTop)),
          width: Math.max(36, plotRight - x),
          height: boxH,
          label: `${b.kind.toUpperCase()} · ${b.side.toUpperCase()}`,
          isLong: b.side.toLowerCase() === 'long',
        }
      })

    const band =
      paint?.band &&
      Number.isFinite(paint.band.high) &&
      Number.isFinite(paint.band.low) &&
      Number.isFinite(paint.band.eq)
        ? {
            highY: geom.yOf(paint.band.high),
            lowY: geom.yOf(paint.band.low),
            eqY: geom.yOf(paint.band.eq),
            eqLabel: `EQ ${usd(paint.band.eq)}`,
          }
        : null

    const entryL = inGuard(entry) ? { y: geom.yOf(entry), label: `ENTRY ${usd(entry)}` } : null
    const levelL = inGuard(level) ? { y: geom.yOf(level), label: `LEVEL ${usd(level)}` } : null

    const upPrice = shadowBand ? shadowBand.price + shadowBand.up : 0
    const downPrice = shadowBand ? Math.max(shadowBand.price * 0.01, shadowBand.price - shadowBand.down) : 0
    const wedge = shadowBand
      ? (() => {
          const x0 = 118
          const y0 = geom.yOf(shadowBand.price)
          const x1 = w - 14
          const yUp = geom.yOf(upPrice)
          const yDown = geom.yOf(downPrice)
          const yUpInner = geom.yOf(shadowBand.price + shadowBand.up * 0.5)
          const yDownInner = geom.yOf(Math.max(shadowBand.price * 0.01, shadowBand.price - shadowBand.down * 0.5))
          return {
            downEdge: fanEdge(x0, y0, x1, yDown),
            downInner: fanFill(x0, y0, x1, yDownInner),
            downLabel: usd(downPrice),
            downPath: fanFill(x0, y0, x1, yDown),
            horizon: shadowBand.horizon ?? '',
            midLabel: usd(shadowBand.price),
            targetSide: shadowBand.side === 'long' ? 'up' : shadowBand.side === 'short' ? 'down' : null,
            upEdge: fanEdge(x0, y0, x1, yUp),
            upInner: fanFill(x0, y0, x1, yUpInner),
            upLabel: usd(upPrice),
            upPath: fanFill(x0, y0, x1, yUp),
            x0,
            x1,
            y0,
            yDown,
            yUp,
          }
        })()
      : null

    return {
      ...geom,
      boxes: shadowBand || quiet ? [] : realBoxes,
      bandLines: shadowBand || quiet ? null : band,
      entryLine: shadowBand || quiet ? null : entryL,
      levelLine: shadowBand || quiet ? null : levelL,
      plotRight,
      wedge,
    }
  }, [candleTimes, entry, level, paint, points, quiet, shadow])

  const stroke = dark ? '#FFFFFF' : colors.primary
  const dot = dark ? '#FFFFFF' : colors.crimson
  const dotRing = dark ? '#FF2E55' : colors.crimson
  const eqColor = dark ? 'rgba(255,255,255,0.38)' : colors.outline
  const entryColor = dark ? brand.mintGlow : colors.success
  const levelColor = dark ? brand.amberWarn : colors.primary

  const drawnWidth = boxWidth > 0 ? boxWidth : w
  const drawnHeight = drawnWidth * (h / w)

  return (
    <View onLayout={(event) => setBoxWidth(event.nativeEvent.layout.width)} style={{ width: '100%' }}>
      <Svg height={drawnHeight} viewBox={`0 0 ${w} ${h}`} width={drawnWidth}>
        <Defs>
          <LinearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
            <Stop offset="0%" stopColor={dark ? '#FF2E55' : colors.primary} stopOpacity={dark ? 0.42 : 0.14} />
            <Stop offset="100%" stopColor={dark ? '#FF2E55' : colors.primary} stopOpacity="0" />
          </LinearGradient>
        </Defs>

        {/* Real Range Band (high / eq / low) from paint.band */}
        {bandLines ? (
          <G>
            <Line
              stroke={eqColor}
              strokeDasharray="2 4"
              strokeOpacity="0.45"
              strokeWidth="1"
              x1={padX}
              x2={plotRight}
              y1={bandLines.highY}
              y2={bandLines.highY}
            />
            <Line
              stroke={eqColor}
              strokeDasharray="4 4"
              strokeOpacity="0.65"
              strokeWidth="1"
              x1={padX}
              x2={plotRight}
              y1={bandLines.eqY}
              y2={bandLines.eqY}
            />
            <Line
              stroke={eqColor}
              strokeDasharray="2 4"
              strokeOpacity="0.45"
              strokeWidth="1"
              x1={padX}
              x2={plotRight}
              y1={bandLines.lowY}
              y2={bandLines.lowY}
            />
            <SvgText
              fill={eqColor}
              fontFamily={fonts.mono}
              fontSize="8"
              textAnchor="end"
              x={plotRight - 4}
              y={Math.max(10, bandLines.eqY - 3)}
            >
              {bandLines.eqLabel}
            </SvgText>
          </G>
        ) : null}

        {/* Real FVG / OB Boxes from paint.boxes (never drawn when empty) */}
        {boxes.map((box) => {
          const fill = box.isLong
            ? dark
              ? '#15803D'
              : colors.successContainer
            : dark
              ? '#DC143C'
              : colors.secondaryContainer
          const border = box.isLong ? (dark ? brand.mintGlow : colors.success) : dark ? '#FF7A94' : colors.crimson
          const textColor = box.isLong
            ? dark
              ? brand.mintGlow
              : colors.onSuccessContainer
            : dark
              ? brand.briefRose
              : colors.primary
          return (
            <G key={box.key}>
              <Rect
                fill={fill}
                fillOpacity={dark ? 0.24 : 0.6}
                height={box.height}
                rx="4"
                stroke={border}
                strokeDasharray="3 3"
                strokeOpacity="0.55"
                width={box.width}
                x={box.x}
                y={box.y}
              />
              <SvgText fill={textColor} fontFamily={fonts.monoBold} fontSize="8" x={box.x + 5} y={box.y + 10}>
                {box.label}
              </SvgText>
            </G>
          )
        })}

        {/* Real Reading Entry Line */}
        {entryLine ? (
          <G>
            <Line
              stroke={entryColor}
              strokeDasharray="4 5"
              strokeOpacity="0.7"
              strokeWidth="1.2"
              x1={padX}
              x2={plotRight}
              y1={entryLine.y}
              y2={entryLine.y}
            />
            <SvgText
              fill={entryColor}
              fontFamily={fonts.monoBold}
              fontSize="8.5"
              x={padX + 2}
              y={Math.max(11, entryLine.y - 4)}
            >
              {entryLine.label}
            </SvgText>
          </G>
        ) : null}

        {/* Real Reading Level / Sweep Line */}
        {levelLine ? (
          <G>
            <Line
              stroke={levelColor}
              strokeDasharray="5 4"
              strokeOpacity={dark ? 0.85 : 0.55}
              strokeWidth="1.3"
              x1={padX}
              x2={plotRight}
              y1={levelLine.y}
              y2={levelLine.y}
            />
            <SvgText
              fill={levelColor}
              fontFamily={fonts.monoBold}
              fontSize="8.5"
              x={padX + 2}
              y={Math.min(h - 4, levelLine.y + 10)}
            >
              {levelLine.label}
            </SvgText>
          </G>
        ) : null}

        {wedge ? (
          <G>
            <Line
              stroke={colors.success}
              strokeDasharray="3 5"
              strokeOpacity="0.45"
              strokeWidth="1"
              x1={padX}
              x2={wedge.x1}
              y1={wedge.yUp}
              y2={wedge.yUp}
            />
            <Line
              stroke={colors.tertiary}
              strokeDasharray="3 5"
              strokeOpacity="0.45"
              strokeWidth="1"
              x1={padX}
              x2={wedge.x1}
              y1={wedge.yDown}
              y2={wedge.yDown}
            />
            <Path d={wedge.upPath} fill={colors.success} fillOpacity={dark ? 0.42 : 0.28} />
            <Path d={wedge.upInner} fill={colors.success} fillOpacity={dark ? 0.62 : 0.48} />
            <Path d={wedge.downPath} fill={colors.tertiary} fillOpacity={dark ? 0.42 : 0.24} />
            <Path d={wedge.downInner} fill={colors.tertiary} fillOpacity={dark ? 0.62 : 0.42} />
            <Path
              d={wedge.upEdge}
              fill="none"
              stroke={colors.success}
              strokeLinecap="round"
              strokeWidth={wedge.targetSide === 'up' ? 2.6 : 1.7}
            />
            <Path
              d={wedge.downEdge}
              fill="none"
              stroke={colors.tertiary}
              strokeLinecap="round"
              strokeWidth={wedge.targetSide === 'down' ? 2.6 : 1.7}
            />
            <Line
              stroke={dark ? 'rgba(255,255,255,0.8)' : colors.onSurface}
              strokeDasharray="4 4"
              strokeWidth="1.3"
              x1={wedge.x0}
              x2={wedge.x1}
              y1={wedge.y0}
              y2={wedge.y0}
            />
            <SvgText fill={colors.success} fontFamily={fonts.monoBold} fontSize="9" x={padX} y={wedge.yUp - 14}>
              {wedge.targetSide === 'up' ? 'TARGET' : 'UPPER'}
            </SvgText>
            <SvgText fill={colors.success} fontFamily={fonts.monoBold} fontSize="12" x={padX} y={wedge.yUp - 2}>
              {wedge.upLabel}
            </SvgText>
            <SvgText fill={colors.onSurfaceVariant} fontFamily={fonts.monoBold} fontSize="9" x={padX} y={wedge.y0 - 14}>
              NOW
            </SvgText>
            <SvgText fill={colors.onSurface} fontFamily={fonts.monoBold} fontSize="12" x={padX} y={wedge.y0 - 2}>
              {wedge.midLabel}
            </SvgText>
            <SvgText fill={colors.tertiary} fontFamily={fonts.monoBold} fontSize="9" x={padX} y={wedge.yDown + 14}>
              {wedge.targetSide === 'down' ? 'TARGET' : 'LOWER'}
            </SvgText>
            <SvgText fill={colors.tertiary} fontFamily={fonts.monoBold} fontSize="12" x={padX} y={wedge.yDown + 26}>
              {wedge.downLabel}
            </SvgText>
            <SvgText
              fill={colors.onSurfaceVariant}
              fontFamily={fonts.monoBold}
              fontSize="11"
              textAnchor="end"
              x={wedge.x1}
              y={Math.min(h - 8, wedge.y0 + 16)}
            >
              {shadow?.label ?? ''}
            </SvgText>
            {wedge.horizon ? (
              <SvgText
                fill={colors.onSurfaceVariant}
                fontFamily={fonts.mono}
                fontSize="10"
                textAnchor="end"
                x={wedge.x1}
                y={h - 8}
              >
                {wedge.horizon}
              </SvgText>
            ) : null}
            <Circle cx={wedge.x0} cy={wedge.y0} fill={dotRing} fillOpacity="0.28" r="9" />
            <Circle cx={wedge.x0} cy={wedge.y0} fill={dot} r="4.5" />
            {wedge.targetSide === 'up' ? <Circle cx={wedge.x1} cy={wedge.yUp} fill={colors.success} r="4.5" /> : null}
            {wedge.targetSide === 'down' ? (
              <Circle cx={wedge.x1} cy={wedge.yDown} fill={colors.tertiary} r="4.5" />
            ) : null}
          </G>
        ) : (
          <G>
            <Path d={areaPath} fill={`url(#${gradId})`} />
            <Path
              d={linePath}
              fill="none"
              stroke={stroke}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2.4"
            />
            <Circle cx={last.x} cy={last.y} fill={dotRing} fillOpacity="0.32" r="8.5" />
            <Circle cx={last.x} cy={last.y} fill={dot} r="4" />
          </G>
        )}
      </Svg>
    </View>
  )
}

/**
 * Circular Win-Rate Gauge SVG ring (`80x80` viewBox) for the `Me` Overview card.
 */
export function WinRateRingSvg({ pct, size = 80 }: { pct: number | null; size?: number }) {
  const radius = 34
  const circumference = 2 * Math.PI * radius
  const clamped = pct == null ? 0 : Math.min(100, Math.max(0, pct))
  const dashOffset = circumference * (1 - clamped / 100)

  return (
    <Svg height={size} style={{ transform: [{ rotate: '-90deg' }] }} viewBox="0 0 80 80" width={size}>
      <Circle cx="40" cy="40" fill="none" r={radius} stroke="#FBE3E2" strokeWidth="7" />
      {pct != null ? (
        <Circle
          cx="40"
          cy="40"
          fill="none"
          r={radius}
          stroke={colors.success}
          strokeDasharray={`${circumference}`}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          strokeWidth="7"
        />
      ) : null}
    </Svg>
  )
}
