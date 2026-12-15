import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import type { BottomTabBarProps } from 'expo-router/build/layouts/Tabs'
import { usePathname } from 'expo-router'
import { useMemo, useSyncExternalStore, type ComponentProps } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import * as Haptics from 'expo-haptics'
import Svg, { Path } from 'react-native-svg'
import { useMobileWallet } from '@wallet-ui/react-native-kit'

import { useImmersiveBrief } from '@/features/design/data-access/ui-state-store'
import { GradientBackdrop } from '@/features/design/ui/macro-brand-lockup'
import {
  DEVICE_FOLLOWS,
  followSnapshot,
  listFollowed,
  subscribeFollows,
} from '@/features/follow/data-access/follow-store'
import { brand, colors, fonts, radii } from '@/theme/theme'

type IconName = ComponentProps<typeof MaterialIcons>['name']

const ICONS: Record<string, IconName> = {
  screener: 'candlestick-chart',
  follows: 'star',
  feed: 'verified',
}

type TabRoute = BottomTabBarProps['state']['routes'][number]

function isNestedDetailPath(pathname: string): boolean {
  if (pathname.startsWith('/screener/') && pathname !== '/screener') return true
  if (pathname.startsWith('/settings/') && pathname !== '/settings') return true
  return false
}

/**
 * Sculpted Convex Bottom Navigation Bar with protruding Crimson Center Action Hub (`Brief`).
 * Adapts to a dark obsidian-crimson dock when `Brief` (`follows`) is active.
 */
