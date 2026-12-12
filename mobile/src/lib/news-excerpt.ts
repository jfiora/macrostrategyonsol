/** The publisher's own summary, taken from meta tags. Never the article body. */

const NAMED: [string, string][] = [
  ['property', 'og:description'],
  ['name', 'twitter:description'],
  ['property', 'twitter:description'],
  ['name', 'description'],
]

function attr(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))
  if (!match) return null
  return match[1] ?? match[2] ?? ''
}

function decode(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, digits: string) => {
      const code = Number(digits)
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    })
    .replace(/\s+/g, ' ')
    .trim()
}

export function excerptFromHtml(html: string): string {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? []
  for (const [key, value] of NAMED) {
    for (const tag of tags) {
      if (attr(tag, key)?.toLowerCase() !== value) continue
      const text = decode(attr(tag, 'content') ?? '')
      if (!text) continue
      if (text.length <= 420) return text
      return `${text.slice(0, 417).trimEnd()}…`
    }
  }
  return ''
}

export function postedLabel(iso: string | null | undefined): string {
  if (!iso) return ''
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return ''
  const label = new Date(time).toLocaleString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  return `${label} UTC`
}

/** Loads the publisher page and returns only its summary. Empty on any miss. */
export async function loadPublisherExcerpt(url: string, signal: AbortSignal): Promise<string> {
  if (!url.startsWith('https://')) return ''
  const res = await fetch(url, {
    signal,
    headers: { Accept: 'text/html,application/xhtml+xml' },
  })
  if (!res.ok) return ''
  const type = res.headers.get('content-type') ?? ''
  if (type && !/html|xml/i.test(type)) return ''
  const html = (await res.text()).slice(0, 80_000)
  return excerptFromHtml(html)
}
