#!/usr/bin/env node
// MARK#EZVE.COM
/**
 * Version maintenance for MarkDrawer.
 *
 * package.json is the single source of truth. This script keeps the other
 * places in sync and fails the build when they drift:
 *   - src-tauri/Cargo.toml                    (crate version)
 *   - package-lock.json / src-tauri/Cargo.lock (lockfile versions)
 *   - src-tauri/tauri.conf.json               (must point at ../package.json)
 *   - docs/CHANGELOG.md                       (needs a heading per version)
 *
 * Usage:
 *   node tools/version.mjs check
 *   node tools/version.mjs release-check  # 打包门禁：版本必须高于最新 v* 标签
 *   node tools/version.mjs dev        # 0.4.0      → 0.4.0-dev.1
 *                                     # 0.4.0-dev.1 → 0.4.0-dev.2
 *   node tools/version.mjs release    # 0.4.0-dev.2 → 0.4.0
 *   node tools/version.mjs bump major|minor|patch
 *   node tools/version.mjs prepare [major|minor|patch]  # bump + 插入变更日志条目
 *   node tools/version.mjs tag        # 给当前版本打 v<version> 标签
 *   node tools/version.mjs set 0.5.0-dev.1   # 显式设定（同一命令写 Cargo.toml 与 CHANGELOG）
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const FILES = {
  packageJson: join(root, 'package.json'),
  packageLock: join(root, 'package-lock.json'),
  tauriConf: join(root, 'src-tauri', 'tauri.conf.json'),
  cargo: join(root, 'src-tauri', 'Cargo.toml'),
  cargoLock: join(root, 'src-tauri', 'Cargo.lock'),
  changelog: join(root, 'docs', 'CHANGELOG.md')
}
const TAURI_VERSION_REF = '../package.json'

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version.trim())
  if (!match) throw new Error(`不是有效的语义化版本号：${version}`)
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? ''
  }
}

function formatVersion(parsed) {
  const base = `${parsed.major}.${parsed.minor}.${parsed.patch}`
  return parsed.prerelease ? `${base}-${parsed.prerelease}` : base
}

function cargoVersions() {
  return [...readFileSync(FILES.cargo, 'utf8').matchAll(/^version = "([^"]+)"/gm)].map(
    (match) => match[1]
  )
}

function packageLockVersions() {
  if (!existsSync(FILES.packageLock)) return []
  const lock = readJson(FILES.packageLock)
  const versions = new Set([lock.version, lock.packages?.['']?.version])
  versions.delete(undefined)
  return [...versions]
}

function cargoLockVersion() {
  if (!existsSync(FILES.cargoLock)) return null
  const match = /\[\[package\]\]\nname = "mark-drawer"\nversion = "([^"]+)"/.exec(
    readFileSync(FILES.cargoLock, 'utf8')
  )
  return match ? match[1] : null
}

/** Keeps the npm and Cargo lockfiles at the same version as package.json. */
function syncLockFiles(version) {
  if (existsSync(FILES.packageLock)) {
    const lock = readJson(FILES.packageLock)
    lock.version = version
    if (lock.packages?.['']) lock.packages[''].version = version
    writeFileSync(FILES.packageLock, `${JSON.stringify(lock, null, 2)}\n`)
  }
  if (existsSync(FILES.cargoLock)) {
    const text = readFileSync(FILES.cargoLock, 'utf8')
    const next = text.replace(
      /(\[\[package\]\]\nname = "mark-drawer"\nversion = ")[^"]+"/,
      `$1${version}"`
    )
    if (next !== text) writeFileSync(FILES.cargoLock, next)
  }
}

// 源码包（npm run package:source）按规则不带 CHANGELOG.md，此时版本检查跳过
// 条目校验，而不是直接失败——否则解压出来的源码树连 npm run build 都跑不了。
function changelogHas(version) {
  if (!existsSync(FILES.changelog)) return true
  return readFileSync(FILES.changelog, 'utf8').includes(`## [${version}]`)
}

/**
 * The release section body, or null when there is no CHANGELOG (source zip).
 * Used by `release-check` so a version cannot ship with the placeholder that
 * `bump` inserts.
 */
