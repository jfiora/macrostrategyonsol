import { Text, View } from 'react-native'

import { plainSide, type Stance } from '@/lib/verdict'
import { colors, radii, space, stanceTone, typeScale } from '@/theme/theme'

export function ScreenerUiBadge({ stance }: { stance: Stance }) {
  const tone = stanceTone[stance]
  return (
    <View accessibilityLabel={`Read ${plainSide(stance)}`} style={[styles.chip, { backgroundColor: tone.bg }]}>
      <Text style={[styles.label, { color: tone.fg }]}>{plainSide(stance)}</Text>
    </View>
  )
}

export function ScreenerUiContext({ label }: { label: string }) {
  const alert = /Thin|Off-hours|Spot|No tape/.test(label)
  const confirmed = label === 'Pool confirmed'
  const fg = alert ? colors.onWarningContainer : confirmed ? colors.onSuccessContainer : colors.onSurfaceVariant
  const bg = alert ? colors.warningContainer : confirmed ? colors.successContainer : colors.surfaceContainer
  return (
    <View style={[styles.chip, { backgroundColor: bg, flexShrink: 1 }]}>
      <Text style={[styles.context, { color: fg }]}>{label}</Text>
    </View>
  )
}

const styles = {
  chip: {
    borderRadius: radii.full,
    paddingHorizontal: space.sm,
    paddingVertical: 3,
  },
  label: typeScale.labelSm,
  context: { ...typeScale.labelSm, letterSpacing: 0 },
} as const
