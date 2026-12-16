// Checks that the shipped brand icons are consistent with the source image at the
// repository root, and that they are the real brand icons rather than the
// placeholder tiles produced by `tools/gen-icons.mjs`.
//
// Read-only: it never writes. Run it with `npm run icons:check`; it is part of
// `npm run verify`, so `npm run build`, CI and both packaging scripts cover it.
//
// `--no-freshness` skips the last block (derived files older than the source
// image, judged by git commit dates). `tools/icons-sync.mjs` needs that: the
// files it just rewrote are uncommitted, so their last *commit* is still the old
// one and the freshness rule would fail a sync that is actually correct. The
// full check runs again on the commit, which is where that rule belongs.
//
// Why it exists: `npm run icons` regenerates PLACEHOLDER icons drawn in code, so
// running it after a brand refresh silently replaces the shipped artwork. The
// real sync step is `npx tauri icon MarkDrawer-icon.png` plus copying
// `128x128@2x.png` over `src/assets/logo.png` (see AGENTS.md).
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const skipFreshness = process.argv.includes('--no-freshness')
const problems = []
const fail = (message) => problems.push(message)

function read(relative) {
  try {
    return readFileSync(join(root, relative))
  } catch {
    fail(`缺少文件：${relative}`)
    return null
  }
}

function png(buf, label) {
  if (!buf) return null
  if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    fail(`${label} 不是 PNG`)
    return null
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    depth: buf[24],
    color: buf[25],
    interlace: buf[28],
    chunks: chunkTypes(buf),
    bytes: buf
  }
}

function chunkTypes(buf) {
  const types = []
  let off = 8
  while (off + 12 <= buf.length) {
    const length = buf.readUInt32BE(off)
    types.push(buf.toString('ascii', off + 4, off + 8))
    off += 12 + length
    if (types.at(-1) === 'IEND') break
  }
  return types
}

// --- expected geometry -------------------------------------------------------
const source = png(read('MarkDrawer-icon.png'), 'MarkDrawer-icon.png')
if (source) {
  if (source.width !== source.height) fail(`根图标必须是正方形，实际 ${source.width}x${source.height}`)
  if (source.depth !== 8 || source.color !== 6) {
    fail('根图标必须是 8 位 RGBA（PNG 颜色类型 6），否则 tauri icon 会丢掉透明通道')
  }
  if (source.width < 512) fail(`根图标至少 512px（要能产出 512 与 1024 档），实际 ${source.width}px`)
}

const expected = {
  'src-tauri/icons/32x32.png': 32,
  'src-tauri/icons/64x64.png': 64,
  'src-tauri/icons/128x128.png': 128,
  'src-tauri/icons/128x128@2x.png': 256,
  'src-tauri/icons/icon.png': 512,
  'src/assets/logo.png': 256
}
const images = {}
for (const [path, size] of Object.entries(expected)) {
  const info = png(read(path), path)
  if (!info) continue
  images[path] = info
  if (info.width !== size || info.height !== size) {
    fail(`${path} 应为 ${size}x${size}，实际 ${info.width}x${info.height}`)
  }
  if (info.depth !== 8 || info.color !== 6) fail(`${path} 必须是 8 位 RGBA`)
  if (info.interlace !== 0) fail(`${path} 不应是隔行（Adam7）PNG，小尺寸解码器支持不全`)
}

// AGENTS: the in-app mark is a copy of the @2x tile, byte for byte.
const at2x = images['src-tauri/icons/128x128@2x.png']
const logo = images['src/assets/logo.png']
if (at2x && logo) {
  const a = createHash('sha256').update(at2x.bytes).digest('hex')
  const b = createHash('sha256').update(logo.bytes).digest('hex')
  if (a !== b) fail('src/assets/logo.png 与 src-tauri/icons/128x128@2x.png 不一致：复制 @2x 覆盖它（见 AGENTS 的 Brand naming）')
}

