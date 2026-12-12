import * as Haptics from 'expo-haptics'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { MARKET_TFS, type MarketTf } from '@/lib/timeframe'
import { colors, fonts } from '@/theme/theme'

export function TimeframeSelector({
  value,
  onChange,
  tone = 'light',
  fill = false,
}: {
  value: MarketTf
  onChange: (tf: MarketTf) => void
  tone?: 'light' | 'dark'
  fill?: boolean
}) {
  return (
    <View accessibilityRole="tablist" style={styles.row}>
      {MARKET_TFS.map((tf) => {
        const on = tf === value
        return (
          <Pressable
            accessibilityLabel={`${tf} candles`}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            key={tf}
            onPress={() => {
              if (tf === value) return
              onChange(tf)
              void Haptics.selectionAsync()
            }}
            style={[
              styles.chip,
              fill ? styles.chipFill : null,
              on ? styles.on : tone === 'dark' ? styles.offDark : styles.offLight,
            ]}
          >
            <Text
              style={[styles.text, on ? styles.textOn : tone === 'dark' ? styles.textOffDark : styles.textOffLight]}
            >
              {tf}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  chip: {
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: 1,
    minHeight: 32,
    justifyContent: 'center',
    paddingHorizontal: 8,
  },
  chipFill: { flex: 1 },
  offDark: { backgroundColor: 'rgba(255,255,255,0.08)', borderColor: 'rgba(255,255,255,0.16)' },
  offLight: { backgroundColor: colors.surfaceContainerLow, borderColor: colors.hairline },
  on: { backgroundColor: colors.primary, borderColor: colors.primary },
  row: { alignItems: 'center', flexDirection: 'row', gap: 4 },
  text: { fontFamily: fonts.monoBold, fontSize: 11 },
  textOffDark: { color: 'rgba(255,255,255,0.85)' },
  textOffLight: { color: colors.onSurface },
  textOn: { color: '#FFFFFF' },
})
