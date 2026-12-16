// Regenerates the shipped brand icons from the source image at the repository
// root: `tauri icon` into a temp dir, keep only the seven desktop files, copy
// `128x128@2x.png` over `src/assets/logo.png`, then run `icons-check.mjs`.
//
// Explicit command only (`npm run icons:sync`), never part of `verify`/`build`:
// it writes the repository. `npm run icons` stays the separate placeholder
// generator and must never be part of this flow.
//
// Why it exists (TASKS E45): `tools/icons-check.mjs` can only *detect* a stale
// icon set. Syncing used to be a hand-run `npx tauri icon MarkDrawer-icon.png`
// plus "delete android/ios/Appx output, copy the @2x tile over the logo", which
// is exactly the sequence people forget a step of.
//
// `tauri icon` is invoked through the local `@tauri-apps/cli` dependency, never
// through `npx`: npx would reach the network for a missing package.
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const source = process.argv[2] ? resolve(process.argv[2]) : join(root, 'MarkDrawer-icon.png')
const iconsDir = join(root, 'src-tauri', 'icons')
const logoPath = join(root, 'src', 'assets', 'logo.png')

/** The desktop set `tauri.conf.json` bundles, and nothing else. */
const DESKTOP_ICONS = [
  '32x32.png',
  '64x64.png',
  '128x128.png',
  '128x128@2x.png',
  'icon.png',
  'icon.ico',
  'icon.icns'
]

/**
 * Canonical ICNS entry order. `tauri icon` walks a hash map, so two runs on the
 * same input emit the same entries in a different order — which turns an
 * otherwise no-op sync into a diff on every run. Sorting by type says nothing
 * about the artwork and every ICNS reader selects entries by tag, not position.
 */
const ICNS_ORDER = ['ic07', 'ic08', 'ic09', 'ic10', 'ic11', 'ic12', 'ic13', 'ic14', 'is32', 's8mk', 'il32', 'l8mk']

function fail(message) {
  console.error(`icons-sync: ${message}`)
  process.exit(1)
}

function isPlaceholderDir(dir) {
  try {
    const types = new Set()
    const buf = readFileSync(join(dir, 'icon.icns'))
    let off = 8
    while (off + 8 <= buf.length) {
      const type = buf.toString('ascii', off, off + 4)
      const length = buf.readUInt32BE(off + 4)
      if (length < 8 || off + length > buf.length) break
      types.add(type)
      off += length
    }
    // The placeholder generator writes five PNG types and no BMP/mask pairs.
    return !types.has('s8mk') && !types.has('l8mk')
  } catch {
    return false
  }
}

/** Rebuilds the ICNS with [`ICNS_ORDER`] applied; unknown tags keep their order. */
function normalizeIcns(buf, label) {
  if (buf.toString('ascii', 0, 4) !== 'icns') {
    console.warn(`icons-sync: ${label} 不是 ICNS，保持原样`)
    return buf
  }
  const entries = []
  let off = 8
  while (off + 8 <= buf.length) {
    const type = buf.toString('ascii', off, off + 4)
    const length = buf.readUInt32BE(off + 4)
    if (!/^[A-Za-z0-9 ]{4}$/.test(type) || length < 8 || off + length > buf.length) {
      console.warn(`icons-sync: ${label} 条目结构无法解析，保持原样`)
      return buf
    }
    entries.push({ type, body: buf.subarray(off + 8, off + length) })
    off += length
  }
  const rank = (type) => {
    const index = ICNS_ORDER.indexOf(type)
    return index === -1 ? ICNS_ORDER.length : index
  }
  const ordered = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank(a.entry.type) - rank(b.entry.type) || a.index - b.index)
    .map((item) => item.entry)

  const total = ordered.reduce((sum, entry) => sum + 8 + entry.body.length, 8)
  const out = Buffer.alloc(total)
  out.write('icns', 0, 'ascii')
  out.writeUInt32BE(total, 4)
  let cursor = 8
  for (const entry of ordered) {
    out.write(entry.type, cursor, 'ascii')
    out.writeUInt32BE(8 + entry.body.length, cursor + 4)
    entry.body.copy(out, cursor + 8)
    cursor += 8 + entry.body.length
  }
  return out
}

if (!existsSync(source)) fail(`找不到根图标：${source}`)
if (!statSync(source).isFile()) fail(`根图标不是文件：${source}`)

const tauriCli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
if (!existsSync(tauriCli)) {
  fail('缺少 @tauri-apps/cli：先运行 npm ci（本脚本不会自己去下载 CLI）')
}

const staging = mkdtempSync(join(tmpdir(), 'markdrawer-icons-'))
try {
  console.log(`icons-sync: ${source} → 临时目录（tauri icon）`)
  try {
    execFileSync(process.execPath, [tauriCli, 'icon', source, '--output', staging], {
      cwd: root,
      stdio: 'inherit'
    })
  } catch {
    fail('tauri icon 执行失败')
  }

  for (const name of DESKTOP_ICONS) {
    if (!existsSync(join(staging, name))) fail(`tauri icon 没有产出 ${name}`)
  }

  // A directory that still holds the placeholder tiles means someone ran
  // `npm run icons` by mistake; overwriting it with real artwork is the point
  // of this command, but say so instead of doing it quietly.
  if (isPlaceholderDir(iconsDir)) {
    console.warn('icons-sync: 目标目录里是占位图（npm run icons 的输出），本次会全部替换为品牌图标')
  }

  const written = []
  for (const name of DESKTOP_ICONS) {
    const bytes =
      name === 'icon.icns'
        ? normalizeIcns(readFileSync(join(staging, name)), name)
        : readFileSync(join(staging, name))
    writeFileSync(join(iconsDir, name), bytes)
    written.push(name)
  }

  // Anything the bundle does not reference is android/ios/Appx output that would
  // otherwise sit in the repository until the next person wonders what it is.
  for (const entry of readdirSync(iconsDir)) {
    if (DESKTOP_ICONS.includes(entry)) continue
    rmSync(join(iconsDir, entry), { recursive: true, force: true })
    console.log(`icons-sync: 删除非桌面产物 src-tauri/icons/${entry}`)
  }

  copyFileSync(join(iconsDir, '128x128@2x.png'), logoPath)
  written.push('src/assets/logo.png')

  console.log(`icons-sync: 已写入 ${written.length} 个文件`)
  for (const name of written) console.log(`  - ${name}`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}

// The gate is the last word: it validates sizes, the ICO/ICNS structure and the
// logo copy. Freshness is skipped here — these files are uncommitted until the
// author commits them, so `npm run verify` is what re-checks it afterwards.
console.log('icons-sync: 运行 icons-check（跳过未提交期间必然失败的派生新鲜度检查）')
try {
  execFileSync(process.execPath, [join(root, 'tools', 'icons-check.mjs'), '--no-freshness'], {
    cwd: root,
    stdio: 'inherit'
  })
} catch {
  fail('icons-check 未通过，见上方的具体问题')
}