// --- ICO structure -----------------------------------------------------------
const icoBytes = read('src-tauri/icons/icon.ico')
if (icoBytes) {
  const reserved = icoBytes.readUInt16LE(0)
  const type = icoBytes.readUInt16LE(2)
  const count = icoBytes.readUInt16LE(4)
  if (reserved !== 0 || type !== 1) fail('icon.ico 头不是 ICON 类型（reserved=0, type=1）')
  const entries = []
  for (let i = 0; i < count; i++) {
    const o = 6 + i * 16
    if (o + 16 > icoBytes.length) {
      fail('icon.ico 目录项越界')
      break
    }
    const width = icoBytes[o] === 0 ? 256 : icoBytes[o]
    const height = icoBytes[o + 1] === 0 ? 256 : icoBytes[o + 1]
    const bytes = icoBytes.readUInt32LE(o + 8)
    const offset = icoBytes.readUInt32LE(o + 12)
    entries.push({
      width,
      height,
      planes: icoBytes.readUInt16LE(o + 4),
      bpp: icoBytes.readUInt16LE(o + 6),
      bytes,
      offset,
      png: icoBytes.subarray(offset, offset + 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    })
  }
  const sizes = entries.map((e) => e.width).sort((a, b) => a - b)
  const want = [16, 24, 32, 48, 64, 256]
  if (JSON.stringify(sizes) !== JSON.stringify(want)) {
    fail(`icon.ico 尺寸档应为 ${want.join('/')}，实际 ${sizes.join('/') || '空'}`)
    if (JSON.stringify(sizes) === JSON.stringify([16, 32, 48, 64, 128, 256])) {
      fail('这看起来是 tools/gen-icons.mjs 的占位图（128 档 + 无 24 档）：请改用 npx tauri icon MarkDrawer-icon.png')
    }
  }
  for (const entry of entries) {
    if (entry.offset + entry.bytes > icoBytes.length) fail('icon.ico 条目指向文件之外')
    if (entry.bpp !== 32) fail(`icon.ico ${entry.width}x${entry.height} 不是 32 位`)
  }
  const big = entries.find((e) => e.width === 256)
  if (big && !big.png) fail('icon.ico 的 256 档应为内嵌 PNG（现代 Windows 通知区/任务栏用它）')
  if (big && at2x) {
    const embedded = icoBytes.subarray(big.offset, big.offset + big.bytes)
    if (Buffer.compare(embedded, at2x.bytes) !== 0) {
      fail('icon.ico 的 256 档与 src-tauri/icons/128x128@2x.png 不一致：图标只重生成了一部分')
    }
  }
}

// --- ICNS structure ----------------------------------------------------------
const icns = read('src-tauri/icons/icon.icns')
if (icns) {
  if (icns.toString('ascii', 0, 4) !== 'icns') fail('icon.icns magic 不是 "icns"')
  else if (icns.readUInt32BE(4) !== icns.length) {
    fail(`icon.icns 声明长度 ${icns.readUInt32BE(4)} 与实际 ${icns.length} 不符`)
  } else {
    const types = []
    let off = 8
    while (off + 8 <= icns.length && types.length < 32) {
      const type = icns.toString('ascii', off, off + 4)
      const length = icns.readUInt32BE(off + 4)
      if (!/^[A-Za-z0-9 ]{4}$/.test(type) || length < 8 || off + length > icns.length) break
      types.push(type)
      off += length
    }
    // `tauri icon` writes PNG sizes plus the BMP/mask legacy pairs; the placeholder
    // generator writes five PNG types and no masks.
    const masks = types.filter((t) => t === 's8mk' || t === 'l8mk')
    if (types.length === 0) fail('icon.icns 解析不出任何条目')
    if (masks.length === 0) {
      fail('icon.icns 缺少 is32/il32 的掩码项（s8mk/l8mk）：这看起来是占位图生成器的输出')
    }
  }
}

// --- derivation freshness ----------------------------------------------------
// The derived files must not be older than the last change to the source image.
// Commit dates, not filesystem mtimes: `git restore`/checkout rewrites mtimes
// without changing content, which would otherwise cry wolf (that exact false
// positive happened when this check was written).
if (source && skipFreshness) {
  console.log('icons-check: 跳过派生新鲜度检查（--no-freshness）')
} else if (source) {
  const committedAt = (path) => {
    try {
      const out = execFileSync('git', ['log', '-1', '--format=%ct', '--', path], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim()
      return out ? Number(out) * 1000 : null
    } catch {
      return null
    }
  }
  const sourceTime = committedAt('MarkDrawer-icon.png')
  if (sourceTime === null) {
    console.log('icons-check: 未找到 git 历史（源码包？），跳过派生新鲜度检查')
  } else {
    const derived = [
      'src-tauri/icons',
      'src/assets/logo.png'
    ]
    for (const path of derived) {
      const time = committedAt(path)
      if (time === null) {
        fail(`${path} 没有提交记录，无法确认它是从根图标生成的`)
        continue
      }
      if (time < sourceTime) {
        fail(
          `${path} 的最后一次提交（${new Date(time).toLocaleDateString()}）早于 MarkDrawer-icon.png（${new Date(sourceTime).toLocaleDateString()}）：` +
            '请跑 npx tauri icon MarkDrawer-icon.png，只保留桌面尺寸并把 128x128@2x.png 复制到 src/assets/logo.png'
        )
      }
    }
  }
}

if (problems.length) {
  console.error('图标一致性检查失败：')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log('icons-check: all assertions passed')
