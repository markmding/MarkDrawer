// MARK#EZVE.COM
import type { MessageKey } from './i18n/zh-CN'

/**
 * Central keyboard-shortcut registry.
 *
 * Every menu action that can be triggered by a key lives here. The menu reads
 * the same table (through `resolveShortcuts`) that the global key handler uses,
 * so a user override immediately shows up in the menu — there is no second
 * copy of the bindings to drift out of sync.
 */
export type ShortcutGroup = 'app' | 'view' | 'format'

export interface ShortcutDef {
  id: string
  /** Reuses the menu label key so the settings list and menus stay in sync. */
  labelKey: MessageKey
  group: ShortcutGroup
  /** Canonical form: Ctrl+Alt+Shift+<key>, letters upper-case. */
  defaultCombo: string
}

export const SHORTCUT_DEFS = [
  // 文件与编辑
  { id: 'openFile', labelKey: 'menu.openFile', group: 'app', defaultCombo: 'Ctrl+O' },
  { id: 'openDrawer', labelKey: 'menu.openDrawer', group: 'app', defaultCombo: 'Ctrl+Shift+O' },
  { id: 'newNote', labelKey: 'menu.newNote', group: 'app', defaultCombo: 'Ctrl+N' },
  { id: 'save', labelKey: 'menu.save', group: 'app', defaultCombo: 'Ctrl+S' },
  { id: 'export', labelKey: 'menu.export', group: 'app', defaultCombo: 'Ctrl+Shift+E' },
  { id: 'print', labelKey: 'menu.print', group: 'app', defaultCombo: 'Ctrl+P' },
  { id: 'closeTab', labelKey: 'menu.closeTab', group: 'app', defaultCombo: 'Ctrl+W' },
  { id: 'undo', labelKey: 'menu.undo', group: 'app', defaultCombo: 'Ctrl+Z' },
  { id: 'redo', labelKey: 'menu.redo', group: 'app', defaultCombo: 'Ctrl+Shift+Z' },
  { id: 'selectAll', labelKey: 'menu.selectAll', group: 'app', defaultCombo: 'Ctrl+A' },
  // 编辑菜单高频项：行操作与大小写。裸 Ctrl+K/L/U/D 会被 WebView2 吞掉或与
  // 浏览器加速键冲突，统一用 Ctrl+Shift / Ctrl+Alt，移动行退到三键组合。
  { id: 'deleteLine', labelKey: 'menu.deleteLine', group: 'app', defaultCombo: 'Ctrl+Shift+K' },
  { id: 'moveLineUp', labelKey: 'menu.moveLineUp', group: 'app', defaultCombo: 'Ctrl+Alt+Shift+U' },
  {
    id: 'moveLineDown',
    labelKey: 'menu.moveLineDown',
    group: 'app',
    defaultCombo: 'Ctrl+Alt+Shift+D'
  },
  { id: 'copyLine', labelKey: 'menu.copyLine', group: 'app', defaultCombo: 'Ctrl+Alt+D' },
  { id: 'uppercase', labelKey: 'menu.uppercase', group: 'app', defaultCombo: 'Ctrl+Shift+U' },
  { id: 'lowercase', labelKey: 'menu.lowercase', group: 'app', defaultCombo: 'Ctrl+Shift+L' },
  {
    id: 'insertDateTime',
    labelKey: 'menu.insertDateTime',
    group: 'app',
    defaultCombo: 'Ctrl+Shift+D'
  },
  // 查找/替换作用于当前文档；搜抽屉（按文件名与内容过滤侧边栏）属于文件级操作。
  // Ctrl+F 是 Chromium/WebView2 的页内查找加速键，应用层收不到；与格式类快捷键同样让到 Ctrl+Alt。
  { id: 'find', labelKey: 'menu.find', group: 'app', defaultCombo: 'Ctrl+Alt+F' },
  { id: 'replace', labelKey: 'menu.replace', group: 'app', defaultCombo: 'Ctrl+H' },
  {
    id: 'searchDrawer',
    labelKey: 'menu.searchDrawer',
    group: 'app',
    defaultCombo: 'Ctrl+Shift+F'
  },
  { id: 'settings', labelKey: 'menu.settings', group: 'app', defaultCombo: 'Ctrl+,' },
  // 视图
  // Ctrl+/ 在源码视图里属于 CodeMirror 的「切换注释」，会先 preventDefault，
  // 应用层收不到，所以切换源码改用 Ctrl+Alt+/。
  { id: 'toggleSource', labelKey: 'menu.source', group: 'view', defaultCombo: 'Ctrl+Alt+/' },
  { id: 'split', labelKey: 'menu.split', group: 'view', defaultCombo: 'Ctrl+\\' },
  { id: 'toggleSidebar', labelKey: 'menu.toggleSidebar', group: 'view', defaultCombo: 'Ctrl+Alt+L' },
  { id: 'outline', labelKey: 'menu.outline', group: 'view', defaultCombo: 'Ctrl+Alt+O' },
  // 格式
  { id: 'bold', labelKey: 'menu.bold', group: 'format', defaultCombo: 'Ctrl+B' },
  { id: 'italic', labelKey: 'menu.italic', group: 'format', defaultCombo: 'Ctrl+I' },
  // 格式类快捷键：用户要求常用操作尽量用常规 Ctrl+key（Word / Typora 习惯）。
  // 但桌面端 WebView2 会把裸 Ctrl+K/L/U/E/O/T 等 Chromium 浏览器加速键吞掉
  // （应用层收不到事件），且 Ctrl+O 与「打开抽屉」、Ctrl+T 与新标签页冲突。
  // 因此下面这几个原本冲突 / 被吞的格式键改用 Ctrl+Alt（WebView2 不吞），
  // 其余安全键保持常规 Ctrl。Ctrl+B / Ctrl+I / 标题 1…6 / Ctrl+0 / Ctrl+Q /
  // Ctrl+Enter 在 WebView2 不受影响，维持原样。改键入口：选项 → 快捷键。
  { id: 'strikethrough', labelKey: 'menu.strikethrough', group: 'format', defaultCombo: 'Ctrl+Alt+U' },
  { id: 'inlineCode', labelKey: 'menu.inlineCode', group: 'format', defaultCombo: 'Ctrl+Alt+E' },
  { id: 'heading1', labelKey: 'menu.h1', group: 'format', defaultCombo: 'Ctrl+1' },
  { id: 'heading2', labelKey: 'menu.h2', group: 'format', defaultCombo: 'Ctrl+2' },
  { id: 'heading3', labelKey: 'menu.h3', group: 'format', defaultCombo: 'Ctrl+3' },
  { id: 'heading4', labelKey: 'menu.h4', group: 'format', defaultCombo: 'Ctrl+4' },
  { id: 'heading5', labelKey: 'menu.h5', group: 'format', defaultCombo: 'Ctrl+5' },
  { id: 'heading6', labelKey: 'menu.h6', group: 'format', defaultCombo: 'Ctrl+6' },
  { id: 'paragraph', labelKey: 'menu.paragraph', group: 'format', defaultCombo: 'Ctrl+0' },
  { id: 'blockquote', labelKey: 'menu.quote', group: 'format', defaultCombo: 'Ctrl+Q' },
  // 列表 / 代码块 / 表格：原裸 Ctrl+L / O / K / T 被 WebView2 吞且 Ctrl+O 与打开抽屉冲突，
  // Ctrl+L 与切换侧边栏、Ctrl+O 与大纲的 Ctrl+Alt 槽位相撞，故整体让到 Ctrl+Alt。
  { id: 'bulletList', labelKey: 'menu.bulletList', group: 'format', defaultCombo: 'Ctrl+Alt+B' },
  { id: 'orderedList', labelKey: 'menu.orderedList', group: 'format', defaultCombo: 'Ctrl+Alt+Shift+O' },
  { id: 'codeBlock', labelKey: 'menu.codeBlock', group: 'format', defaultCombo: 'Ctrl+Alt+K' },
  { id: 'table', labelKey: 'menu.table', group: 'format', defaultCombo: 'Ctrl+Alt+T' },
  { id: 'taskStatus', labelKey: 'menu.taskStatus', group: 'format', defaultCombo: 'Ctrl+Enter' }
] as const satisfies readonly ShortcutDef[]

