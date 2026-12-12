import '../global.css'

import { useState } from 'react'
import { Tabs } from 'expo-router/js-tabs'

import { AppProviders } from '@/features/core/data-access/app-providers'
import { SplashOverlay } from '@/features/design/ui/splash-overlay'
import { useTheme } from '@/features/shell/data-access/use-theme'
import { ShellUiTabBar } from '@/features/shell/ui/shell-ui-tab-bar'
import { useReceiptsFonts } from '@/theme/use-receipts-fonts'

export const unstable_settings = {
  anchor: 'screener',
}

export default function Layout() {
  const ready = useReceiptsFonts()
  const [showSplash, setShowSplash] = useState(true)
  if (!ready) return null

  return (
    <AppProviders>
      <AppTabs />
      {showSplash ? <SplashOverlay onFinish={() => setShowSplash(false)} /> : null}
    </AppProviders>
  )
}

function AppTabs() {
  const { backgroundColor, mutedColor, tintColor } = useTheme()

  return (
    <Tabs
      backBehavior="initialRoute"
      screenOptions={{
        headerShown: false,
        sceneStyle: { backgroundColor },
        tabBarActiveTintColor: tintColor,
        tabBarHideOnKeyboard: true,
        tabBarInactiveTintColor: mutedColor,
      }}
      tabBar={(props) => <ShellUiTabBar {...props} />}
    >
      <Tabs.Screen name="index" options={{ hidden: true }} />
      <Tabs.Screen name="screener" options={{ title: 'Tape' }} />
      <Tabs.Screen name="feed" options={{ title: 'Theses' }} />
      <Tabs.Screen name="follows" options={{ title: 'Brief' }} />
      <Tabs.Screen name="record" options={{ title: 'Ranks' }} />
      <Tabs.Screen name="settings" options={{ title: 'Me' }} />
    </Tabs>
  )
}