export function ShellUiTabBar({ state, descriptors, emitter, navigateToTab, insets }: BottomTabBarProps) {
  const pathname = usePathname()
  const immersive = useImmersiveBrief()
  const wallet = useMobileWallet()
  const address = wallet.account ? String(wallet.account.address) : ''
  const followVersion = useSyncExternalStore(subscribeFollows, followSnapshot, followSnapshot)
  const favCount = useMemo(() => {
    const ids = [...listFollowed(address), ...listFollowed(DEVICE_FOLLOWS)]
    return followVersion >= 0 ? new Set(ids).size : 0
  }, [address, followVersion])

  if (immersive || isNestedDetailPath(pathname)) {
    return null
  }

  const visible = state.routes.filter((route) => !descriptors[route.key]?.options.hidden)
  const activeRouteName = state.routes[state.index]?.name
  const onDarkDock = activeRouteName === 'follows'

  function open(route: TabRoute) {
    const focused = state.routes[state.index]?.key === route.key
    const event = emitter.emit({ type: 'tabPress', target: route.key, canPreventDefault: true })
    if (!focused && !event.defaultPrevented) {
      void Haptics.selectionAsync()
      navigateToTab(route.key)
    }
  }

  return (
    <View pointerEvents="box-none" style={[styles.dockOverlay, { bottom: Math.max(insets.bottom, 10) }]}>
      <View style={styles.dockWrap}>
        {/* SVG Sculpted Convex Curved Backdrop */}
        <View pointerEvents="none" style={styles.svgBackdrop}>
          <Svg height="74" preserveAspectRatio="none" viewBox="0 0 390 76" width="100%">
            <Path
              d="M28,16 L136,16 C158,16 168,2 195,2 C222,2 232,16 254,16 L362,16 C377,16 388,27 388,42 L388,48 C388,63 377,74 362,74 L28,74 C13,74 2,63 2,48 L2,42 C2,27 13,16 28,16 Z"
              fill={onDarkDock ? brand.dockDark : brand.dockLight}
              stroke={onDarkDock ? brand.dockDarkStroke : brand.dockLightStroke}
              strokeWidth="1.4"
            />
          </Svg>
        </View>

        <View accessibilityRole="tablist" style={styles.row}>
          {visible.map((route) => {
            const focused = state.routes[state.index]?.key === route.key
            const icon = ICONS[route.name] ?? 'circle'
            const title = descriptors[route.key]?.options.title ?? route.name
            const isCenterBrief = route.name === 'follows'

            if (isCenterBrief) {
              return (
                <View key={route.key} style={styles.centerSlot}>
                  <Pressable
                    accessibilityLabel={title}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: focused }}
                    onPress={() => open(route)}
                    style={({ pressed }) => [styles.centerBtn, pressed ? styles.pressed : null]}
                  >
                    <View
                      style={[
                        styles.centerOrb,
                        {
                          borderColor: focused ? '#FFD0D6' : '#FFFFFF',
                        },
                      ]}
                    >
                      <GradientBackdrop
                        borderRadius={999}
                        stops={focused ? [colors.crimson, colors.primary, '#590011'] : [colors.primary, '#680014']}
                      />
                      <MaterialIcons color="#FFF7F6" name="star" size={24} />
                      {favCount > 0 ? (
                        <View style={styles.countBadge}>
                          <Text style={styles.countText}>{favCount}</Text>
                        </View>
                      ) : null}
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[styles.centerLabel, { color: onDarkDock ? '#FFD5DC' : colors.primary }]}
                    >
                      {title}
                    </Text>
                  </Pressable>
                </View>
              )
            }

            const fgColor = onDarkDock
              ? focused
                ? '#FFF7F6'
                : 'rgba(255, 208, 214, 0.65)'
              : focused
                ? colors.primary
                : colors.onSurfaceVariant

            return (
              <Pressable
                accessibilityLabel={title}
                accessibilityRole="tab"
                accessibilityState={{ selected: focused }}
                key={route.key}
                onPress={() => open(route)}
                style={[styles.item, focused ? (onDarkDock ? styles.itemOnDark : styles.itemOnLight) : null]}
              >
                <MaterialIcons color={fgColor} name={icon} size={20} />
                <Text numberOfLines={1} style={[styles.label, { color: fgColor }]}>
                  {title}
                </Text>
              </Pressable>
            )
          })}
        </View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  centerBtn: { alignItems: 'center', marginTop: -22 },
  centerLabel: {
    fontFamily: fonts.labelBold,
    fontSize: 10,
    letterSpacing: -0.1,
    marginTop: 2,
  },
  centerOrb: {
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: 2,
    boxShadow: '0 10px 26px rgba(147, 0, 25, 0.42)',
    height: 52,
    justifyContent: 'center',
    width: 52,
  },
  centerSlot: { alignItems: 'center', flex: 1 },
  countBadge: {
    alignItems: 'center',
    backgroundColor: '#FFF7F6',
    borderRadius: 999,
    boxShadow: '0 2px 6px rgba(0,0,0,0.2)',
    height: 18,
    justifyContent: 'center',
    minWidth: 18,
    paddingHorizontal: 4,
    position: 'absolute',
    right: -3,
    top: -3,
  },
  countText: {
    color: colors.primary,
    fontFamily: fonts.monoBold,
    fontSize: 9,
  },
  dockOverlay: {
    alignItems: 'center',
    left: 12,
    position: 'absolute',
    right: 12,
    zIndex: 40,
  },
  dockWrap: {
    maxWidth: 400,
    paddingTop: 12,
    position: 'relative',
    width: '100%',
  },
  item: {
    alignItems: 'center',
    borderRadius: radii.full,
    flex: 1,
    gap: 2,
    justifyContent: 'center',
    minHeight: 46,
    paddingVertical: 5,
  },
  itemOnDark: {
    backgroundColor: 'rgba(184, 29, 43, 0.35)',
  },
  itemOnLight: {
    backgroundColor: colors.crimsonSoft,
  },
  label: {
    fontFamily: fonts.label,
    fontSize: 10,
    lineHeight: 13,
  },
  pressed: { opacity: 0.9, transform: [{ scale: 0.94 }] },
  row: {
    alignItems: 'flex-end',
    flexDirection: 'row',
    paddingBottom: 6,
    paddingHorizontal: 8,
    zIndex: 10,
  },
  svgBackdrop: {
    bottom: 0,
    boxShadow: '0 12px 28px rgba(147, 0, 25, 0.18)',
    height: 74,
    left: 0,
    position: 'absolute',
    right: 0,
  },
})