export type ShortcutId = (typeof SHORTCUT_DEFS)[number]['id']
export type ShortcutOverrides = Record<string, string>

export const DEFAULT_SHORTCUTS: Record<ShortcutId, string> = Object.fromEntries(
  SHORTCUT_DEFS.map((def) => [def.id, def.defaultCombo])
) as Record<ShortcutId, string>

export interface ParsedCombo {
  ctrl: boolean
  alt: boolean
  shift: boolean
  key: string
}

const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? '')

/** Parses `Ctrl+Alt+Shift+1` into modifiers plus a lower-case key. */
export function parseCombo(combo: string): ParsedCombo | null {
  if (!combo) return null
  const parts = combo.split('+').map((part) => part.trim())
  const key = parts.pop()
  if (!key) return null
  const mods = new Set(parts.map((part) => part.toLowerCase()))
  return {
    ctrl: mods.has('ctrl'),
    alt: mods.has('alt'),
    shift: mods.has('shift'),
    key: key.toLowerCase()
  }
}

/** Stable, comparable form (`ctrl+shift+k`). */
export function normalizeCombo(combo: string): string {
  const parsed = parseCombo(combo)
  if (!parsed) return ''
  return `${parsed.ctrl ? 'ctrl+' : ''}${parsed.alt ? 'alt+' : ''}${
    parsed.shift ? 'shift+' : ''
  }${parsed.key}`
}

