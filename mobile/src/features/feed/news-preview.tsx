import MaterialIcons from '@expo/vector-icons/MaterialIcons'
import { useEffect, useState } from 'react'
import { Image, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { loadPublisherExcerpt, postedLabel } from '@/lib/news-excerpt'
import { brand, colors, fonts, radii } from '@/theme/theme'

type Phase = 'loading' | 'ready' | 'missing' | 'failed'

/**
 * Source slip for a CoinGecko wire item. The picture and excerpt stay,
 * framed as a filing, not as a news article.
 */
export function NewsPreview({
  visible,
  title,
  url,
  source,
  postedAt,
  image,
  author,
  ticker,
  mood,
  onClose,
}: {
  visible: boolean
  title: string
  url: string
  source: string
  postedAt?: string
  image?: string
  author?: string
  ticker?: string
  mood?: string
  onClose: () => void
}) {
  const insets = useSafeAreaInsets()
  const [excerpt, setExcerpt] = useState('')
  const [phase, setPhase] = useState<Phase>('loading')
  const picture = image?.startsWith('https://') ? image : ''
  const when = postedLabel(postedAt)
  const byline = [source, author, when].filter(Boolean).join(' · ')

  useEffect(() => {
    if (!visible || !url.startsWith('https://')) {
      setExcerpt('')
      setPhase('missing')
      return
    }
    let live = true
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 8000)
    setExcerpt('')
    setPhase('loading')
    loadPublisherExcerpt(url, ctrl.signal)
      .then((text) => {
        if (!live) return
        setExcerpt(text)
        setPhase(text ? 'ready' : 'missing')
      })
      .catch(() => {
        if (live) setPhase('failed')
      })
      .finally(() => clearTimeout(timer))
    return () => {
      live = false
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [visible, url])

  return (
    <Modal animationType="slide" onRequestClose={onClose} transparent visible={visible}>
      <View style={styles.backdrop}>
        <Pressable accessibilityLabel="Close the wire" onPress={onClose} style={styles.scrim} />
        <View style={[styles.sheet, { paddingBottom: Math.max(insets.bottom, 16) }]}>
          <View style={styles.mast}>
            <View style={styles.handle} />
            <View style={styles.mastRow}>
              <Text style={styles.mastMark}>FORM 8-K</Text>
              <Text style={styles.mastTicker}>{ticker ? `$${ticker}` : 'WIRE'}</Text>
            </View>
          </View>
          <ScrollView contentContainerStyle={styles.body} showsVerticalScrollIndicator={false}>
            {picture ? (
              <Image accessibilityIgnoresInvertColors resizeMode="cover" source={{ uri: picture }} style={styles.image} />
            ) : null}
            {mood ? <Text style={styles.kicker}>{mood}</Text> : null}
            <Text style={styles.title}>{title}</Text>
            {byline ? <Text style={styles.byline}>{byline}</Text> : null}
            {phase === 'loading' ? <Text style={styles.summary}>Loading the source excerpt…</Text> : null}
            {phase === 'ready' ? (
              <View style={styles.summaryBox}>
                <Text style={styles.summaryLabel}>Source excerpt</Text>
                <Text style={styles.summary}>{excerpt}</Text>
              </View>
            ) : null}
            {phase === 'missing' ? (
              <Text style={styles.summary}>No excerpt on this source. CoinGecko sent the headline.</Text>
            ) : null}
            {phase === 'failed' ? (
              <Text style={styles.summary}>The excerpt did not load. The headline is still here.</Text>
            ) : null}
          </ScrollView>
          <View style={styles.actions}>
            {url.startsWith('https://') ? (
              <Pressable
                accessibilityLabel="Open source"
                onPress={() => void Linking.openURL(url)}
                style={styles.secondary}
              >
                <Text style={styles.secondaryText}>Open source</Text>
              </Pressable>
            ) : null}
            <Pressable accessibilityLabel="Close" onPress={onClose} style={styles.primary}>
              <MaterialIcons color="#FFFFFF" name="close" size={18} />
              <Text style={styles.primaryText}>Close</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, paddingTop: 8 },
  backdrop: { backgroundColor: 'rgba(28, 27, 27, 0.28)', flex: 1, justifyContent: 'flex-end' },
  body: { gap: 10, paddingBottom: 8, paddingHorizontal: 16, paddingTop: 4 },
  byline: { color: colors.onSurfaceVariant, fontFamily: fonts.body, fontSize: 13, lineHeight: 18 },
  handle: {
    alignSelf: 'center',
    backgroundColor: 'rgba(255, 248, 248, 0.35)',
    borderRadius: 999,
    height: 4,
    marginBottom: 10,
    width: 36,
  },
  image: { backgroundColor: colors.surfaceContainer, borderRadius: radii.base, height: 180, width: '100%' },
  kicker: { color: brand.btcOrange, fontFamily: fonts.monoBold, fontSize: 11, letterSpacing: 0.8 },
  mast: {
    backgroundColor: brand.obsidian,
    paddingBottom: 12,
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  mastRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  mastMark: { color: brand.amberGold, fontFamily: fonts.monoBold, fontSize: 11, letterSpacing: 1.2 },
  mastTicker: { color: brand.briefText, fontFamily: fonts.display, fontSize: 16 },
  primary: {
    alignItems: 'center',
    backgroundColor: colors.primary,
    borderRadius: radii.full,
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    justifyContent: 'center',
    paddingVertical: 12,
  },
  primaryText: { color: '#FFFFFF', fontFamily: fonts.labelBold, fontSize: 14 },
  scrim: { flex: 1 },
  secondary: {
    alignItems: 'center',
    backgroundColor: colors.surfaceContainerLowest,
    borderColor: colors.hairline,
    borderRadius: radii.full,
    borderWidth: 1,
    flex: 1.4,
    justifyContent: 'center',
    paddingHorizontal: 12,
    paddingVertical: 12,
  },
  secondaryText: { color: colors.onSurface, fontFamily: fonts.labelBold, fontSize: 14 },
  sheet: {
    backgroundColor: colors.background,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    maxHeight: '88%',
    overflow: 'hidden',
  },
  summaryLabel: { color: brand.btcOrange, fontFamily: fonts.monoBold, fontSize: 10, letterSpacing: 0.8 },
  summary: { color: colors.onSurface, fontFamily: fonts.body, fontSize: 16, lineHeight: 23 },
  summaryBox: { gap: 4 },
  title: { color: colors.onSurface, fontFamily: fonts.display, fontSize: 22, lineHeight: 28 },
})
