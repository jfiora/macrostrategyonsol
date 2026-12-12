import assert from 'node:assert/strict'
import { test } from 'node:test'

import { excerptFromHtml, postedLabel } from './news-excerpt.ts'

test('the publisher summary comes from og:description', () => {
  const html = `
    <html><head>
      <meta name="description" content="The short one.">
      <meta property="og:description" content="Markets were quiet &amp; thin.">
    </head><body><p>The full article must not leak.</p></body></html>
  `
  assert.equal(excerptFromHtml(html), 'Markets were quiet & thin.')
})

test('a missing summary stays empty', () => {
  assert.equal(excerptFromHtml('<p>Just a paragraph.</p>'), '')
  assert.equal(excerptFromHtml('<meta name="description" content="">'), '')
})

test('a long summary is cut', () => {
  const content = 'word '.repeat(120).trim()
  const html = `<meta property="og:description" content="${content}">`
  const text = excerptFromHtml(html)
  assert.ok(text.endsWith('…'))
  assert.ok(text.length <= 420)
})

test('a posted time is a short utc label', () => {
  const label = postedLabel('2026-12-01T15:04:00Z')
  assert.match(label, /Dec/)
  assert.match(label, /UTC/)
  assert.equal(postedLabel('not-a-date'), '')
  assert.equal(postedLabel(''), '')
})