function changelogSection(version) {
  if (!existsSync(FILES.changelog)) return null
  const text = readFileSync(FILES.changelog, 'utf8')
  const marker = `## [${version}]`
  const start = text.indexOf(marker)
  if (start === -1) return ''
  const rest = text.slice(start + marker.length)
  const next = rest.search(/\n## \[/)
  return (next === -1 ? rest : rest.slice(0, next)).trim()
}

/**
 * Newest `vX.Y.Z` tag in this clone. `v:refname` sorts 0.10.0 above 0.9.0.
 * Returns null outside a git checkout (e.g. the source zip), where the gate is
 * skipped instead of blocking a build.
 */
function latestReleaseTag() {
  try {
    const tags = execFileSync('git', ['tag', '--list', 'v*', '--sort=-v:refname'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
      .split(/\r?\n/)
      .filter((tag) => /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag))
    return tags[0] ?? null
  } catch {
    return null
  }
}

function compareCore(left, right) {
  for (const part of ['major', 'minor', 'patch']) {
    if (left[part] !== right[part]) return left[part] - right[part]
  }
  return 0
}

/** Full semver ordering: a prerelease sorts below the matching release. */
function compareVersions(left, right) {
  const core = compareCore(left, right)
  if (core !== 0) return core
  if (left.prerelease === right.prerelease) return 0
  if (!left.prerelease) return 1
  if (!right.prerelease) return -1
  return left.prerelease.localeCompare(right.prerelease)
}

function insertChangelogHeading(version) {
  const file = FILES.changelog
  if (!existsSync(file)) return
  const text = readFileSync(file, 'utf8')
  if (text.includes(`## [${version}]`)) return
  const lines = text.split(/\r?\n/)
  // Insert above the newest existing release, keeping the title and the policy
  // header untouched.
  const firstSection = lines.findIndex((line) => line.startsWith('## '))
  const at = firstSection === -1 ? lines.length : firstSection
  const today = new Date().toISOString().slice(0, 10)
  lines.splice(at, 0, `## [${version}] - ${today}`, '', '- （待填写）', '')
  // A file that already ends with a newline leaves an empty last element; drop
  // it so repeated releases do not grow a blank line at EOF.
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  writeFileSync(file, `${lines.join('\n')}\n`)
}

function writeVersion(version) {
  const pkg = readJson(FILES.packageJson)
  pkg.version = version
  writeFileSync(FILES.packageJson, `${JSON.stringify(pkg, null, 2)}\n`)

  const nextCargo = readFileSync(FILES.cargo, 'utf8').replace(
    /^version = "[^"]+"/m,
    `version = "${version}"`
  )
  writeFileSync(FILES.cargo, nextCargo)

  syncLockFiles(version)

  insertChangelogHeading(version)
}

function check() {
  const problems = []
  const version = readJson(FILES.packageJson).version
  parseVersion(version)

  const tauriVersion = readJson(FILES.tauriConf).version
  if (tauriVersion !== TAURI_VERSION_REF) {
    problems.push(
      `tauri.conf.json 的 version 是 "${tauriVersion}"，应指向 "${TAURI_VERSION_REF}"`
    )
  }

  for (const cargoVersion of cargoVersions()) {
    if (cargoVersion !== version) {
      problems.push(`Cargo.toml 的 version 是 "${cargoVersion}"，package.json 是 "${version}"`)
    }
  }

  for (const lockVersion of packageLockVersions()) {
    if (lockVersion !== version) {
      problems.push(`package-lock.json 的 version 是 "${lockVersion}"，package.json 是 "${version}"`)
    }
  }

  const cargoLock = cargoLockVersion()
  if (cargoLock && cargoLock !== version) {
    problems.push(`Cargo.lock 中 mark-drawer 的 version 是 "${cargoLock}"，package.json 是 "${version}"`)
  }

  if (!existsSync(FILES.changelog)) {
    console.log('CHANGELOG.md 不存在（源码包不带变更日志），跳过版本条目检查')
  } else if (!changelogHas(version)) {
    problems.push(`CHANGELOG.md 缺少 "## [${version}]" 条目`)
  }

  if (problems.length) {
    console.error(`版本一致性检查失败（当前 ${version}）：`)
    for (const problem of problems) console.error(`  ✗ ${problem}`)
    console.error('  运行 node tools/version.mjs dev|release|bump <part> 或手动补齐后重试。')
    process.exitCode = 1
    return false
  }
  console.log(`版本一致性检查通过：${version}`)
  return true
}

/**
 * Packaging gate: a release must actually differ from the newest `v*` tag.
 *
 * Without this, `check` only proves the files agree with each other, so the
 * same version can ship forever. Skipped outside a git checkout (source zip).
 */
function releaseCheck() {
  const version = readJson(FILES.packageJson).version
  const current = parseVersion(version)
  const tag = latestReleaseTag()
  if (!tag) {
    console.log('未找到 v* 发布标签（或不在 git 仓库中），跳过「版本已更新」检查')
    return true
  }

  const released = parseVersion(tag.replace(/^v/, ''))
  if (compareVersions(current, released) <= 0) {
    console.error(`版本未更新：package.json 是 ${version}，最新发布标签是 ${tag}`)
    console.error('  请先执行 npm run release:prepare -- patch|minor，填写变更日志后重试。')
    process.exitCode = 1
    return false
  }

  const section = changelogSection(version)
  if (section === null) {
    console.log('CHANGELOG.md 不存在（源码包），跳过变更日志内容检查')
  } else if (!section || section.includes('（待填写）')) {
    console.error(`CHANGELOG.md 的 ${version} 条目仍是占位内容，请填写后再打包`)
    process.exitCode = 1
    return false
  }

  console.log(`版本更新检查通过：${tag} → ${version}`)
  return true
}

/** Creates `v<version>` on HEAD; the human commits before running it. */
function tagCurrent() {
  const version = readJson(FILES.packageJson).version
  const name = `v${version}`
  let existing = ''
  try {
    existing = execFileSync('git', ['tag', '--list', name], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    console.error('无法读取 git 标签：请确认在仓库根目录且 git 可用')
    process.exitCode = 1
    return false
  }
  if (existing) {
    console.error(`标签 ${name} 已存在，若要重新标记请先 git tag -d ${name}`)
    process.exitCode = 1
    return false
  }
  execFileSync('git', ['tag', name], { cwd: root, stdio: 'inherit' })
  console.log(`已创建发布标签 ${name}（当前 HEAD）`)
  return true
}

function bump(part) {
  const current = parseVersion(readJson(FILES.packageJson).version)
  const next = { ...current, prerelease: '' }
  if (part === 'major') {
    next.major = current.major + 1
    next.minor = 0
    next.patch = 0
  } else if (part === 'minor') {
    next.minor = current.minor + 1
    next.patch = 0
  } else if (part === 'patch') {
    // A prerelease of X.Y.Z releases that exact version.
    if (!current.prerelease) next.patch = current.patch + 1
  } else {
    throw new Error(`未知的版本部分：${part}（可用 major | minor | patch）`)
  }
  return next
}

function main(argv) {
  const [command, arg] = argv
  if (!command || command === 'check') {
    check()
    return
  }
  if (command === 'release-check') {
    releaseCheck()
    return
  }
  if (command === 'tag') {
    tagCurrent()
    return
  }

  const current = readJson(FILES.packageJson).version
  let next
  if (command === 'dev') {
    const parsed = parseVersion(current)
    const match = /^dev\.(\d+)$/.exec(parsed.prerelease)
    parsed.prerelease = match ? `dev.${Number(match[1]) + 1}` : 'dev.1'
    next = parsed
  } else if (command === 'release') {
    next = parseVersion(current)
    next.prerelease = ''
  } else if (command === 'bump') {
    next = bump(arg)
  } else if (command === 'prepare') {
    // Default to a patch bump: fixes and small iterations are the common case.
    next = bump(arg || 'patch')
  } else if (command === 'set') {
    next = parseVersion(arg ?? '')
  } else {
    console.error(`未知命令：${command}`)
    console.error(
      '用法：check | release-check | dev | release | bump major|minor|patch | prepare [part] | tag | set <version>'
    )
    process.exitCode = 1
    return
  }

  const nextVersion = formatVersion(next)
  if (nextVersion === current) {
    console.log(`版本未变化：${current}`)
    syncLockFiles(current)
    check()
    return
  }
  writeVersion(nextVersion)
  console.log(`版本：${current} → ${nextVersion}`)
  const ok = check()
  if (command === 'prepare' && ok) {
    console.log('')
    console.log(`下一步：`)
    console.log(`  1. 填写 docs/CHANGELOG.md 中的 ${nextVersion} 条目`)
    console.log(`  2. 提交改动`)
    console.log(`  3. npm run release:tag    # 打 v${nextVersion} 标签，作为下次门禁基线`)
  }
}

main(process.argv.slice(2))