/**
 * Reads a combo from a keyboard event. `event.code` is used instead of
 * `event.key` so Ctrl+Shift+8 still reads as "8" on layouts where the shift
 * level produces `*`.
 */
function keyFromEvent(event: KeyboardEvent): string | null {
  const code = event.code
  if (code.startsWith('Key')) return code.slice(3).toLowerCase()
  if (code.startsWith('Digit')) return code.slice(5)
  const named: Record<string, string> = {
    Backslash: '\\',
    Comma: ',',
    Slash: '/',
    Period: '.',
    Semicolon: ';',
    Quote: "'",
    BracketLeft: '[',
    BracketRight: ']',
    Minus: '-',
    Equal: '=',
    Backquote: '`',
    Enter: 'enter',
    Space: 'space',
    Tab: 'tab',
    Delete: 'delete',
    Backspace: 'backspace'
  }
  return named[code] ?? null
}

/**
 * Returns a canonical combo for recording, or null for keys we refuse to bind
 * (bare letters, modifiers only, F-keys and navigation keys).
 */
export function comboFromEvent(event: KeyboardEvent): string | null {
  const key = keyFromEvent(event)
  if (!key) return null
  const ctrl = event.ctrlKey || event.metaKey
  if (!ctrl && !event.altKey) return null
  const parts: string[] = []
  if (ctrl) parts.push('Ctrl')
  if (event.altKey) parts.push('Alt')
  if (event.shiftKey) parts.push('Shift')
  parts.push(key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1))
  return parts.join('+')
}

export function comboMatches(event: KeyboardEvent, combo: string): boolean {
  const target = parseCombo(combo)
  if (!target) return false
  const key = keyFromEvent(event)
  if (!key || key !== target.key) return false
  // Cmd on macOS maps to Ctrl so the same bindings work on both platforms.
  const ctrl = event.ctrlKey || event.metaKey
  return ctrl === target.ctrl && event.altKey === target.alt && event.shiftKey === target.shift
}

/** Applies user overrides on top of the defaults. */
export function resolveShortcuts(
  overrides: ShortcutOverrides | undefined
): Record<ShortcutId, string> {
  const resolved = { ...DEFAULT_SHORTCUTS }
  if (!overrides) return resolved
  for (const def of SHORTCUT_DEFS) {
    const custom = overrides[def.id]
    if (custom && parseCombo(custom)) resolved[def.id] = custom
  }
  return resolved
}

/** Returns the other action already using `combo`, if any. */
export function shortcutConflict(
  id: ShortcutId,
  combo: string,
  resolved: Record<ShortcutId, string>
): ShortcutDef | null {
  const target = normalizeCombo(combo)
  if (!target) return null
  for (const def of SHORTCUT_DEFS) {
    if (def.id === id) continue
    if (normalizeCombo(resolved[def.id]) === target) return def
  }
  return null
}

/** Platform-aware label: ⌘ / ⌥ / ⇧ on macOS, the stored text elsewhere. */
export function displayCombo(combo: string): string {
  if (!isMac) return combo
  return combo.replace(/Ctrl/g, '⌘').replace(/Alt/g, '⌥').replace(/Shift/g, '⇧')
}
