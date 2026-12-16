// One-off verification for the pure text operations behind the 编辑 menu.
// No test runner is added to the app; this script only transforms the TS
// modules with the esbuild copy that ships with Vite and asserts in Node.
import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { transformSync } from 'esbuild'

async function loadTs(relative) {
  const source = readFileSync(new URL(relative, import.meta.url), 'utf8')
  const { code } = transformSync(source, {
    loader: 'ts',
    format: 'esm',
    target: 'es2022'
  })
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const ops = await loadTs('../src/lib/editor/text-ops.ts')
const links = await loadTs('../src/lib/editor/url-link.ts')
const normalize = await loadTs('../src/lib/markdown/normalize.ts')

// --- caret line range (used by case ops when the selection is collapsed) ---
assert.deepEqual(ops.lineRangeAt('第一行\n第二行\n第三行', 0), { from: 0, to: 3 })
assert.deepEqual(ops.lineRangeAt('第一行\n第二行\n第三行', 4), { from: 4, to: 7 })
assert.deepEqual(ops.lineRangeAt('abc\ndef', 7), { from: 4, to: 7 })
// caret sitting on a newline still targets the line above it
assert.deepEqual(ops.lineRangeAt('abc\ndef', 3), { from: 0, to: 3 })

// --- case ops on an explicit range leave surrounding lines alone ---
{
  const text = 'Hello 世界\nsecond LINE'
  const upper = ops.toUpperCase(text, { from: 0, to: 5 })
  assert.equal(upper, 'HELLO 世界\nsecond LINE')
  const lower = ops.toLowerCase(text, { from: 14, to: 22 })
  assert.equal(lower, 'Hello 世界\nsecond line')
}

// --- case ops on the caret's line (no full-document rewrite) ---
{
  const text = 'Alpha 中文\nbravo\nCharlie'
  const range = ops.lineRangeAt(text, 1)
  const upper = ops.toUpperCase(text, range)
  assert.equal(upper, 'ALPHA 中文\nbravo\nCharlie')
  const swap = ops.swapCase(text, range)
  assert.equal(swap, 'aLPHA 中文\nbravo\nCharlie')
  const title = ops.toTitleCase(text, range)
  assert.equal(title, 'Alpha 中文\nbravo\nCharlie')
}

// --- line ops move exactly one line, including a CJK line ---
assert.equal(ops.moveLineUp('一\n二\n三', 2), '二\n一\n三')
assert.equal(ops.moveLineDown('一\n二\n三', 0), '二\n一\n三')
assert.equal(ops.deleteLine('一\n二\n三', 3), '一\n三')
assert.equal(ops.copyLine('一\n二', 0), '一\n一\n二')
assert.equal(ops.insertLineAbove('一\n二', 0), '\n一\n二')
assert.equal(ops.insertLineBelow('一\n二', 0), '一\n\n二')

// --- whole-document ops are explicit and preserve blank-line intent ---
assert.equal(ops.trimTrailingWhitespace('a  \nb\t\n'), 'a\nb\n')
assert.equal(ops.collapseBlankLines('a\n\n\n\nb'), 'a\n\nb')
assert.equal(ops.reverseLines('a\nb\nc'), 'c\nb\na')

// --- URL <-> link conversion: code segments and CJK prose are safe ---
{
  const prose = '看 https://example.com/a?x=1。\n`https://keep.example`\n```\nhttps://code.example\n```'
  const linked = links.convertUrlsToLinks(prose)
  assert.ok(linked.includes('[https://example.com/a?x=1](https://example.com/a?x=1)。'))
  assert.ok(linked.includes('`https://keep.example`'))
  assert.ok(linked.includes('```\nhttps://code.example\n```'))
  assert.equal(links.convertLinksToUrls(linked).includes('[https://example.com'), false)
  assert.ok(links.convertLinksToUrls(linked).includes('https://example.com/a?x=1'))
}
{
  const titled = '[Google](https://google.com)'
  assert.equal(links.convertLinksToUrls(titled), titled)
}

// --- `<url>` autolinks (the rich serializer's form) widen to links too (0.20.1) ---
{
  const autolink = '看 <https://example.com/x> 好'
  const widened = links.convertUrlsToLinks(autolink)
  assert.equal(widened, '看 [https://example.com/x](https://example.com/x) 好')
  // The widened form is a link, so it must survive a second run untouched.
  assert.equal(links.convertUrlsToLinks(widened), widened)
  // And unwrapping gives back the bare URL.
  assert.equal(links.convertLinksToUrls(widened), '看 https://example.com/x 好')
}
// Already-linked URLs are never wrapped again (regression: nested `[…]([url](url))`).
{
  assert.equal(
    links.convertUrlsToLinks('[https://example.com](https://example.com)'),
    '[https://example.com](https://example.com)'
  )
  assert.equal(
    links.convertUrlsToLinks('![shot](https://example.com/i.png)'),
    '![shot](https://example.com/i.png)'
  )
  assert.equal(
    links.convertUrlsToLinks('[doc](https://example.com/a)'),
    '[doc](https://example.com/a)'
  )
  // Raw HTML and code keep their URLs bare.
  assert.equal(
    links.convertUrlsToLinks('<a href="https://example.com">x</a>'),
    '<a href="https://example.com">x</a>'
  )
  assert.equal(links.convertUrlsToLinks('`<https://example.com>`'), '`<https://example.com>`')
}

// Rich-editor Markdown round-trip. Crepe serializes at most one trailing
// newline, so the ending has to be restored from the tab's own text, not from
// the editor's `previous` (TASKS E33).
{
  const { normalizeForRoundTrip, restoreTrailingNewlines } = normalize
  // Blank-line runs between blocks, and the ending, follow the reference.
  assert.equal(normalizeForRoundTrip('aaa\n\nb\n', 'a\n\n\n\nb\n').markdown, 'aaa\n\n\n\nb\n')
  assert.equal(normalizeForRoundTrip('aaa\nbbbX\n', 'aaa\nbbb\n\n').markdown, 'aaa\nbbbX\n\n')
  for (const tail of ['\n', '\n\n', '\n\n\n']) {
    // `previous` is the editor's own serialization, so it only carries one
    // newline whatever the file ends with; without the extra step the tail
    // collapses on the first real edit.
    assert.equal(normalizeForRoundTrip('aaa\nbbbX\n', 'aaa\nbbb\n').markdown, 'aaa\nbbbX\n')
    assert.equal(
      restoreTrailingNewlines(
        normalizeForRoundTrip('aaa\nbbbX\n', 'aaa\nbbb\n').markdown,
        `aaa\nbbb${tail}`
      ),
      `aaa\nbbbX${tail}`
    )
  }
  // A file with no final newline keeps not having one.
  assert.equal(restoreTrailingNewlines('aaa\nbbbX\n', 'aaa\nbbb'), 'aaa\nbbbX')
  // An emptied document, and an original with no body, keep the echo as is
  // instead of inventing a file made only of blank lines.
  assert.equal(restoreTrailingNewlines('', 'a\n\n'), '')
  assert.equal(restoreTrailingNewlines('\n\n', 'a\n\n'), '\n\n')
  assert.equal(restoreTrailingNewlines('hello\n', ''), 'hello\n')
}

console.log('text-ops verification: all assertions passed')
