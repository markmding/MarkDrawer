// Verification for the backend error channel (E41, ADR-082).
//
// The backend sends `[mk:<code>] <detail>`; the sentence lives in the i18n
// tables. Nothing here needs a test runner: the TS modules are transformed with
// the esbuild copy that ships with Vite, the same way
// tools/verify-handoff.mjs does.
//
// Three things are asserted:
//   1. the marker parses, and everything that is not a marker passes through;
//   2. every code the Rust side can emit has a `errors.<code>` entry in both
//      languages (a missing one degrades to raw data, so it must be caught here
//      rather than discovered in the UI);
//   3. no `AppError::Message` call site survives the migration.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'
import { transformSync } from 'esbuild'

const root = new URL('..', import.meta.url)

async function loadTs(relative) {
  const source = readFileSync(new URL(relative, root), 'utf8')
  const { code } = transformSync(source, {
    loader: 'ts',
    format: 'esm',
    target: 'es2022'
  })
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const errors = await loadTs('src/lib/errors.ts')
const { zhCN } = await loadTs('src/lib/i18n/zh-CN.ts')
const { en } = await loadTs('src/lib/i18n/en.ts')

// --- the marker splits into code + detail ---------------------------------
assert.deepEqual(errors.parseBackendError('[mk:file_missing] notes/a.md'), {
  code: 'file_missing',
  detail: 'notes/a.md'
})
assert.deepEqual(
  errors.parseBackendError('[mk:path_empty] '),
  { code: 'path_empty', detail: '' },
  'an empty detail still parses'
)
assert.deepEqual(errors.parseBackendError(new Error('[mk:io] denied')), {
  code: 'io',
  detail: 'denied'
})

// A detail may contain spaces, brackets and its own colons.
assert.deepEqual(errors.parseBackendError('[mk:io] 拒绝访问 (os error 5) [x]'), {
  code: 'io',
  detail: '拒绝访问 (os error 5) [x]'
})

// Everything else is left alone: frontend errors, the conflict stamp, and a
// malformed marker (a code must be snake_case).
for (const value of [
  'plain failure',
  'CONFLICT:1700000000000',
  '[mk:Not A Code] x',
  '[mk:no-close',
  '[mk:] empty code'
]) {
  assert.equal(errors.parseBackendError(value), null, `${value} is not a marker`)
}

// --- localization substitutes the detail, and degrades readably -----------
{
  const lookup = (code) => (code === 'file_missing' ? '文件不存在：{detail}' : undefined)
  assert.equal(
    errors.localizeBackendError('[mk:file_missing] a.md', lookup),
    '文件不存在：a.md'
  )
  assert.equal(
    errors.localizeBackendError('[mk:unknown_code] raw payload', lookup),
    'raw payload',
    'an unknown code falls back to the data, never to a bare marker'
  )
  assert.equal(errors.localizeBackendError('[mk:path_empty] ', lookup), 'path_empty')
  assert.equal(
    errors.localizeBackendError('CONFLICT:1', lookup),
    null,
    'a non-marker leaves the caller to handle it'
  )
  assert.equal(errors.reasonText(new Error('boom')), 'boom')
  assert.equal(errors.reasonText(42), '42')
}

// --- every code the Rust side can emit is translated ----------------------
function rustFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...rustFiles(full))
    else if (name.endsWith('.rs')) out.push(full)
  }
  return out
}

const sourceDir = fileURLToPath(new URL('src-tauri/src', root))
const rustSources = rustFiles(sourceDir)

const codes = new Set()
let messageCalls = 0
/** A `coded(…)` call whose detail is a literal must not smuggle a sentence in. */
const literalDetails = []

for (const file of rustSources) {
  const source = readFileSync(file, 'utf8')
  // `AppError::coded("code", …)` — the only way to raise a coded failure.
  for (const match of source.matchAll(/AppError::coded\(\s*"([a-z0-9_]+)"/g)) {
    codes.add(match[1])
  }
  // A code passed through a local helper (print.rs's `wait_for`).
  for (const match of source.matchAll(/wait_for\(\w+,\s*"([a-z0-9_]+)"\)/g)) {
    codes.add(match[1])
  }
  // The structured variants build their marker in `error.rs`.
  for (const match of source.matchAll(/CODE_PREFIX\}([a-z0-9_]+)\]/g)) {
    codes.add(match[1])
  }
  // `detail` carries data only. A literal detail is checked here; a variable
  // (a path, an OS message) is the caller's business, and a path may well be
  // spelled in Chinese.
  for (const match of source.matchAll(/AppError::coded\(\s*"[a-z0-9_]+"\s*,\s*"([^"]*)"/g)) {
    if (/[\p{Script=Han}]/u.test(match[1])) literalDetails.push(`${file}: ${match[1]}`)
  }
  if (source.includes('AppError::Message')) messageCalls += 1
}

assert.deepEqual(
  literalDetails,
  [],
  'a coded detail must be data, not a sentence — the copy belongs in i18n'
)

assert.equal(
  messageCalls,
  0,
  'AppError::Message is gone; every failure carries a code (E41)'
)
assert.ok(codes.size > 40, `expected the full code list, found ${codes.size}`)
assert.ok(codes.has('file_missing') && codes.has('io'), 'the harvest itself works')

const missing = []
for (const code of [...codes].sort()) {
  const key = `errors.${code}`
  if (typeof zhCN[key] !== 'string') missing.push(`zh-CN: ${key}`)
  if (typeof en[key] !== 'string') missing.push(`en: ${key}`)
}
assert.deepEqual(missing, [], 'every emitted code has copy in both languages')

// The reverse direction: an `errors.*` entry with no emitter is stale copy that
// looks translated but can never appear.
const stray = Object.keys(zhCN)
  .filter((key) => key.startsWith('errors.'))
  .filter((key) => !codes.has(key.slice('errors.'.length)))
assert.deepEqual(stray, [], 'no translation without an emitter')

// A detail-carrying template must not be handed an empty payload unnoticed.
for (const code of [...codes].sort()) {
  const key = `errors.${code}`
  assert.equal(
    zhCN[key].includes('{detail}'),
    en[key].includes('{detail}'),
    `zh-CN and en disagree about whether ${key} has a detail`
  )
}

console.log(`verify-error-text: ok (${codes.size} codes)`)
