// Verification for the session-record helpers behind 「启动时恢复标签」.
//
// Unlike the other scripts this one bundles instead of transforming a single
// file: `session.ts` pulls in the encoding catalogue and the settings bridge, and
// a data-URL import cannot resolve relative specifiers. esbuild already ships
// with Vite, so bundling adds nothing to the toolchain.
import { buildSync } from 'esbuild'
import { strict as assert } from 'node:assert'
import { fileURLToPath } from 'node:url'

function loadBundle(entry) {
  const result = buildSync({
    stdin: {
      contents: `export * from ${JSON.stringify(entry)}`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      sourcefile: 'verify-session-entry.ts',
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    write: false,
    target: 'es2022',
    platform: 'neutral',
    logLevel: 'silent'
  })
  const code = result.outputFiles[0].text
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const session = await loadBundle('./src/lib/session')
const { parseSession, restoredEncoding } = session

const record = (tabs, extra = {}) =>
  JSON.stringify({ version: 1, drawerRoot: null, active: null, tabs, savedAt: 1, ...extra })

// --- a record written before E30 carries no encoding and still parses ---
{
  const parsed = parseSession(record([{ path: 'C:/notes/a.md', mode: 'source' }]))
  assert.ok(parsed)
  assert.equal(parsed.tabs.length, 1)
  assert.deepEqual(parsed.tabs[0], { path: 'C:/notes/a.md', mode: 'source' })
  assert.equal('encoding' in parsed.tabs[0], false)
  assert.equal(restoredEncoding(parsed.tabs[0], 123), null)
}

// --- a locked UTF-8 target keeps its BOM flag ---
{
  const parsed = parseSession(
    record([{ path: 'C:/a.md', mode: 'wysiwyg', encoding: 'utf8', bom: true, mtime: 42 }])
  )
  assert.deepEqual(parsed.tabs[0], {
    path: 'C:/a.md',
    mode: 'wysiwyg',
    encoding: 'utf8',
    bom: true,
    mtime: 42
  })
  assert.deepEqual(restoredEncoding(parsed.tabs[0], 42), { encoding: 'utf8', bom: true })
}

// --- BOM belongs to UTF-8 only, whatever the file says ---
{
  const parsed = parseSession(
    record([{ path: 'C:/a.md', mode: 'wysiwyg', encoding: 'gbk', bom: true, mtime: 42 }])
  )
  assert.equal(parsed.tabs[0].bom, false)
  assert.deepEqual(restoredEncoding(parsed.tabs[0], 42), { encoding: 'gbk', bom: false })
}

// --- an unknown label is dropped, never forwarded to read_doc_as ---
{
  for (const bogus of ['koi8-r', 'utf-16', '', 42, null]) {
    const parsed = parseSession(
      record([{ path: 'C:/a.md', mode: 'wysiwyg', encoding: bogus, mtime: 42 }])
    )
    assert.equal('encoding' in parsed.tabs[0], false)
    assert.equal(restoredEncoding(parsed.tabs[0], 42), null)
  }
}

// --- every offered id survives the round trip ---
{
  const ids = ['utf8', 'gbk', 'gb18030', 'big5', 'shift_jis', 'euc-jp', 'euc-kr', 'ansi']
  for (const id of ids) {
    const parsed = parseSession(
      record([{ path: 'C:/a.md', mode: 'wysiwyg', encoding: id, mtime: 1 }])
    )
    assert.equal(parsed.tabs[0].encoding, id)
    assert.deepEqual(restoredEncoding(parsed.tabs[0], 1), { encoding: id, bom: false })
  }
}

// --- a lock without a usable stamp never applies ---
{
  const parsed = parseSession(record([{ path: 'C:/a.md', mode: 'wysiwyg', encoding: 'gbk' }]))
  assert.equal(parsed.tabs[0].mtime, null)
  assert.equal(restoredEncoding(parsed.tabs[0], 7), null)
}

// --- a file somebody else rewrote falls back to detection ---
{
  const tab = { path: 'C:/a.md', mode: 'wysiwyg', encoding: 'gbk', bom: false, mtime: 42 }
  assert.equal(restoredEncoding(tab, 43), null)
  assert.equal(restoredEncoding(tab, null), null)
  assert.equal(restoredEncoding({ ...tab, mtime: null }, 42), null)
  assert.deepEqual(restoredEncoding(tab, 42), { encoding: 'gbk', bom: false })
}

// --- the rest of the record is still validated the way it always was ---
{
  assert.equal(parseSession(null), null)
  assert.equal(parseSession('not json'), null)
  assert.equal(parseSession('{"version":2,"tabs":[]}'), null)
  assert.equal(parseSession('[]'), null)
  assert.deepEqual(parseSession(record('nope')).tabs, [])
  assert.deepEqual(parseSession(record([{ path: 'mark-drawer://demo/a.md', mode: 'wysiwyg' }])).tabs, [])
  assert.deepEqual(parseSession(record([{ path: 'C:/a.md', mode: 'nope' }])).tabs[0].mode, 'wysiwyg')
}

console.log('session: ok')
