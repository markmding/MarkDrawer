// MARK#EZVE.COM
// Builds the portable Windows release:
//   MarkDrawer_Portable_<version>.7z
//     MarkDrawer/MarkDrawer.exe
//     MarkDrawer/themes/
//     MarkDrawer/templates/
//
// Run after `npm run desktop:build` (or `tauri build --no-bundle`):
//   npm run package:portable
//
// The release exe must be newer than every source/build input. This stops a
// forgotten rebuild from silently shipping a stale binary.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version
const exeName = 'MarkDrawer.exe'
const archiveName = `MarkDrawer_Portable_${version}`
// Artifacts live next to the repository (not inside it) by default; override
// with MARKDRAWER_OUT.
const outDir = process.env.MARKDRAWER_OUT ?? resolve(root, '..', 'markup-artifacts')

const builtExe = join(root, 'src-tauri', 'target', 'release', 'mark-drawer.exe')
if (!existsSync(builtExe)) {
  console.error(`缺少 release 产物：${builtExe}`)
  console.error('请先运行 npm run desktop:build（或 tauri build --no-bundle）')
  process.exit(1)
}

// Inputs embedded in, or shipped next to, the exe. `dist` is deliberately
// omitted: it is regenerated from `src` by `beforeBuildCommand`, so comparing
// source mtimes already catches real changes without treating a later
// verification build as a stale release.
const FRESHNESS_INPUTS = [
  'package.json',
  'package-lock.json',
  'index.html',
  'vite.config.ts',
  'svelte.config.js',
  'tsconfig.json',
  // The brand source image: shipping icons derived from an older copy of it is a
  // release-correctness bug, so a newer root image must block packaging until
  // `npx tauri icon` regenerates them (`npm run icons:check` explains the gap).
  'MarkDrawer-icon.png',
  'src',
  'src-tauri/src',
  'src-tauri/themes',
  'src-tauri/templates',
  'src-tauri/icons',
  'src-tauri/capabilities',
  'src-tauri/windows',
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
  'src-tauri/build.rs',
  'src-tauri/tauri.conf.json'
]
const SKIP_DIRS = new Set(['node_modules', 'target', 'gen'])

function newestFile(path) {
  if (!existsSync(path)) return null
  const stat = statSync(path)
  if (stat.isFile()) return { path, mtimeMs: stat.mtimeMs }

  let newest = null
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
    const found = newestFile(join(path, entry.name))
    if (found && (!newest || found.mtimeMs > newest.mtimeMs)) newest = found
  }
  return newest
}

let newest = null
for (const input of FRESHNESS_INPUTS) {
  const found = newestFile(join(root, input))
  if (found && (!newest || found.mtimeMs > newest.mtimeMs)) newest = found
}

const exeMtime = statSync(builtExe).mtimeMs
// Filesystem timestamps can be coarse; allow a one-second window.
if (newest && newest.mtimeMs > exeMtime + 1000) {
  console.error('release 产物已过期，拒绝打包旧 exe。')
  console.error(`最新的输入文件：${relative(root, newest.path)}`)
  console.error(`  修改时间：${new Date(newest.mtimeMs).toLocaleString()}`)
  console.error(`  exe 构建时间：${new Date(exeMtime).toLocaleString()}`)
  console.error('请先运行 npm run desktop:build（或 tauri build --no-bundle）')
  process.exit(1)
}

// The brand icons must match their source image before anything ships. This runs
// here as well as inside `npm run verify` so packaging an already-built exe is
// still gated.
execFileSync(process.execPath, [join(root, 'tools', 'icons-check.mjs')], { stdio: 'inherit' })

mkdirSync(outDir, { recursive: true })

// The portable release is a single archive now; remove standalone exes that
// older versions of this script left in the output directory.
for (const legacy of ['MarkDrawer.exe', 'MarkDrawer_Portable.exe']) {
  rmSync(join(outDir, legacy), { force: true })
}

// Everything the archive needs, staged exactly as it should appear after unzip.
const stageParent = mkdtempSync(join(tmpdir(), 'markdrawer-portable-'))
const stage = join(stageParent, 'MarkDrawer')
mkdirSync(stage, { recursive: true })
copyFileSync(builtExe, join(stage, exeName))
cpSync(join(root, 'src-tauri', 'themes'), join(stage, 'themes'), { recursive: true })
cpSync(join(root, 'src-tauri', 'templates'), join(stage, 'templates'), { recursive: true })

function findSevenZip() {
  if (process.env.SEVEN_ZIP && existsSync(process.env.SEVEN_ZIP)) return process.env.SEVEN_ZIP
  const candidates = [
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
    '7z'
  ]
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['i'], { stdio: 'ignore' })
      return candidate
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

let archivePath
const sevenZip = findSevenZip()
try {
  if (sevenZip) {
    archivePath = join(outDir, `${archiveName}.7z`)
    rmSync(archivePath, { force: true })
    // Archive the `MarkDrawer/` folder itself so the zip/7z has one clean root.
    execFileSync(sevenZip, ['a', '-t7z', '-mx=9', '-y', archivePath, 'MarkDrawer'], {
      cwd: stageParent,
      stdio: 'inherit'
    })
  } else {
    // 7-Zip is not installed: fall back to a plain zip, same base name.
    archivePath = join(outDir, `${archiveName}.zip`)
    rmSync(archivePath, { force: true })
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${stage}' -DestinationPath '${archivePath}' -Force`
      ],
      { stdio: 'inherit' }
    )
  }
} finally {
  rmSync(stageParent, { recursive: true, force: true })
}

function writeChecksum(file) {
  const hash = createHash('sha256').update(readFileSync(file)).digest('hex')
  const sidecar = `${file}.sha256`
  writeFileSync(sidecar, `${hash}  ${basename(file)}\n`)
  console.log(`校验和：${sidecar}`)
}

writeChecksum(archivePath)

const kb = (path) => (statSync(path).size / 1024).toFixed(0)
console.log(`\n便携版压缩包：${archivePath} (${kb(archivePath)} KB)`)
console.log('包含：MarkDrawer/MarkDrawer.exe、MarkDrawer/themes/、MarkDrawer/templates/')
