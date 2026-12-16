// Verification for the pure find/replace history helpers behind the find bar.
// Same approach as the other scripts: transform the TS module with the esbuild
// copy that ships with Vite and assert in Node. No test runner is added.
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

const history = await loadTs('../src/lib/find-history.ts')
const { FIND_HISTORY_LIMIT, FIND_HISTORY_TEXT_MAX } = history

const texts = (list) => list.map((entry) => entry.text)
const pinned = (list) => list.filter((entry) => entry.pinned)

// --- normalize: shape, duplicates, whitespace-only, cap ---
{
  const raw = {
    query: [
      { text: 'alpha', pinned: false },
      { text: 'beta', pinned: true },
      { text: 'alpha', pinned: true }, // duplicate text is dropped, first wins
      { text: '   ', pinned: false }, // whitespace-only is not a keyword
      { text: 42, pinned: false }, // non-string
      null,
      { text: 'gamma', pinned: 'yes' } // pinned must be a boolean
    ],
    replacement: 'not-an-array'
  }
  const out = history.normalizeFindHistory(raw)
  assert.deepEqual(texts(out.query), ['beta', 'alpha', 'gamma'])
  // pinned rows come first, and only `true` counts
  assert.deepEqual(pinned(out.query).map((entry) => entry.text), ['beta'])
  assert.deepEqual(out.replacement, [])
  assert.deepEqual(history.normalizeFindHistory(null), { query: [], replacement: [] })
  assert.deepEqual(history.normalizeFindHistory({ query: [], replacement: [] }), {
    query: [],
    replacement: []
  })
}

// --- cap: 20 entries per field, pinned rows are not pushed out first ---
{
  const query = Array.from({ length: 25 }, (_, index) => ({ text: `t${index}`, pinned: false }))
  const normalized = history.normalizeFindHistory({ query })
  assert.equal(normalized.query.length, FIND_HISTORY_LIMIT)
  // The pinned entry is added last, so it must survive the cap.
  const withPin = history.normalizeFindHistory({
    query: [...query, { text: 'keep', pinned: true }]
  })
  assert.equal(withPin.query.length, FIND_HISTORY_LIMIT)
  assert.equal(withPin.query[0].text, 'keep')
}

// --- remember: newest first, dedupe, pin preserved, no-op when already first ---
{
  let list = history.emptyFindHistory().query
  list = history.rememberFindTerm(list, 'alpha')
  list = history.rememberFindTerm(list, 'beta')
  assert.deepEqual(texts(list), ['beta', 'alpha'])
  list = history.rememberFindTerm(list, 'alpha')
  assert.deepEqual(texts(list), ['alpha', 'beta'])

  // Same first unpinned entry: the settings store skips the write.
  assert.equal(history.rememberFindTerm(list, 'alpha'), list)

  // A pinned entry stays pinned when remembered again.
  const pinnedList = history.toggleFindPin(list, 'beta')
  assert.equal(history.rememberFindTerm(pinnedList, 'beta')[0].pinned, true)

  // Whitespace-only and empty terms are ignored.
  assert.equal(history.rememberFindTerm(list, '   '), list)
  assert.equal(history.rememberFindTerm(list, ''), list)

  // Text is clipped to the stored maximum.
  const long = 'x'.repeat(FIND_HISTORY_TEXT_MAX + 50)
  assert.equal(history.rememberFindTerm([], long)[0].text.length, FIND_HISTORY_TEXT_MAX)
}

// --- pin groups the list; clear keeps pinned rows ---
{
  let list = ['a', 'b', 'c'].reduce((acc, text) => history.rememberFindTerm(acc, text), [])
  list = history.toggleFindPin(list, 'c') // c becomes the newest anyway
  list = history.toggleFindPin(list, 'a')
  // Pinned rows keep their recency order: c was already newer than a.
  assert.deepEqual(texts(list), ['c', 'a', 'b'])
  assert.deepEqual(texts(history.clearFindHistory(list)), ['c', 'a'])
  assert.equal(history.unpinnedFindCount(list), 1)
  assert.equal(history.unpinnedFindCount(history.clearFindHistory(list)), 0)

  // Removing one row keeps the rest, pinned or not.
  assert.deepEqual(texts(history.removeFindTerm(list, 'c')), ['a', 'b'])
  // Toggling an unknown term changes nothing.
  assert.deepEqual(texts(history.toggleFindPin(list, 'missing')), ['c', 'a', 'b'])
}

console.log('find-history verification: all assertions passed')
