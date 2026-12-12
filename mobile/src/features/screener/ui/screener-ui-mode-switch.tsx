import { useState } from 'react'
import { Pressable, Text, View, type LayoutChangeEvent } from 'react-native'
import * as Haptics from 'expo-haptics'

import { colors, radii, space, typeScale } from '@/theme/theme'

export function ScreenerUiModeSwitch({ pro, onChange }: { pro: boolean; onChange: (next: boolean) => void }) {
  const [segment, setSegment] = useState(0)

  const select = (next: boolean) => {
    if (next === pro) return
    void Haptics.selectionAsync()
    onChange(next)
  }

  const onLayout = (event: LayoutChangeEvent) => {
    const inner = event.nativeEvent.layout.width - 8
    setSegment(inner > 0 ? inner / 2 : 0)
  }

  return (
    <View accessibilityRole="tablist" onLayout={onLayout} style={styles.track}>
      <View
        pointerEvents="none"
        style={[styles.indicator, { width: segment, transform: [{ translateX: pro ? segment : 0 }] }]}
      />
      <Pressable
        accessibilityRole="tab"
        accessibilityState={{ selected: !pro }}
        onPress={() => select(false)}
        style={styles.segment}
      >
        <Text style={[styles.label, { color: pro ? colors.onSurfaceVariant : colors.primary }]}>Simple</Text>
      </Pressable>
      <Pressable
        accessibilityRole="tab"
        accessibilityState={{ selected: pro }}
        onPress={() => select(true)}
        style={styles.segment}
      >
        <Text style={[styles.label, { color: pro ? colors.primary : colors.onSurfaceVariant }]}>Pro</Text>
      </Pressable>
    </View>
  )
}

const styles = {
  track: {
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    flexDirection: 'row' as const,
    padding: space.xs,
    position: 'relative' as const,
  },
  indicator: {
    backgroundColor: colors.crimsonSoft,
    borderRadius: radii.full,
    bottom: space.xs,
    left: space.xs,
    position: 'absolute' as const,
    top: space.xs,
  },
  segment: { alignItems: 'center' as const, flex: 1, paddingVertical: space.sm + 2, zIndex: 1 },
  label: typeScale.labelLg,
}
