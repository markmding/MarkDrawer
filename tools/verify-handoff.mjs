// Verification for the 预览 ⇄ 源码 hand-off rules (ADR-081).
//
// No test runner is added to the app: this script transforms the TS module with
// the esbuild copy that ships with Vite and asserts in Node, the same way
// tools/verify-text-ops.mjs does. Run it after touching
// src/lib/editor/caret-bridge.ts.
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

const bridge = await loadTs('../src/lib/editor/caret-bridge.ts')

// --- a hint is consumed exactly once ---------------------------------------
{
  bridge.rememberHandoff('once', { caret: { from: 4, to: 9 }, anchor: 2 })
  assert.deepEqual(bridge.takeHandoff('once'), {
    caret: { from: 4, to: 9 },
    anchor: 2
  })
  assert.equal(bridge.takeHandoff('once'), null, 'the hint is not replayable')
}

// --- offsets are normalised before they are stored -------------------------
{
  bridge.rememberHandoff('norm', { caret: { from: -5, to: -1 }, anchor: -3 })
  assert.deepEqual(
    bridge.takeHandoff('norm'),
    { caret: { from: 0, to: 0 }, anchor: null },
    'negative offsets clamp to 0 and a negative anchor is dropped'
  )

  bridge.rememberHandoff('norm', { caret: { from: 7, to: 3 }, anchor: 3.7 })
  assert.deepEqual(
    bridge.takeHandoff('norm'),
    { caret: { from: 7, to: 7 }, anchor: 3 },
    'an inverted range collapses onto its start and the anchor floors'
  )

  bridge.rememberHandoff('norm', { caret: { from: 1, to: 2 }, anchor: Number.NaN })
  assert.deepEqual(bridge.takeHandoff('norm'), {
    caret: { from: 1, to: 2 },
    anchor: null
  })
}

// --- an empty hint is dropped, and an old one is replaced ------------------
{
  bridge.rememberHandoff('empty', { caret: { from: 1, to: 3 }, anchor: null })
  bridge.rememberHandoff('empty', { caret: null, anchor: null })
  assert.equal(
    bridge.takeHandoff('empty'),
    null,
    'recording an empty hint clears the stale one instead of leaving it behind'
  )

  bridge.rememberHandoff('gone', { caret: { from: 1, to: 1 }, anchor: null })
  bridge.forgetHandoff('gone')
  assert.equal(bridge.takeHandoff('gone'), null, 'a closed tab leaves no hint')
}

// --- the visible text of a Markdown line ----------------------------------
assert.equal(bridge.plainLineText('# 标题 **粗** [链接](https://example.com)'), '标题 粗 链接')
assert.equal(bridge.plainLineText('- [x] 完成'), '完成')
assert.equal(bridge.plainLineText('> 引用 `code`'), '引用 code')
assert.equal(bridge.plainLineText('  | 列 A | 列 B |'), '| 列 A | 列 B |')

/**
 * Stand-in for a ProseMirror document: `blockPositionForOffset` only uses
 * `doc.forEach(fn)` and each node's `textContent`.
 */
const fakeDoc = (blocks) => ({
  forEach: (fn) => blocks.forEach(([text, pos]) => fn({ textContent: text }, pos))
})

// --- a Markdown offset lands on the block that shows the same line --------
{
  const markdown = '# 标题 A\n\n段落\n\n## 标题 B\n'
  const doc = fakeDoc([
    ['标题 A', 0],
    ['段落', 10],
    ['标题 B', 20]
  ])
  assert.equal(bridge.blockPositionForOffset(doc, markdown, 0), 0, 'the first heading')
  assert.equal(bridge.blockPositionForOffset(doc, markdown, 9), 10, 'a plain paragraph')
  assert.equal(bridge.blockPositionForOffset(doc, markdown, 13), 20, 'a later heading')
  // Both offsets sit inside the same block, so the block-level result is stable.
  assert.equal(bridge.blockPositionForOffset(doc, markdown, 20), 20)
  assert.equal(
    bridge.blockPositionForOffset(doc, markdown, markdown.length),
    20,
    'an offset at the very end still lands on the last block, not the start'
  )
}

// --- repeated lines are disambiguated by their occurrence -----------------
{
  const markdown = '简介\n\n正文\n\n简介\n'
  const doc = fakeDoc([
    ['简介', 0],
    ['正文', 10],
    ['简介', 20]
  ])
  assert.equal(bridge.blockPositionForOffset(doc, markdown, 0), 0, 'first 简介')
  assert.equal(bridge.blockPositionForOffset(doc, markdown, 8), 20, 'second 简介')
}

// --- a table row matches its rendered cells -------------------------------
{
  const markdown = '| 列 A | 列 B |\n| --- | --- |\n'
  const doc = fakeDoc([['列 A列 B', 5]])
  assert.equal(
    bridge.blockPositionForOffset(doc, markdown, 0),
    5,
    'punctuation-free keys pair a table row with its cells'
  )
}

// --- an unmatchable offset degrades to the document start ----------------
{
  const doc = fakeDoc([['段落', 0]])
  assert.equal(
    bridge.blockPositionForOffset(doc, '\n\n\n', 2),
    0,
    'blank lines fall back to the first block'
  )
}

console.log('verify-handoff: ok')
