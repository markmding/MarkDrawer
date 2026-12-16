<script lang="ts">
  // MARK#EZVE.COM
  import { onMount, tick, untrack } from 'svelte'
  import logo from './assets/logo.png'
  import ConflictBar from './lib/components/ConflictBar.svelte'
  import AskDialog from './lib/components/AskDialog.svelte'
  import EditorPane from './lib/components/EditorPane.svelte'
  import FindBar from './lib/components/FindBar.svelte'
  import LazyExportDialog from './lib/components/LazyExportDialog.svelte'
  import LazyNewDocDialog from './lib/components/LazyNewDocDialog.svelte'
  import LazyPrintDialog from './lib/components/LazyPrintDialog.svelte'
  import Outline from './lib/components/Outline.svelte'
  import LazySettingsDialog from './lib/components/LazySettingsDialog.svelte'
  import LazyShortcutsDialog from './lib/components/LazyShortcutsDialog.svelte'
  import Sidebar from './lib/components/Sidebar.svelte'
  import StatusBar from './lib/components/StatusBar.svelte'
  import TabBar from './lib/components/TabBar.svelte'
  import TextPane from './lib/components/TextPane.svelte'
  import LazyTrashDialog from './lib/components/LazyTrashDialog.svelte'
  import Welcome from './lib/components/Welcome.svelte'
  import { getCurrentWindow } from '@tauri-apps/api/window'
  import { listenOpenFile, listenDrawerChanges, listenFileChanges, takeLaunchFiles, showMainWindow, listenRequestQuit, syncTray, hideMainWindow, exitApp, pickOpenFile, syncAssociationLanguage } from './lib/api/tauri'
  import { watchFiles, drawerIndexStatus, clearDrawerIndex, rebuildDrawerIndex, isDemoRoot } from './lib/api/drawer'
  import { DEMO_ROOT } from './lib/api/mock'
  import { APP_VERSION, BRAND_NAME, BRAND_NAME_ZH, BRAND_SLOGAN_EN, BRAND_SLOGAN_ZH, WELCOME_DOC } from './lib/brand'
  import { CONVERT_OPTIONS, REOPEN_OPTIONS, encodingLabel, isCurrentEncoding } from './lib/encoding'
  import type { Encoding } from './lib/types'
  import { runEditorAction, type EditorAction } from './lib/editor/actions'
import { convertLinksToUrls, convertUrlsToLinks } from './lib/editor/url-link'
import {
  collapseBlankLines,
  copyLine,
  deleteLine,
  deleteSelection,
  insertLineAbove,
  insertLineBelow,
  lineRangeAt,
  moveLineDown,
  moveLineUp,
  reverseLines,
  swapCase,
  toLowerCase,
  toTitleCase,
  toUpperCase,
  trimTrailingWhitespace,
  type OpRange
} from './lib/editor/text-ops'
  import {
    closeFind,
    findEngineState,
    findState,
    openFind,
    requestJumpToMatch,
    toggleFind
  } from './lib/editor/find.svelte'
  import { FRONTMATTER_EVENT } from './lib/editor/frontmatter-view'
  import { errorMessage, isEnglish, t } from './lib/i18n'
  import { basename, dirname, isTextFile, samePath } from './lib/paths'
  import { debugSince, mark } from './lib/perf'
  import { hasFrontmatter } from './lib/markdown/frontmatter'
  import {
    activeTextSelection,
    caretState,
    transformActiveBody,
    transformActiveText
  } from './lib/editor/text-ops-engine.svelte'
  import {
    comboMatches,
    displayCombo,
    resolveShortcuts,
    SHORTCUT_DEFS,
    type ShortcutId
  } from './lib/shortcuts'
  import { settings } from './lib/stores/settings.svelte'
  import { ask, askState } from './lib/ui/ask.svelte'
  import { modalFocus } from './lib/ui/modal-focus'
  import { notify } from './lib/ui/notify'
  import { tabs, tabId } from './lib/stores/tabs.svelte'
  import { themes } from './lib/stores/themes.svelte'
  import { drawer } from './lib/stores/drawer.svelte'
  import {
    flushSession,
    isRestorablePath,
    queueSessionWrite,
    readSession,
    restoredEncoding,
    sameSessionPath,
    type SessionRecord
  } from './lib/session'
  import type { ChangedPath, ViewMode } from './lib/types'

  /**
   * The drawer tree never shows hidden paths (`hidden(true)` in
   * `src-tauri/src/paths.rs`), which also covers the hidden trash folder, so a
   * watcher event on one of them cannot change what the sidebar renders.
   */
  function visibleTreePath(path: string): boolean {
    return !path.split('/').some((part) => part.startsWith('.'))
  }

  /** Built-in themes are seeded next to the executable and hot-reloaded. */
  function isThemePath(path: string): boolean {
    return /[\\/]themes[\\/]/i.test(path)
  }

  /**
   * View mode is stored per tab, not globally: opening a huge note in 源码 must
   * not turn every other open note into source mode. The menus and shortcuts
   * act on the active tab only.
   */
  const activeMode = $derived<ViewMode>(tabs.active?.mode ?? 'wysiwyg')
  function setViewMode(mode: ViewMode): void {
    tabs.setMode(tabs.activeId, mode)
  }
  // Outline visibility lives with the rest of the preferences in the data file;
  // the legacy localStorage key is migrated once by `settings.init()`.
  const outlineVisible = $derived(settings.value.outlineVisible)
  let showExport = $state(false)
  let showPrint = $state(false)
  let showSettings = $state(false)
  // Keyboard bindings live in their own dialog; the settings page stays a
  // plain preferences list.
  let showShortcuts = $state(false)
  let showNewDoc = $state(false)
  let showTrash = $state(false)
  let showAbout = $state(false)
  let newDocFolder = $state('')
  /**
   * A jump request waiting for the target editor's find surface. Editor setup
   * is asynchronous (Crepe can take a second), so the jump is consumed by the
   * `findEngineState` effect rather than a fixed frame budget.
   */
  interface PendingJump {
    path: string
    query: string
    offset: number
    matchText: string
    beforeToken: number
    token: number
  }
  let pendingJump = $state<PendingJump | null>(null)
  let jumpToken = 0
  let openMenu = $state<string | null>(null)
  /**
   * Label of the submenu a keyboard user opened. Hover opens a flyout with CSS
   * (`.menu-group:hover > .menu-sub`), but hover state cannot be driven from a
   * key press, so `.menu-group.open` is the explicit half of the same rule.
   * Keyed by label: a popup never carries two groups with the same caption.
   */
  let openSubmenu = $state<string | null>(null)
  let focusBeforeMenu: HTMLElement | null = null
  let lastEditorFocus: HTMLElement | null = null

  const IS_TAURI = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  const appWindow = IS_TAURI ? getCurrentWindow() : null

  /**
   * Single-line notices go through the shared in-app dialog (`lib/ui/notify.ts`),
   * never `window.alert` — see `docs/AUDIT.md` A-61 for why the browser global
   * is unusable on desktop.
   */

  /**
   * Open-tab session (`data/session.json`). Read once at launch and written
   * while 「启动时恢复标签」 is on. Turning the setting off stops reading and
   * writing but leaves the file alone, so turning it back on restores the tabs
   * that were open before it was disabled.
   *
   * These are `$state` on purpose: the recording effect must re-run when the
   * restore finishes, otherwise its first run (before `sessionRestored`) would
   * leave it with no reactive dependencies and it would never write at all.
   */
  let sessionRestored = $state(false)
  let restoringSession = $state(false)
  let sessionTimer: ReturnType<typeof setTimeout> | undefined

  /** What a restore should reopen; demo tabs cannot be reopened from a path. */
  function sessionRecord(): SessionRecord {
    return {
      version: 1,
      drawerRoot: drawer.root && !drawer.isDemo ? drawer.root : null,
      active: tabs.activeId,
      tabs: tabs.tabs
        .filter((tab) => isRestorablePath(tab.id))
        .map((tab) => ({
          path: tab.id,
          mode: tab.mode,
          // Only a hand-picked encoding is worth remembering: the detected one is
          // re-derived from the bytes, and a stale copy would fight it (E30). The
          // stamp rides along so the restore can tell whether the file the choice
          // was made on is still the file on disk.
          ...(tab.encodingLocked
            ? {
                encoding: tab.encoding,
                bom: tab.encoding === 'utf8' ? tab.bom : false,
                mtime: tab.mtime
              }
            : {})
        })),
      savedAt: Date.now()
    }
  }

  /** Debounced write: a burst of tab events collapses into one atomic save. */
  function scheduleSessionWrite(): void {
    clearTimeout(sessionTimer)
    sessionTimer = setTimeout(() => {
      if (!sessionRestored || restoringSession || !settings.value.restoreTabs) return
      void queueSessionWrite(sessionRecord())
    }, 500)
  }

  /** Writes the current tabs immediately; called before the process exits. */
  async function persistSessionNow(): Promise<void> {
    if (!IS_TAURI || !sessionRestored || !settings.value.restoreTabs) return
    clearTimeout(sessionTimer)
    await queueSessionWrite(sessionRecord())
    await flushSession()
  }

  /**
   * Reopens the previous run's drawer and tabs, in order. The drawer opens
   * first so its notes come back as drawer tabs instead of standalone ones.
   * A missing drawer or file is collected and reported once; everything else
   * still opens, and the recorded active tab is re-selected only if it opened.
   */
  async function restoreSession(): Promise<void> {
    if (!settings.value.restoreTabs) {
      sessionRestored = true
      return
    }
    const record = await readSession()
    if (!record) {
      sessionRestored = true
      return
    }
    restoringSession = true
    const missing: string[] = []
    try {
      if (record.drawerRoot && !(await drawer.open(record.drawerRoot))) {
        missing.push(record.drawerRoot)
      }
      for (const tab of record.tabs) {
        if (!isTextFile(tab.path)) continue
        try {
          // Restore without focusing: `tabs.select` at the end picks the
          // recorded tab, and a background 「预览」 tab must not build an
          // editor before anyone looks at it (A-58).
          await tabs.openAbsolute(tab.path, tab.mode, { activate: false })
          // A hand-picked encoding comes back only while the file is provably the
          // same one it was chosen on; otherwise auto-detection wins (E30).
          if (tab.encoding) {
            const opened = tabs.tabs.find((item) => sameSessionPath(item.id, tab.path))
            const locked = opened ? restoredEncoding(tab, opened.mtime) : null
            if (opened && locked) {
              try {
                await tabs.applyRestoredEncoding(opened.id, locked.encoding, locked.bom)
              } catch {
                // The file changed between the read and the re-decode. Keeping the
                // detected text is the safe fallback; reporting the tab as missing
                // would be a lie, because it did open.
              }
            }
          }
        } catch {
          missing.push(tab.path)
        }
      }
      const active = record.active
      const hit = active
        ? tabs.tabs.find((tab) => sameSessionPath(tab.id, active))
        : undefined
      // Same outcome as before the `activate: false` change: the recorded tab
      // wins; otherwise the last restored one is shown.
      if (hit) tabs.select(hit.id)
      else if (tabs.tabs.length) tabs.select(tabs.tabs[tabs.tabs.length - 1].id)
    } finally {
      restoringSession = false
      sessionRestored = true
    }
    if (missing.length) {
      const shown = missing.slice(0, 8).map((path) => `· ${path}`)
      if (missing.length > 8) {
        shown.push(t('session.more', { count: missing.length - 8 }))
      }
      // An in-app dialog, not `window.alert`: the dialog plugin's init script
      // replaces the browser globals in the desktop build, so only this modal
      // is awaitable and visible to CDP (`docs/AUDIT.md` A-61).
      await ask({
        title: t('session.missingTitle'),
        message: t('session.missingBody'),
        detail: shown.join('\n'),
        buttons: [{ id: 'ok', label: t('session.dismiss'), kind: 'primary' }],
        cancelId: 'ok'
      })
    }
    // Not awaited: a degraded app folder must not hold up the OS file queue.
    void reportDrawerHealth()
  }

  const textTabActive = $derived(tabs.active?.kind === 'text')
  const markdownTabActive = $derived(tabs.active?.kind === 'markdown')
  /** True when the active Markdown note already carries a YAML front matter block. */
  const activeHasFrontmatter = $derived(
    !!tabs.active && tabs.active.kind === 'markdown' && hasFrontmatter(tabs.active.content)
  )
  const canFormat = $derived(markdownTabActive && activeMode !== 'source')
  /** Caret-dependent line/case ops are disabled until an editor reports a caret. */
  const canEditOps = $derived(!!tabs.active && caretState.available)
  /** A modal dialog owns the keyboard; app shortcuts must not fire behind it. */
  const modalOpen = $derived(
    showExport ||
      showPrint ||
      showSettings ||
      showShortcuts ||
      showNewDoc ||
      showTrash ||
      showAbout ||
      !!askState.current
  )
  /** Effective bindings: user overrides layered over the defaults. */
  const shortcuts = $derived(resolveShortcuts(settings.value.shortcuts))

  interface MenuAction {
    label: string
    shortcut?: string
    disabled?: boolean
    checked?: boolean
    title?: string
    run: () => void
  }
  interface MenuGroup {
    label: string
    disabled?: boolean
    /** One level only; nested submenus are intentionally not supported. */
    children: Array<MenuAction | { separator: true }>
  }
  type MenuEntry = MenuAction | MenuGroup | { separator: true }
  interface Menu {
    id: string
    label: string
    entries: MenuEntry[]
  }

  /**
   * View ▸ Color theme: the built-in palette plus every `themes/*.css`.
   *
   * A palette is a complete colour set with a light and a dark half; the
   * appearance entries above it decide which half is used. Selecting here must
   * never switch light/dark, otherwise the two controls can contradict each
   * other (ADR-049). Called from the `menus` derived so it follows both the
   * setting and a theme file appearing/disappearing on disk.
   */
  function documentThemeEntries(): Array<MenuAction | { separator: true }> {
    const selected = settings.value.documentTheme
    const entries: Array<MenuAction | { separator: true }> = [
      {
        label: t('settings.one'),
        checked: selected === 'one',
        run: () => themes.selectDocumentTheme('one')
      }
    ]
    if (!themes.items.length) return entries
    entries.push({ separator: true })
    for (const theme of themes.items) {
      const id = `theme:${theme.path}`
      entries.push({
        label: theme.name,
        checked: selected === id,
        run: () => themes.selectDocumentTheme(id)
      })
    }
    return entries
  }

  /** View ▸ Appearance: the light/dark half only, never the palette. */
  function appearanceEntries(): MenuAction[] {
    const current = settings.value.theme
    // System first: it is the default, and the order must match the Settings
    // select so the two controls never look inconsistent (ADR-049).
    return [
      {
        label: t('settings.system'),
        checked: current === 'system',
        run: () => settings.setTheme('system')
      },
      {
        label: t('settings.light'),
        checked: current === 'light',
        run: () => settings.setTheme('light')
      },
      {
        label: t('settings.dark'),
        checked: current === 'dark',
        run: () => settings.setTheme('dark')
      }
    ]
  }

  /** File ▸ 换行符: the detected value is the initial check; choosing converts on save. */
  function lineEndingEntries(): MenuAction[] {
    const tab = tabs.active
    return [
      {
        label: t('menu.eolCrlf'),
        checked: tab?.eol === 'crlf',
        disabled: !tab,
        run: () => {
          if (tabs.active) tabs.setEol(tabs.active.id, 'crlf')
        }
      },
      {
        label: t('menu.eolLf'),
        checked: tab?.eol === 'lf',
        disabled: !tab,
        run: () => {
          if (tabs.active) tabs.setEol(tabs.active.id, 'lf')
        }
      }
    ]
  }

  /** File ▸ 最近文件. The group itself is hidden while recording is off. */
  function recentFileEntries(): Array<MenuAction | { separator: true }> {
    const list = settings.value.recentFiles
    if (!list.length) {
      return [{ label: t('menu.noRecentFiles'), disabled: true, run: () => {} }]
    }
    return [
      ...list.map((path) => ({
        label: basename(path),
        title: path,
        run: () => void openRecentFile(path)
      })),
      { separator: true },
      {
        label: t('menu.clearRecentFiles'),
        run: () => void clearRecentFiles()
      }
    ]
  }

  /** Drawer ▸ 移除最近抽屉: one row per remembered root, plus a clear action. */
  function recentDrawerRemovalEntries(): Array<MenuAction | { separator: true }> {
    const list = settings.value.recentDrawers
    if (!list.length) {
      return [{ label: t('menu.noRecentDrawers'), disabled: true, run: () => {} }]
    }
    return [
      ...list.map((root) => ({
        label: root.split(/[\\/]/).filter(Boolean).pop() || root,
        title: root,
        run: () => settings.forgetRecentDrawer(root)
      })),
      { separator: true },
      {
        label: t('menu.clearRecentDrawers'),
        run: () => void clearRecentDrawers()
      }
    ]
  }

  /** 文件 ▸ 以编码打开: auto-detection plus the supported encodings. */
  function reopenEncodingEntries(): MenuAction[] {
    const tab = tabs.active
    const disabled = !tab || isDemoRoot(tab.root)
    return [
      {
        label: t('menu.encodingAuto', {
          encoding: tab ? encodingLabel(tab.encoding, tab.bom) : '—'
        }),
        checked: !!tab && !tab.encodingLocked,
        disabled,
        run: () => void reopenAs(null)
      },
      // The BOM variant is in this list because it is also a save target: the
      // chosen flag is what the next save writes (ADR-065).
      ...REOPEN_OPTIONS.map((option) => ({
        label: option.label,
        checked:
          !!tab &&
          tab.encodingLocked &&
          isCurrentEncoding(tab.encoding, tab.bom, option.id, option.bom),
        disabled,
        run: () => void reopenAs(option.id, option.bom)
      }))
    ]
  }

  /** 文件 ▸ 转换为编码: immediate save with the selected target. */
  function convertEncodingEntries(): MenuAction[] {
    const tab = tabs.active
    const disabled = !tab || isDemoRoot(tab.root)
    return CONVERT_OPTIONS.map((option) => ({
      label: option.label,
      checked: !!tab && isCurrentEncoding(tab.encoding, tab.bom, option.id, option.bom),
      disabled,
      run: () => void convertTo(option.id, option.bom)
    }))
  }

  const menus = $derived<Menu[]>([
    {
      id: 'file',
      label: t('menu.file'),
      entries: [
        {
          label: t('menu.openFile'),
          shortcut: displayCombo(shortcuts.openFile),
          run: () => void openSingleFile()
        },
        {
          label: t('menu.newNote'),
          shortcut: displayCombo(shortcuts.newNote),
          run: () => void openNewDoc()
        },
        ...(settings.value.recentFilesEnabled
          ? ([
              {
                label: t('menu.recentFiles'),
                children: recentFileEntries()
              }
            ] as MenuEntry[])
          : []),
        { separator: true },
        {
          label: t('menu.save'),
          shortcut: displayCombo(shortcuts.save),
          disabled: !tabs.active,
          run: () => void saveActive()
        },
        {
          label: t('menu.export'),
          shortcut: displayCombo(shortcuts.export),
          disabled: !markdownTabActive,
          run: () => (showExport = true)
        },
        {
          label: t('menu.print'),
          shortcut: displayCombo(shortcuts.print),
          disabled: !tabs.active,
          run: () => (showPrint = true)
        },
        { separator: true },
        {
          label: t('menu.lineEnding', {
            eol: tabs.active ? (tabs.active.eol === 'crlf' ? 'CRLF' : 'LF') : '—'
          }),
          disabled: !tabs.active || isDemoRoot(tabs.active.root),
          children: lineEndingEntries()
        },
        {
          label: t('menu.reopenEncoding'),
          disabled: !tabs.active || isDemoRoot(tabs.active.root),
          children: reopenEncodingEntries()
        },
        {
          label: t('menu.convertEncoding'),
          disabled: !tabs.active || isDemoRoot(tabs.active.root),
          children: convertEncodingEntries()
        },
        { separator: true },
        {
          label: t('menu.closeTab'),
          shortcut: displayCombo(shortcuts.closeTab),
          disabled: !tabs.active,
          run: closeActiveTab
        },
        ...(IS_TAURI
          ? ([
              { separator: true },
              {
                label: t('menu.exit'),
                run: () => void requestQuit()
              }
            ] as MenuEntry[])
          : [])
      ]
    },
    {
      id: 'edit',
      label: t('menu.edit'),
      entries: [
        {
          label: t('menu.undo'),
          shortcut: displayCombo(shortcuts.undo),
          disabled: !tabs.active,
          run: () => editCommand('undo')
        },
        {
          label: t('menu.redo'),
          shortcut: displayCombo(shortcuts.redo),
          disabled: !tabs.active,
          run: () => editCommand('redo')
        },
        { separator: true },
        {
          label: t('menu.selectAll'),
          shortcut: displayCombo(shortcuts.selectAll),
          disabled: !tabs.active,
          run: () => editCommand('selectAll')
        },
        {
          label: t('menu.find'),
          shortcut: displayCombo(shortcuts.find),
          disabled: !tabs.active,
          run: () => openFind(false)
        },
        {
          label: t('menu.replace'),
          shortcut: displayCombo(shortcuts.replace),
          disabled: !tabs.active,
          run: () => openFind(true)
        },
        {
          label: t('menu.convertUrls'),
          disabled: !tabs.active,
          run: convertUrlsToMarkdownLinks
        },
        {
          label: t('menu.convertLinks'),
          disabled: !tabs.active,
          run: () => bodyFullOp(convertLinksToUrls)
        },
        {
          label: t('menu.insertYaml'),
          // Only Markdown has front matter; on a plain-text tab this used to be
          // clickable and did nothing (0.20.1).
          disabled: !markdownTabActive,
          title: activeHasFrontmatter ? t('menu.insertYamlExists') : undefined,
          run: insertYaml
        },
        {
          label: t('menu.insertDateTime'),
          shortcut: displayCombo(shortcuts.insertDateTime),
          disabled: !tabs.active,
          run: insertDateTime
        },
        { separator: true },
        {
          label: t('menu.deleteLine'),
          shortcut: displayCombo(shortcuts.deleteLine),
          disabled: !canEditOps,
          run: () => lineOp((b, p) => deleteLine(b, p))
        },
        {
          label: t('menu.moveLineUp'),
          shortcut: displayCombo(shortcuts.moveLineUp),
          disabled: !canEditOps,
          run: () => lineOp((b, p) => moveLineUp(b, p))
        },
        {
          label: t('menu.moveLineDown'),
          shortcut: displayCombo(shortcuts.moveLineDown),
          disabled: !canEditOps,
          run: () => lineOp((b, p) => moveLineDown(b, p))
        },
        {
          label: t('menu.copyLine'),
          shortcut: displayCombo(shortcuts.copyLine),
          disabled: !canEditOps,
          run: () => lineOp((b, p) => copyLine(b, p))
        },
        {
          label: t('menu.insertLineAbove'),
          disabled: !canEditOps,
          run: () => lineOp((b, p) => insertLineAbove(b, p))
        },
        {
          label: t('menu.insertLineBelow'),
          disabled: !canEditOps,
          run: () => lineOp((b, p) => insertLineBelow(b, p))
        },
        { separator: true },
        {
          label: t('menu.uppercase'),
          shortcut: displayCombo(shortcuts.uppercase),
          disabled: !canEditOps,
          title: t('menu.caseScopeHint'),
          run: () => bodyRangeOp((b, r) => toUpperCase(b, r))
        },
        {
          label: t('menu.lowercase'),
          shortcut: displayCombo(shortcuts.lowercase),
          disabled: !canEditOps,
          title: t('menu.caseScopeHint'),
          run: () => bodyRangeOp((b, r) => toLowerCase(b, r))
        },
        {
          label: t('menu.titlecase'),
          disabled: !canEditOps,
          title: t('menu.caseScopeHint'),
          run: () => bodyRangeOp((b, r) => toTitleCase(b, r))
        },
        {
          label: t('menu.swapcase'),
          disabled: !canEditOps,
          title: t('menu.caseScopeHint'),
          run: () => bodyRangeOp((b, r) => swapCase(b, r))
        },
        {
          label: t('menu.trimTrailing'),
          disabled: !tabs.active,
          run: () => bodyFullOp(trimTrailingWhitespace)
        },
        {
          label: t('menu.collapseBlank'),
          disabled: !tabs.active,
          run: () => bodyFullOp(collapseBlankLines)
        },
        {
          label: t('menu.reverseLines'),
          disabled: !tabs.active,
          run: () => bodyFullOp(reverseLines)
        }
      ]
    },
    {
      id: 'format',
      label: t('menu.format'),
      entries: [
        { label: t('menu.bold'), shortcut: displayCombo(shortcuts.bold), disabled: !canFormat, run: () => format('strong') },
        { label: t('menu.italic'), shortcut: displayCombo(shortcuts.italic), disabled: !canFormat, run: () => format('emphasis') },
        { label: t('menu.strikethrough'), shortcut: displayCombo(shortcuts.strikethrough), disabled: !canFormat, run: () => format('strikethrough') },
        { label: t('menu.inlineCode'), shortcut: displayCombo(shortcuts.inlineCode), disabled: !canFormat, run: () => format('inlineCode') },
        { separator: true },
        { label: t('menu.h1'), shortcut: displayCombo(shortcuts.heading1), disabled: !canFormat, run: () => format('heading1') },
        { label: t('menu.h2'), shortcut: displayCombo(shortcuts.heading2), disabled: !canFormat, run: () => format('heading2') },
        { label: t('menu.h3'), shortcut: displayCombo(shortcuts.heading3), disabled: !canFormat, run: () => format('heading3') },
        { label: t('menu.h4'), shortcut: displayCombo(shortcuts.heading4), disabled: !canFormat, run: () => format('heading4') },
        { label: t('menu.h5'), shortcut: displayCombo(shortcuts.heading5), disabled: !canFormat, run: () => format('heading5') },
        { label: t('menu.h6'), shortcut: displayCombo(shortcuts.heading6), disabled: !canFormat, run: () => format('heading6') },
        { label: t('menu.paragraph'), shortcut: displayCombo(shortcuts.paragraph), disabled: !canFormat, run: () => format('paragraph') },
        { separator: true },
        { label: t('menu.quote'), shortcut: displayCombo(shortcuts.blockquote), disabled: !canFormat, run: () => format('blockquote') },
        { label: t('menu.bulletList'), shortcut: displayCombo(shortcuts.bulletList), disabled: !canFormat, run: () => format('bulletList') },
        { label: t('menu.orderedList'), shortcut: displayCombo(shortcuts.orderedList), disabled: !canFormat, run: () => format('orderedList') },
        { separator: true },
        { label: t('menu.codeBlock'), shortcut: displayCombo(shortcuts.codeBlock), disabled: !canFormat, run: () => format('codeBlock') },
        { label: t('menu.table'), shortcut: displayCombo(shortcuts.table), disabled: !canFormat, run: () => format('table') },
        { label: t('menu.taskStatus'), shortcut: displayCombo(shortcuts.taskStatus), disabled: !canFormat, run: () => format('taskStatus') }
      ]
    },
    {
      id: 'view',
      label: t('menu.view'),
      entries: [
        {
          label: t('menu.preview'),
          checked: activeMode === 'wysiwyg',
          disabled: textTabActive,
          run: () => setViewMode('wysiwyg')
        },
        {
          label: t('menu.source'),
          shortcut: displayCombo(shortcuts.toggleSource),
          checked: activeMode === 'source',
          disabled: textTabActive,
          run: () => setViewMode('source')
        },
        { separator: true },
        {
          label: t('menu.split'),
          shortcut: displayCombo(shortcuts.split),
          checked: activeMode === 'split',
          disabled: textTabActive,
          run: () => setViewMode('split')
        },
        { separator: true },
        {
          label: t('menu.toggleSidebar'),
          shortcut: displayCombo(shortcuts.toggleSidebar),
          // The sidebar only exists while a drawer is open; without one the
          // button and the menu item are inert rather than lying about a panel
          // that is not on screen.
          checked: drawer.isOpen && settings.value.sidebarVisible,
          disabled: !drawer.isOpen,
          run: toggleSidebar
        },
        {
          label: t('menu.outline'),
          shortcut: displayCombo(shortcuts.outline),
          checked: markdownTabActive && outlineVisible,
          disabled: !markdownTabActive,
          run: toggleOutline
        },
        { separator: true },
        {
          label: t('menu.appearance'),
          children: appearanceEntries()
        },
        {
          label: t('menu.colorTheme'),
          children: documentThemeEntries()
        }
      ]
    },
    {
      id: 'drawer',
      label: t('menu.drawer'),
      entries: [
        {
          label: t('menu.openDrawer'),
          shortcut: displayCombo(shortcuts.openDrawer),
          run: () => void openDrawer()
        },
        {
          label: t('menu.recentDrawers'),
          disabled: settings.value.recentDrawers.length === 0,
          children: settings.value.recentDrawers.length
            ? settings.value.recentDrawers.map((root) => ({
                label: root.split(/[\\/]/).pop() || root,
                title: root,
                run: () => void openRecentDrawer(root)
              }))
            : [
                {
                  label: t('menu.noRecentDrawers'),
                  disabled: true,
                  run: () => {}
                }
              ]
        },
        {
          label: t('menu.removeRecentDrawer'),
          disabled: settings.value.recentDrawers.length === 0,
          children: recentDrawerRemovalEntries()
        },
        {
          label: t('menu.openContainingDrawer'),
          disabled:
            !tabs.active ||
            drawer.root === null ||
            activeTabWithinDrawer(tabs.active, drawer.root),
          title: !tabs.active
            ? undefined
            : drawer.root === null
              ? t('drawer.openDrawerFirst')
              : activeTabWithinDrawer(tabs.active, drawer.root)
                ? t('drawer.inDrawer')
                : undefined,
          run: () => void openContainingDrawer()
        },
        { separator: true },
        {
          label: t('menu.searchDrawer'),
          shortcut: displayCombo(shortcuts.searchDrawer),
          disabled: !drawer.isOpen,
          run: focusDrawerSearch
        },
        { separator: true },
        {
          label: t('menu.searchIndex'),
          disabled: !drawer.isOpen,
          children: [
            {
              label: t('menu.indexStatus'),
              disabled: !drawer.isOpen,
              run: () => void showIndexStatus()
            },
            {
              label: t('menu.indexClear'),
              disabled: !drawer.isOpen,
              run: () => void clearIndex()
            },
            {
              label: t('menu.indexRebuild'),
              disabled: !drawer.isOpen,
              run: () => void rebuildIndex()
            }
          ]
        }
      ]
    },
    {
      id: 'options',
      label: t('menu.options'),
      entries: [
        {
          label: t('menu.customizeShortcuts'),
          run: () => (showShortcuts = true)
        },
        {
          label: t('menu.settings'),
          shortcut: displayCombo(shortcuts.settings),
          run: () => (showSettings = true)
        }
      ]
    },
    {
      id: 'about',
      label: t('menu.about'),
      entries: [
        { label: t('menu.aboutItem'), run: () => (showAbout = true) },
        { label: t('menu.version', { version: APP_VERSION }), disabled: true, run: () => {} }
      ]
    }
  ])

  /** Ids whose action must work even when a text input has focus. */
  const APP_LEVEL_SHORTCUTS = new Set<ShortcutId>([
    'openFile',
    'save',
    'export',
    'print',
    'openDrawer',
    'newNote',
    'closeTab',
    'find',
    'replace',
    'searchDrawer',
    'settings'
  ])

  const FORMAT_SHORTCUTS: Partial<Record<ShortcutId, EditorAction>> = {
    bold: 'strong',
    italic: 'emphasis',
    strikethrough: 'strikethrough',
    inlineCode: 'inlineCode',
    heading1: 'heading1',
    heading2: 'heading2',
    heading3: 'heading3',
    heading4: 'heading4',
    heading5: 'heading5',
    heading6: 'heading6',
    paragraph: 'paragraph',
    blockquote: 'blockquote',
    bulletList: 'bulletList',
    orderedList: 'orderedList',
    codeBlock: 'codeBlock',
    table: 'table',
    taskStatus: 'taskStatus'
  }

  /**
   * Runs the action bound to an id. Returns false when the action does not
   * apply right now, so the key event keeps its native behaviour.
   */
  function runShortcut(id: ShortcutId): boolean {
    const formatAction = FORMAT_SHORTCUTS[id]
    if (formatAction) {
      if (!canFormat) return false
      format(formatAction)
      return true
    }
    switch (id) {
      case 'openFile':
        void openSingleFile()
        return true
      case 'openDrawer':
        void openDrawer()
        return true
      case 'newNote':
        void openNewDoc()
        return true
      case 'save':
        if (!tabs.active) return false
        void saveActive()
        return true
      case 'export':
        if (!markdownTabActive) return false
        showExport = true
        return true
      case 'print':
        // Always claim Ctrl+P. Left unconsumed the key reaches WebView2's own
        // browser print, which prints the app chrome and exactly one page: the
        // document body is `overflow: hidden`, so nothing below the viewport
        // exists for it to paginate (`docs/AUDIT.md` A-80).
        if (!tabs.active) {
          void notify(t('print.noDocument'))
          return true
        }
        showPrint = true
        return true
      case 'closeTab':
        if (!tabs.active) return false
        closeActiveTab()
        return true
      case 'undo':
      case 'redo':
      case 'selectAll':
        if (!tabs.active) return false
        editCommand(id)
        return true
      case 'deleteLine':
        if (!canEditOps) return false
        lineOp((b, p) => deleteLine(b, p))
        return true
      case 'moveLineUp':
        if (!canEditOps) return false
        lineOp((b, p) => moveLineUp(b, p))
        return true
      case 'moveLineDown':
        if (!canEditOps) return false
        lineOp((b, p) => moveLineDown(b, p))
        return true
      case 'copyLine':
        if (!canEditOps) return false
        lineOp((b, p) => copyLine(b, p))
        return true
      case 'uppercase':
        if (!canEditOps) return false
        bodyRangeOp((b, r) => toUpperCase(b, r))
        return true
      case 'lowercase':
        if (!canEditOps) return false
        bodyRangeOp((b, r) => toLowerCase(b, r))
        return true
      case 'insertDateTime':
        if (!tabs.active) return false
        insertDateTime()
        return true
      case 'find':
        if (!tabs.active) return false
        // Shortcuts toggle; the 编辑 menu still calls `openFind()` (0.20.1).
        toggleFind(false)
        return true
      case 'replace':
        if (!tabs.active) return false
        toggleFind(true)
        return true
      case 'searchDrawer':
        if (!drawer.isOpen) return false
        focusDrawerSearch()
        return true
      case 'settings':
        showSettings = true
        return true
      case 'toggleSource':
        if (!markdownTabActive) return false
        setViewMode(activeMode === 'source' ? 'wysiwyg' : 'source')
        return true
      case 'split':
        if (!markdownTabActive) return false
        setViewMode('split')
        return true
      case 'toggleSidebar':
        toggleSidebar()
        return true
      case 'outline':
        if (!markdownTabActive) return false
        toggleOutline()
        return true
      default:
        return false
    }
  }

  // Export and Markdown preview modes do not apply to plain-text files. Printing
  // does: the dialog builds an escaped text document and paginates it through the
  // same pipeline (`buildPlainTextExport`), which is what keeps Ctrl+P from
  // reaching WebView2's own one-page browser print (AUDIT A-80).
  $effect(() => {
    if (textTabActive) {
      showExport = false
    }
    // A print request made with no document (or whose tab was closed while the
    // dialog was still loading) must not fire later on some other tab.
    if (!tabs.active) {
      showPrint = false
    }
  })

  $effect(() => {
    settings.applyTheme()
  })

  $effect(() => {
    themes.applySelection()
  })

  // F2.8 timer autosave — independent from blur autosave.
  $effect(() => {
    const enabled = settings.value.autosaveTimer
    // Presets run from 10 s to 1 h; the ceiling only guards a corrupt value.
    const seconds = Math.min(86400, Math.max(10, settings.value.autosaveInterval))
    if (!enabled) return
    const timer = setInterval(() => void tabs.saveAll(), seconds * 1000)
    return () => clearInterval(timer)
  })

  /**
   * Single-file tabs watch only their own folders (non-recursive). Drawer tabs
   * are covered by the drawer watcher, so they are excluded here. The demo root
   * is a virtual URI, not a real folder, and is excluded as well.
   */
  const externalFileIds = $derived(
    tabs.tabs
      .filter(
        (tab) =>
          tab.root !== DEMO_ROOT &&
          (!drawer.isOpen || tab.root !== drawer.root)
      )
      .map((tab) => tab.id)
      .join('\n')
  )

  $effect(() => {
    const paths = externalFileIds ? externalFileIds.split('\n') : []
    void watchFiles(paths).catch(() => {
      // Not running inside Tauri, or the watcher could not start.
    })
  })

  /**
   * Consumes a pending search-result jump once the target tab is active and a
   * NEW find engine has registered for it. No frame polling: a slow first Crepe
   * startup simply delays the jump until the editor is actually ready.
   */
  $effect(() => {
    const jump = pendingJump
    if (!jump) return
    const root = drawer.root
    if (!root || !findEngineState.ready) return
    if (findEngineState.token <= jump.beforeToken) return
    // Compared through `samePath`: the active tab's id may carry different casing
    // than the drawer tree path, and then the jump would never be consumed.
    if (!samePath(tabs.active?.id ?? '', tabId(root, jump.path))) return
    pendingJump = null
    requestJumpToMatch(jump.query, jump.offset, jump.matchText)
  })

  // Crepe mounts the selection toolbar on <body>, outside the editor host. A
  // body class keeps the setting instant and avoids rebuilding the editor
  // (which would drop undo history and the caret). Default is hidden.
  $effect(() => {
    document.body.classList.toggle('mk-hide-selection-toolbar', !settings.value.selectionToolbar)
  })

  // Record the open-tab session while the feature is on. Reading every field a
  // restore would need is what subscribes this effect to tab/drawer changes.
  $effect(() => {
    if (!IS_TAURI) return
    const enabled = settings.value.restoreTabs
    const ready = sessionRestored
    const restoring = restoringSession
    const snapshot = sessionRecord()
    void snapshot
    if (!enabled || !ready || restoring) return
    scheduleSessionWrite()
  })

  // Record the active file for 文件 ▸ 最近文件. Every activation counts (open,
  // tab click, new note), but never during the startup restore: it opens every
  // tab in recorded order and would rewrite the history backwards. `untrack`
  // keeps the write from subscribing this effect to the list it just changed.
  $effect(() => {
    const tab = tabs.active
    const restoring = restoringSession
    const restored = sessionRestored
    if (!tab || restoring || !restored) return
    if (!isRestorablePath(tab.id)) return
    untrack(() => settings.rememberRecentFile(tab.id))
  })

  // Keeps the tray registration aligned with the setting and the UI language.
  // Rust no longer creates an icon at startup: a *hidden* registration still
  // leaves an Explorer entry that survives an unclean exit, so the icon is built
  // only while close-to-tray is on and deleted when it turns off (AUDIT A-82).
  $effect(() => {
    if (!IS_TAURI) return
    const enabled = settings.value.closeToTray
    void syncTray(enabled, t('tray.show'), t('tray.quit'), t('tray.tooltip')).catch(() => {
      // Tray support is desktop-only.
    })
  })

  onMount(() => {
    let watcherTimer: ReturnType<typeof setTimeout> | undefined
    let pendingDrawerEvents: ChangedPath[] = []
    let unlisten: (() => void) | undefined
    let disposed = false

    // Preferences now live in <exe>/data/settings.json (or the user-space
    // fallback). Resolve them before the first user interaction; the UI starts
    // from the browser seed so there is no blank flash. OS-originated opens
    // wait on this promise: they read 「以源码模式打开」 from it, and a launch
    // path can arrive before the file has been parsed.
    const settingsReady = settings.init().catch(() => {})
    // `theme: 'system'` must follow the OS while the app is running.
    settings.watchSystemTheme()
    // Only now is the real language known (`system` is resolved by the WebView).
    // Startup already repaired a moved registration with whatever label it
    // found; this pass makes the Explorer menu follow the interface language.
    void settingsReady.then(() => syncAssociationLanguage(settings.resolvedLanguage).catch(() => {}))
    mark('shell-mounted')
    requestAnimationFrame(() => {
      mark('shell-painted')
      debugSince('boot-to-paint', 'boot-start', 'shell-painted')
    })

    // Restoring the previous tabs must finish before the OS launch queue
    // drains, so a double-clicked file becomes the active tab. It is allowed to
    // outlast the window reveal (drawer scan + one read per file).
    const restoreReady = settingsReady.then(() => restoreSession())

    // Theme files are app-level (next to the executable) and only needed once
    // the shell is visible. Loading them after first paint keeps startup brisk.
    const loadThemes = () => void themes.load()
    if (typeof requestIdleCallback === 'function') requestIdleCallback(loadThemes)
    else setTimeout(loadThemes, 0)

    // OS-initiated closes (Alt+F4, taskbar) bypass the titlebar button, so the
    // same path must run from the window's close-requested event. Tauri prevents
    // the native close whenever a JS listener exists, so always prevent here and
    // decide explicitly: hide to tray, or exit through Rust.
    let unlistenClose: (() => void) | undefined
    // Browser/demo fallback: native close hooks are unavailable, so let the
    // browser show its own "unsaved changes" prompt.
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (tabs.dirtyCount === 0) return
      event.preventDefault()
      event.returnValue = ''
    }
    if (IS_TAURI && appWindow) {
      const win = appWindow
      void win
        .onCloseRequested(async (event) => {
          event.preventDefault()
          await requestWindowClose()
        })
        .then((fn) => {
          if (disposed) fn()
          else unlistenClose = fn
        })
        .catch(() => {
          // Not running inside Tauri.
        })
    } else {
      window.addEventListener('beforeunload', onBeforeUnload)
    }

    // The tray's "quit" item cannot save by itself; it asks the frontend to run
    // the same gate as File ▸ Exit so hidden unsaved edits are never dropped.
    let unlistenQuit: (() => void) | undefined
    void listenRequestQuit(() => void requestQuit())
      .then((fn) => {
        if (disposed) fn()
        else unlistenQuit = fn
      })
      .catch(() => {
        // Not running inside Tauri.
      })

    void listenDrawerChanges((events) => {
      // Fold every batch into one debounced pass. Without the accumulator,
      // events from an earlier batch were dropped when a later one arrived
      // before the timer fired, so a slow save could skip its tab reload.
      pendingDrawerEvents.push(...events)
      clearTimeout(watcherTimer)
      watcherTimer = setTimeout(() => {
        const batch = pendingDrawerEvents
        pendingDrawerEvents = []
        // Only a real shape change needs a rescan. A pure write used to rescan
        // the whole drawer, which cost ~0.5 s per autosave on a 5 000-file
        // drawer (docs/TASKS.md E10).
        const written = new Set(
          batch.filter((event) => event.kind !== 'remove').map((event) => event.path)
        )
        const structureChanged = batch.some(
          (event) =>
            visibleTreePath(event.path) &&
            (event.kind === 'create' ||
              // An atomic save replaces the file: Windows reports a `remove`
              // for the target and then a rename onto the same path, so a
              // remove that a create/modify replaces leaves the tree intact.
              (event.kind === 'remove' && !written.has(event.path)))
        )
        if (structureChanged) void drawer.refresh()
        if (batch.some((event) => isThemePath(event.path))) void themes.load()
        void tabs.syncFromDisk(batch)
      }, 350)
    }).then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })

    // Single-file tabs get their own debounced stream, mirroring the drawer
    // watcher so a burst of external edits collapses into one reload pass.
    let fileTimer: ReturnType<typeof setTimeout> | undefined
    let pendingFileEvents: ChangedPath[] = []
    let unlistenFiles: (() => void) | undefined
    void listenFileChanges((events) => {
      // Same accumulator as the drawer stream: a later batch must not drop the
      // paths an earlier one contributed.
      pendingFileEvents.push(...events)
      clearTimeout(fileTimer)
      fileTimer = setTimeout(() => {
        const batch = pendingFileEvents
        pendingFileEvents = []
        void tabs.syncFromDisk(batch)
      }, 350)
    })
      .then((fn) => {
        if (disposed) fn()
        else unlistenFiles = fn
      })
      .catch(() => {
        // Not running inside Tauri.
      })

    // The window is created hidden (`visible: false`) so the WebView2
    // bootstrap cannot flash a white rectangle. Reveal it after the first
    // painted frame, once settings are applied so the theme is already right.
    // Rust also shows it after 6 s as a watchdog if this never runs.
    void settingsReady
      .then(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
      )
      .then(() => {
        if (!disposed) void showMainWindow()
      })

    // Files opened from Explorer, "open with", or the command line. Windows
    // forwards them as `open-file` events, but an event emitted before this
    // listener exists is lost, so Rust also queues every request and the queue
    // is drained here and on every event — a burst of double-clicks opens every
    // file instead of only the last one.
    let unlistenOpenFile: (() => void) | undefined
    const drainLaunchQueue = async (): Promise<void> => {
      const requests = await takeLaunchFiles()
      if (!requests.length || disposed) return
      await restoreReady
      for (const request of requests) {
        if (disposed) return
        await openExternalFile(request.path, request.mode ?? undefined)
      }
    }
    void listenOpenFile(() => void drainLaunchQueue())
      .then(async (fn) => {
        if (disposed) {
          fn()
          return
        }
        unlistenOpenFile = fn
        await drainLaunchQueue()
      })
      .catch(() => {
        // Not running inside Tauri.
      })

    // Files dragged from Explorer and dropped onto the window arrive as
    // `enter`/`drop` events; the single-file path keeps the already-open
    // drawer untouched.
    let unlistenDrop: (() => void) | undefined
    if (IS_TAURI) {
      void getCurrentWindow()
        .onDragDropEvent((event) => {
          if (event.payload.type === 'drop') {
            const paths = event.payload.paths
            void restoreReady.then(() => openDroppedFiles(paths))
          }
        })
        .then((fn) => {
          if (disposed) fn()
          else unlistenDrop = fn
        })
        .catch(() => {
          // Not running inside Tauri.
        })
    }

    const onKeydown = (event: KeyboardEvent) => {
      // Input-method composition owns Enter/Escape/shortcut keys while a
      // candidate list is open (e.g. Escape cancels the composition, not the
      // find bar).
      if (event.isComposing || event.keyCode === 229) return
      // Dialogs handle their own keys; nothing behind them should react.
      if (modalOpen) return
      if (event.key === 'Escape' && openMenu) {
        // Return to the trigger so the next Tab/Arrow continues from the
        // menubar instead of from a popup that no longer exists.
        closeMenu(true)
        return
      }
      // Esc from the editor closes the find bar; the bar's own handler covers
      // the case where focus is already inside it.
      if (event.key === 'Escape' && findState.open && !event.defaultPrevented) {
        closeFind()
        return
      }
      if (event.defaultPrevented) return
      if (!(event.ctrlKey || event.metaKey)) return
      const resolved = resolveShortcuts(settings.value.shortcuts)
      const match = SHORTCUT_DEFS.find((def) => comboMatches(event, resolved[def.id]))
      if (!match) return
      // Let text fields keep their own editing keys (undo, select-all, …).
      const target = event.target as HTMLElement | null
      const inTextField =
        !!target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          (target.isContentEditable && !target.closest('.ProseMirror, .cm-content')))
      if (inTextField && !APP_LEVEL_SHORTCUTS.has(match.id)) return
      if (runShortcut(match.id)) event.preventDefault()
    }

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest?.('.ProseMirror, .cm-content')) {
        lastEditorFocus = target
      }
    }

    // The YAML card is read-only, so editing it means switching to the source
    // view; the card lives inside the editor and only signals this event.
    const onEditFrontmatter = () => {
      if (markdownTabActive) setViewMode('source')
    }

    /**
     * Escape gives focus back from the editor to the active tab.
     *
     * The editors own Tab for their own structural work (list indent, table
     * cells), so the window's Tab order never leaves them: measured on 0.20.3,
     * 42 consecutive Tab presses from the editor all stayed inside. Escape is
     * the documented way out — from there Tab walks the tab bar, then the rest
     * of the window, in the normal order.
     *
     * Only the document surface itself counts. An Escape pressed inside a
     * Crepe popup's own input (link URL, image caption) belongs to that popup,
     * which is why the check is a class match on the event target rather than
     * `closest('.ProseMirror')`.
     */
    function leaveEditorFocus(target: EventTarget | null): boolean {
      const element = target as HTMLElement | null
      const surface =
        element?.classList?.contains('ProseMirror') || element?.classList?.contains('cm-content')
      if (!surface) return false
      const activeTab = document.querySelector<HTMLElement>('.tab.active')
      if (!activeTab) return false
      activeTab.focus()
      return true
    }

    // Format-group shortcuts are matched in the *capture* phase, ahead of the
    // editor's own key handlers. ProseMirror and CodeMirror call preventDefault
    // on the keys they own, so a bubble-phase handler never sees Ctrl+Enter
    // (task-status) while the caret is in the editor. Claiming format combos in
    // capture lets them work regardless of which editor surface is focused.
    // App / view shortcuts stay on the bubble handler below, so text fields
    // and the find bar keep their own editing keys.
    const onKeydownCapture = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (modalOpen) return
      // Ctrl+Tab / Ctrl+PageDown walk the tab strip. Claimed in capture so
      // neither editor can turn the key into an indent, and ahead of the
      // shortcut table — these two are fixed navigation, not remappable.
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const backwards =
          event.key === 'PageUp' || (event.key === 'Tab' && event.shiftKey)
        const forwards =
          event.key === 'PageDown' || (event.key === 'Tab' && !event.shiftKey)
        if (forwards || backwards) {
          if (cycleTab(backwards ? -1 : 1)) {
            event.preventDefault()
            event.stopPropagation()
          }
          return
        }
      }
      // Escape leaves the editor surface (see `leaveEditorFocus`). It has to be
      // claimed in the capture phase: both editors handle Escape themselves, and
      // ProseMirror calls preventDefault() on every one of them (measured on
      // 0.20.3), so a bubble-phase handler never sees the key.
      if (
        event.key === 'Escape' &&
        !findState.open &&
        !openMenu &&
        leaveEditorFocus(event.target)
      ) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (!openMenu && !(event.ctrlKey || event.metaKey)) return
      const resolved = resolveShortcuts(settings.value.shortcuts)
      const match = SHORTCUT_DEFS.find((def) => def.group === 'format' && comboMatches(event, resolved[def.id]))
      if (!match) return
      const target = event.target as HTMLElement | null
      // Inside a plain text input, don't hijack the field's own editing keys.
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      if (runShortcut(match.id)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }

    window.addEventListener('keydown', onKeydown)
    window.addEventListener('keydown', onKeydownCapture, true)
    window.addEventListener('focusin', onFocusIn)
    window.addEventListener(FRONTMATTER_EVENT, onEditFrontmatter)
    return () => {
      disposed = true
      clearTimeout(watcherTimer)
      unlisten?.()
      unlistenClose?.()
      unlistenQuit?.()
      unlistenFiles?.()
      unlistenOpenFile?.()
      unlistenDrop?.()
      window.removeEventListener('keydown', onKeydown)
      window.removeEventListener('keydown', onKeydownCapture, true)
      window.removeEventListener('focusin', onFocusIn)
      window.removeEventListener(FRONTMATTER_EVENT, onEditFrontmatter)
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  })

  /** Opens a single file through the system picker (single-file mode). */
  async function openSingleFile(): Promise<void> {
    const path = await pickOpenFile()
    if (path) await openExternalFile(path)
  }

  /** Keeps the drawer menu's recent list bounded and de-duplicated. */
  function rememberDrawer(root: string): void {
    if (!root || root === DEMO_ROOT) return
    const next = [root, ...settings.value.recentDrawers.filter((item) => item !== root)].slice(0, 10)
    settings.update({ recentDrawers: next })
  }

  async function openRecentDrawer(root: string): Promise<void> {
    if (!(await flushDirtyTabs())) return
    const previous = drawer.root
    const opened = await drawer.open(root)
    if (!opened) {
      await notify(drawer.error ? errorMessage(drawer.error) : t('alerts.openFailed', { folder: root }))
      return
    }
    if (previous) tabs.closeRoot(previous)
    rememberDrawer(root)
    await themes.load()
    await reportDrawerHealth()
  }

  /**
   * 文件 ▸ 最近文件: reopen a remembered path. Files inside the open drawer are
   * activated as drawer tabs (never duplicated), everything else opens in
   * single-file mode. A path that no longer opens offers to drop itself from the
   * list instead of failing silently.
   */
  async function openRecentFile(path: string): Promise<void> {
    try {
      await tabs.openAbsolute(path)
    } catch (cause) {
      const choice = await ask({
        title: t('alerts.recentMissingTitle'),
        message: t('alerts.recentMissingBody', { path }),
        detail: errorMessage(cause),
        buttons: [
          { id: 'remove', label: t('alerts.recentRemove'), kind: 'danger' },
          { id: 'keep', label: t('alerts.recentKeep'), kind: 'ghost' }
        ],
        cancelId: 'keep'
      })
      if (choice === 'remove') settings.forgetRecentFile(path)
    }
  }

  async function clearRecentFiles(): Promise<void> {
    if (!settings.value.recentFiles.length) return
    const choice = await ask({
      title: t('alerts.clearRecentFilesTitle'),
      message: t('alerts.clearRecentFilesBody'),
      buttons: [
        { id: 'clear', label: t('alerts.clearConfirm'), kind: 'danger' },
        { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
      ],
      cancelId: 'cancel'
    })
    if (choice === 'clear') settings.clearRecentFiles()
  }

  async function clearRecentDrawers(): Promise<void> {
    if (!settings.value.recentDrawers.length) return
    const choice = await ask({
      title: t('alerts.clearRecentDrawersTitle'),
      message: t('alerts.clearRecentDrawersBody'),
      buttons: [
        { id: 'clear', label: t('alerts.clearConfirm'), kind: 'danger' },
        { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
      ],
      cancelId: 'cancel'
    })
    if (choice === 'clear') settings.clearRecentDrawers()
  }

  /**
   * 文件 ▸ 以编码打开: re-read the on-disk bytes, either with an explicit
   * encoding or with auto-detection (`null`). Discards unsaved edits after an
   * explicit confirmation; never writes to disk.
   *
   * `bom` is the save target for a UTF-8 read: choosing 「UTF-8 BOM」 on a file
   * without one opens the text immediately and writes the BOM on the next save
   * (ADR-065). Auto-detection keeps whatever the file carries.
   */
  async function reopenAs(encoding: Encoding | null, bom = false): Promise<void> {
    const tab = tabs.active
    if (!tab) return
    if (tab.dirty) {
      const choice = await ask({
        title: t('alerts.reopenDiscardTitle'),
        message: t('alerts.reopenDiscardBody', { title: tab.title }),
        buttons: [
          { id: 'discard', label: t('alerts.reopenDiscard'), kind: 'danger' },
          { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
        ],
        cancelId: 'cancel'
      })
      if (choice !== 'discard') return
    }
    try {
      const lossy = await tabs.reloadAs(tab.id, encoding, encoding === 'utf8' ? bom : false)
      if (lossy) {
        await notify(
          t('alerts.reopenLossy', {
            encoding: encodingLabel(tab.encoding, tab.bom)
          })
        )
      }
    } catch (cause) {
      await notify(errorMessage(cause))
    }
  }

  /**
   * 文件 ▸ 转换为编码: switch the save target and write immediately. A failure
   * (unrepresentable characters, a conflict) rolls the target back, so the tab
   * is never left in a state where every later save is blocked.
   */
  async function convertTo(encoding: Encoding, bom: boolean): Promise<void> {
    const tab = tabs.active
    if (!tab) return
    if (isCurrentEncoding(tab.encoding, tab.bom, encoding, bom)) return
    const label = encodingLabel(encoding, bom)
    const { outcome, error } = await tabs.convertEncoding(tab.id, encoding, bom)
    if (outcome === 'saved') {
      await notify(t('alerts.converted', { encoding: label }))
    } else if (outcome === 'conflict') {
      await notify(t('alerts.convertConflict', { encoding: label }))
    } else if (outcome === 'error') {
      await notify(
        error ? errorMessage(error) : t('alerts.convertFailed', { encoding: label })
      )
    }
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }

  /**
   * Warns when a drawer opened in a degraded mode: the app's own folders could
   * not be created (A-64), or the file watcher failed so automatic refresh is
   * off while the drawer itself works (TASKS E39). Both are warnings, not
   * failures: the drawer is already applied either way.
   */
  async function reportDrawerHealth(): Promise<void> {
    if (!drawer.appDirsOk) await notify(t('alerts.attachmentDir'))
    if (!drawer.watchOk) await notify(t('alerts.drawerWatch'))
  }

  async function showIndexStatus(): Promise<void> {
    if (!drawer.root) return
    try {
      const status = await drawerIndexStatus(drawer.root)
      await notify(
        t('drawer.indexStatusText', {
          path: status.path || '—',
          count: String(status.fileCount),
          size: formatBytes(status.sizeBytes)
        })
      )
    } catch (cause) {
      await notify(errorMessage(cause))
    }
  }

  async function clearIndex(): Promise<void> {
    if (!drawer.root) return
    try {
      await clearDrawerIndex(drawer.root)
      await notify(t('drawer.indexCleared'))
    } catch (cause) {
      await notify(errorMessage(cause))
    }
  }

  async function rebuildIndex(): Promise<void> {
    if (!drawer.root) return
    try {
      // Not awaited: the rebuild starts now, the notice is informational. It
      // stays queued above the 「已完成」 notice if the user is still reading.
      void notify(t('drawer.indexRebuilding'))
      await rebuildDrawerIndex(drawer.root)
      await notify(t('drawer.indexRebuilt'))
    } catch (cause) {
      await notify(errorMessage(cause))
    }
  }

  async function openDrawer(): Promise<boolean> {
    // Save edits before the old drawer's tabs go away; a conflict or a failed
    // write cancels the switch instead of silently dropping text.
    if (!(await flushDirtyTabs())) return false
    const previous = drawer.root
    const opened = await drawer.choose()
    if (opened) {
      // Single-file tabs live in their own folders and stay open.
      if (previous) tabs.closeRoot(previous)
      rememberDrawer(drawer.root!)
      await themes.load()
      await reportDrawerHealth()
    } else if (drawer.error) {
      await notify(errorMessage(drawer.error))
    }
    return opened
  }

  async function openDemo(): Promise<void> {
    // The demo drawer replaces every tab from the previous root; save first so
    // an in-memory/demo switch never drops unsaved text.
    if (!(await flushDirtyTabs())) return
    const previous = drawer.root
    await drawer.openDemo()
    if (previous) tabs.closeRoot(previous)
    await themes.load()
    await tabs.open(DEMO_ROOT, WELCOME_DOC)
  }

  /**
   * Saves every dirty tab before the window closes or the drawer is replaced.
   * Persistable files are written silently (the normal path). Tabs that cannot
   * be written — the in-memory demo drawer, a conflict, a failed write — raise
   * an in-app dialog instead of `window.alert`; the caller aborts unless the
   * user explicitly chooses to discard. Never returns true while text that
   * cannot be recovered is still only in memory.
   */
  async function flushDirtyTabs(intent: 'quit' | 'continue' = 'continue'): Promise<boolean> {
    if (tabs.dirtyCount === 0) return true
    // saveAll also waits for writes that were already in flight (E12); the
    // second pass flushes anything typed while such a write was running.
    await tabs.saveAll()
    if (tabs.dirtyCount === 0) return true

    const blocked = tabs.tabs.filter((tab) => tab.dirty)
    // Surface a real failing tab so its conflict banner stays visible behind
    // the modal, instead of only listing a name.
    const real = blocked.find((tab) => tab.root !== DEMO_ROOT)
    if (real) tabs.select(real.id)

    const shown = blocked.slice(0, 8).map((tab) => {
      const reason =
        tab.root === DEMO_ROOT
          ? t('ask.reasonDemo')
          : tabs.conflicts[tab.id] === 'missing'
            ? t('ask.reasonMissing')
            : tabs.conflicts[tab.id] === 'changed'
              ? t('ask.reasonChanged')
              : tabs.saveError
                ? errorMessage(tabs.saveError)
                : t('ask.reasonFailed')
      return `· ${tab.title}：${reason}`
    })
    if (blocked.length > 8) shown.push(t('session.more', { count: blocked.length - 8 }))
    if (blocked.some((tab) => tab.root === DEMO_ROOT)) shown.push(t('ask.demoHint'))

    const choice = await ask({
      title: t('ask.unsavableTitle'),
      message: t(intent === 'quit' ? 'ask.unsavableQuit' : 'ask.unsavableContinue'),
      detail: shown.join('\n'),
      buttons: [
        {
          id: 'discard',
          label: t(intent === 'quit' ? 'ask.discardAndQuit' : 'ask.discardAndContinue'),
          kind: 'danger'
        },
        { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
      ],
      cancelId: 'cancel'
    })
    return choice === 'discard'
  }

  /**
   * Rust returns canonicalized Windows paths with the `\\?\` prefix; strip it
   * so OS-supplied paths and Drawer roots can be compared as plain strings.
   */
  function plainPath(path: string): string {
    const slashed = path.replace(/\\/g, '/')
    const unc = slashed.replace(/^\/\/\?\/unc\//i, '//')
    return unc.replace(/^\/\/\?\//, '')
  }

  /**
   * Opens a document handed over by the OS in single-file mode: exactly one
   * file is read, and its folder becomes the tab's read/write base. The folder
   * is never scanned or watched recursively, and the open drawer is untouched.
   *
   * `mode` is only set for OS-originated opens (double-click, CLI, drag-drop)
   * when 「以源码模式打开」 is on; the in-app file picker keeps 预览 so the
   * user's explicit choice is not overridden by an Explorer preference.
   */
  async function openExternalFile(rawPath: string, mode?: ViewMode): Promise<void> {
    const target = plainPath(rawPath)
    if (!isTextFile(target)) {
      await notify(t('drawer.unsupported'))
      return
    }
    try {
      await tabs.openAbsolute(target, mode)
    } catch (cause) {
      await notify(errorMessage(cause))
    }
  }

  /**
   * Opens one or more files dropped onto the window. Reuses the same
   * single-file path the OS launch uses, so an already-open tab is activated
   * instead of duplicated. A drop has no source/preview verb, so it keeps the
   * default preview like a plain double-click.
   */
  async function openDroppedFiles(paths: string[]): Promise<void> {
    for (const path of paths) {
      await openExternalFile(path)
    }
  }

  /**
   * Opens a drawer search result and queues a jump to the matched text.
   * The jump is applied by the effect above when the editor's find surface is
   * ready — first open of a rich editor is asynchronous and can outlast any
   * fixed frame budget.
   */
  async function openSearchHit(
    path: string,
    query: string,
    offset: number,
    matchText: string
  ): Promise<void> {
    const root = drawer.root
    if (!root) return
    const targetId = tabId(root, path)
    const wasActive = !!tabs.active && samePath(tabs.active.id, targetId)
    const beforeToken = findEngineState.token
    try {
      await tabs.open(root, path)
      // Already-open tab with a ready editor: jump immediately, no waiting.
      if (wasActive && findEngineState.ready) {
        requestJumpToMatch(query, offset, matchText)
        return
      }
      const token = ++jumpToken
      pendingJump = { path, query, offset, matchText, beforeToken, token }
      // Drop a jump that never found its editor so it cannot fire on a later,
      // unrelated tab.
      setTimeout(() => {
        if (pendingJump?.token === token) pendingJump = null
      }, 10000)
    } catch (cause) {
      await notify(errorMessage(cause))
    }
  }

  /** True when `tab` is a drawer tab, or a single-file tab inside `drawerRoot`. */
  function activeTabWithinDrawer(tab: { id: string; root: string }, drawerRoot: string): boolean {
    if (tab.root === drawerRoot) return true
    const tabKey = tab.id.replace(/\\/g, '/').toLowerCase()
    const drawerKey = drawerRoot.replace(/\\/g, '/').toLowerCase()
    return tabKey.startsWith(`${drawerKey}/`)
  }

  /**
   * Explicit upgrade: turn a single-file tab's folder into a drawer. Guarded
   * both here and in the menu so a single-file session can never trigger a
   * recursive folder scan by accident.
   */
  async function openContainingDrawer(): Promise<void> {
    const tab = tabs.active
    if (!tab || drawer.root === null) return
    if (drawer.root === tab.root || activeTabWithinDrawer(tab, drawer.root)) return
    if (!(await flushDirtyTabs())) return
    const previous = drawer.root
    const opened = await drawer.open(tab.root)
    if (!opened) {
      await notify(drawer.error ? errorMessage(drawer.error) : t('alerts.openFailed', { folder: tab.root }))
      return
    }
    if (previous) tabs.closeRoot(previous)
    rememberDrawer(drawer.root!)
    await themes.load()
    await reportDrawerHealth()
  }

  /**
   * Root + relative folder that a new note is created in. When a drawer is
   * open the drawer root is used; otherwise (single-file mode) the active
   * tab's own folder becomes the read/write base.
   */
  const newDocRoot = $derived(
    drawer.isOpen ? drawer.root! : (tabs.active?.root ?? DEMO_ROOT)
  )

  async function openNewDoc(folder?: string): Promise<void> {
    // In single-file mode there is no drawer, so the new note lands in the
    // active tab's own folder. When no tab is open at all, ask for a drawer
    // (desktop) or fall back to the demo drawer (browser preview).
    if (!drawer.isOpen && !tabs.active) {
      if (IS_TAURI) {
        const opened = await openDrawer()
        if (!opened) return
      } else {
        await openDemo()
        if (!drawer.isOpen) return
      }
    }
    newDocFolder =
      folder ??
      (tabs.active
        ? dirname(tabs.active.id.replace(/\\/g, '/').replace(newDocRoot.replace(/\\/g, '/') + '/', ''))
        : '')
    showNewDoc = true
  }

  async function createNewDoc(name: string, content: string): Promise<void> {
    await tabs.createAndOpen(newDocRoot, newDocFolder, name, content)
  }

  async function saveActive(force = false): Promise<void> {
    const tab = tabs.active
    if (!tab) return
    const outcome = await tabs.save(tab.id, force)
    // Conflicts surface as a non-blocking banner above the editor.
    if (outcome === 'error' && tabs.saveError) {
      await notify(errorMessage(tabs.saveError))
    }
  }

  function toggleSidebar(): void {
    // Without a drawer there is no tree to show; the tab-bar button and the
    // 视图 menu item are disabled in that state too.
    if (!drawer.isOpen) return
    settings.update({ sidebarVisible: !settings.value.sidebarVisible })
  }

  function toggleOutline(): void {
    settings.update({ outlineVisible: !outlineVisible })
  }

  function setMenu(id: string | null): void {
    if (id && !openMenu) {
      focusBeforeMenu = document.activeElement as HTMLElement | null
    }
    openMenu = id
    openSubmenu = null
  }

  function toggleMenu(id: string, keyboard = false): void {
    if (openMenu === id) {
      setMenu(null)
      return
    }
    setMenu(id)
    // A keyboard "click" carries `detail === 0`; a pointer click carries 1+, so
    // this is how Enter/Space can land on the first row without stealing focus
    // from the trigger on a mouse click. Do not preventDefault the key instead:
    // the button's own activation still fires and toggles the menu straight
    // back closed (measured 0.21.0).
    if (keyboard) void focusMenuRow(id, 'first')
  }

  function hoverMenu(id: string): void {
    // Only a menu that is already open follows the pointer across triggers;
    // hovering a closed menubar must not open anything.
    if (!openMenu || openMenu === id) return
    setMenu(id)
  }

  /** Closes the popup and, optionally, hands focus back to its trigger. */
  function closeMenu(focusTrigger: boolean): void {
    const id = openMenu
    setMenu(null)
    if (!focusTrigger || !id) return
    const index = menus.findIndex((menu) => menu.id === id)
    document.querySelectorAll<HTMLElement>('.menu-trigger')[index]?.focus()
  }

  /** Direct rows of a popup level: disabled entries and separators excluded. */
  function popupRows(root: HTMLElement): HTMLElement[] {
    return [...root.children].filter(
      (el): el is HTMLElement =>
        el instanceof HTMLElement &&
        el.classList.contains('menu-item') &&
        !el.classList.contains('disabled') &&
        !(el instanceof HTMLButtonElement && el.disabled)
    )
  }

  /** Focuses the first/last row of a popup once Svelte has rendered it. */
  async function focusMenuRow(menuId: string, position: 'first' | 'last'): Promise<void> {
    await tick()
    const pop = document.querySelector<HTMLElement>(
      `.menu-root[data-menu="${menuId}"] > .menu-pop`
    )
    if (!pop) return
    const rows = popupRows(pop)
    const row = position === 'first' ? rows[0] : rows[rows.length - 1]
    row?.focus()
  }

  /**
   * Opens a group's flyout from the keyboard and lands on its first row.
   *
   * Hover opens the same flyout through CSS; `openSubmenu` is the explicit half,
   * because a key press cannot set `:hover` — and focusing a child inside a
   * `display: none` flyout is a no-op, so the class has to be applied first.
   */
  async function openGroupMenu(group: HTMLElement): Promise<void> {
    const label = group.querySelector('.menu-label')?.textContent ?? null
    const sub = group.querySelector<HTMLElement>(':scope > .menu-sub')
    if (label === null || !sub) return
    openSubmenu = label
    await tick()
    popupRows(sub)[0]?.focus()
  }

  /**
   * Menubar keys: the arrows move between triggers and open the popup; Enter
   * and Space reach `toggleMenu` through the button's own click, which is also
   * what makes them land on the first row (see `toggleMenu`).
   */
  async function onMenuTriggerKeydown(event: KeyboardEvent, index: number): Promise<void> {
    const menu = menus[index]
    if (!menu) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setMenu(menu.id)
      await focusMenuRow(menu.id, event.key === 'ArrowDown' ? 'first' : 'last')
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowRight' ? 1 : -1
      const next = (index + delta + menus.length) % menus.length
      const wasOpen = !!openMenu
      if (wasOpen) setMenu(menus[next].id)
      document.querySelectorAll<HTMLElement>('.menu-trigger')[next]?.focus()
      if (wasOpen) await focusMenuRow(menus[next].id, 'first')
    }
  }

  /**
   * Keys inside a popup. Every row is `tabindex="-1"` (the trigger is the tab
   * stop), so the arrows are the only way around: Up/Down walk the open level,
   * Right opens a flyout, Left closes it, Escape unwinds one level at a time.
   */
  async function onMenuKeydown(event: KeyboardEvent): Promise<void> {
    const target = event.target as HTMLElement
    const pop = target.closest<HTMLElement>('.menu-pop')
    if (!pop) return
    const sub = target.closest<HTMLElement>('.menu-sub')
    const group = target.closest<HTMLElement>('.menu-group')
    const rows = popupRows(sub ?? pop)
    const at = rows.indexOf(target)

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        if (rows.length) rows[(at + 1) % rows.length].focus()
        return
      case 'ArrowUp':
        event.preventDefault()
        if (rows.length) rows[(at - 1 + rows.length) % rows.length].focus()
        return
      case 'Home':
        event.preventDefault()
        rows[0]?.focus()
        return
      case 'End':
        event.preventDefault()
        rows[rows.length - 1]?.focus()
        return
      case 'ArrowRight':
        if (!group || sub) return
        event.preventDefault()
        await openGroupMenu(group)
        return
      case 'ArrowLeft':
        event.preventDefault()
        if (sub && group) {
          openSubmenu = null
          await tick()
          group.focus()
        } else {
          closeMenu(true)
        }
        return
      case 'Escape':
        // Handled here so the popup closes one level at a time and focus
        // returns to a predictable place; the window handler would close
        // everything at once.
        event.preventDefault()
        event.stopPropagation()
        if (sub && group) {
          openSubmenu = null
          await tick()
          group.focus()
        } else {
          closeMenu(true)
        }
        return
      case 'Tab':
        // Close from the trigger, not from a row that is about to be removed:
        // the default Tab then continues from the menubar.
        closeMenu(true)
        return
      case 'Enter':
      case ' ':
        if (group && !sub) {
          event.preventDefault()
          await openGroupMenu(group)
        }
        return
    }
  }

  function chooseMenu(run: () => void): void {
    const previous = lastEditorFocus?.isConnected ? lastEditorFocus : focusBeforeMenu
    focusBeforeMenu = null
    openMenu = null
    openSubmenu = null
    if (previous?.isConnected) previous.focus()
    run()
  }

  function closeMenuOnOutsideClick(event: MouseEvent): void {
    if (!openMenu) return
    const target = event.target as Element | null
    if (!target?.closest?.('.menubar')) openMenu = null
  }

  function format(action: EditorAction): void {
    const applied = runEditorAction(action)
    // 切换任务状态 only cycles the list item at the cursor. On a plain paragraph
    // it used to fail without a word, which reads like a broken menu item.
    if (!applied && action === 'taskStatus' && canFormat) {
      void notify(t('alerts.taskStatusNeedsList'))
    }
  }

  function editCommand(command: 'undo' | 'redo' | 'selectAll'): void {
    // ProseMirror and CodeMirror both handle the standard editing shortcuts;
    // dispatching the key event works for either editor without knowing which
    // one is mounted.
    const target = lastEditorFocus?.isConnected
      ? lastEditorFocus
      : (document.activeElement as HTMLElement | null)
    if (!target) return
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: command === 'selectAll' ? 'a' : 'z',
        ctrlKey: true,
        shiftKey: command === 'redo',
        bubbles: true,
        cancelable: true
      })
    )
  }


  /**
   * The current selection range in the active document ({ from, to }). Reads the
   * DOM selection when a ProseMirror / CodeMirror surface has focus; returns null
   * when nothing is selected (callers then operate on the whole document or the caret).
   */
  function activeSelection(): { from: number; to: number } | null {
    const sel = document.getSelection()
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null
    const range = sel.getRangeAt(0)
    const root =
      range.startContainer.nodeType === Node.TEXT_NODE
        ? range.startContainer.parentElement ?? range.startContainer
        : range.startContainer
    if (!(root instanceof HTMLElement) || !root.classList.contains('editor-host')) return null
    const rootEl = root
    const countTo = (node: Node, offset: number): number => {
      const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT)
      let total = 0
      let current: Node | null = walker.nextNode()
      while (current) {
        if (current === node) {
          total += offset
          break
        }
        total += current.textContent?.length ?? 0
        current = walker.nextNode()
      }
      return total
    }
    const from = countTo(range.startContainer, range.startOffset)
    const to = countTo(range.endContainer, range.endOffset)
    const lo = Math.min(from, to)
    const hi = Math.max(from, to)
    return { from: lo, to: hi }
  }

  /**
   * Character offset of the caret in the active document. Reads the DOM selection
   * when a ProseMirror / CodeMirror surface has focus; falls back to the whole
   * document start so the op still does something reasonable.
   */
  /**
   * Caret offset in the document text when the DOM selection is inside the rich
   * editor's ProseMirror and no YAML front matter card is present (the card would
   * desync DOM text offsets from markdown offsets). Otherwise -1, meaning the
   * caller should append at the end instead of guessing a wrong offset.
   */
  function activeEditOffset(): number {
    const sel = document.getSelection()
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      // A non-collapsed selection is a text range, not a caret; inserts target its start.
    }
    if (!sel || sel.rangeCount === 0) return -1
    const range = sel.getRangeAt(0)
    const start = range.startContainer
    // Only trust the DOM caret when it is inside the rich editor's content AND
    // the document has no YAML card (which would shift the offset).
    const inProse = !!(start as Element).closest?.('.ProseMirror')
    // Every open tab now keeps its own editor mounted, so a YAML card in a
    // hidden pane must not disable caret-precise inserts in the visible one.
    const hasYaml = !!document.querySelector('.editor-pane:not(.pane-hidden) .mk-frontmatter')
    if (!inProse || hasYaml) return -1
    const host = (start as Element).closest?.('.editor-host')
    if (!(host instanceof HTMLElement)) return -1
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
    let count = 0
    let node: Node | null = walker.nextNode()
    while (node) {
      if (node === start) {
        count += range.startOffset
        break
      }
      count += node.textContent?.length ?? 0
      node = walker.nextNode()
    }
    return count
  }




  /**
   * Caret / selection from the registered text surface, falling back to the
   * DOM selection. Both are whole-document offsets including the YAML block.
   */
  function currentTextRange(): OpRange | null {
    return activeTextSelection() ?? activeSelection()
  }

  /**
   * Runs a line op on the editor body (pos = line offset within the body),
   * leaving the YAML front matter untouched.
   */
  function lineOp(fn: (body: string, pos: number) => string): void {
    const range = currentTextRange()
    if (!range) return
    transformActiveBody((body, yaml) => {
      // Offsets are full-document; the YAML block is always at the front.
      const pos = Math.max(0, Math.min(range.from - yaml.length, body.length))
      return { yaml, body: fn(body, pos) }
    })
  }

  /**
   * Case ops apply to the selected body range; with a collapsed selection they
   * apply to the caret's line, never silently to the whole document.
   */
  function bodyRangeOp(fn: (body: string, range: OpRange | null) => string): void {
    const selection = currentTextRange()
    if (!selection) return
    transformActiveBody((body, yaml) => {
      const from = Math.max(0, Math.min(selection.from - yaml.length, body.length))
      const to = Math.max(from, Math.min(selection.to - yaml.length, body.length))
      const range = from === to ? lineRangeAt(body, from) : { from, to }
      return { yaml, body: fn(body, range) }
    })
  }

  /** Whole-body op (case / whitespace / URL convert) that preserves the YAML card. */
  function bodyFullOp(fn: (body: string) => string): void {
    transformActiveBody((body, yaml) => ({ yaml, body: fn(body) }))
  }

  /**
   * 编辑 ▸ 转换网址为 MD 链接（全文）.
   *
   * The only way a plain URL becomes a link: bare URLs are kept as text by the
   * parser (`plain-url.ts`), so this is a deliberate rewrite rather than a
   * setting to toggle. It works in 源码 / 纯文本 and in 预览 / 分栏 alike — the
   * rewrite goes through the Markdown body, the resulting `[url](url)` parses
   * back into a link node, and the rich serializer (`resourceLink: true`) writes
   * that same form, so a keystroke can no longer undo it (0.20.2, ADR-070).
   */
  function convertUrlsToMarkdownLinks(): void {
    bodyFullOp(convertUrlsToLinks)
  }

  /** Inserts the current local date/time (YYYY-MM-DD HH:mm:ss) at the caret. */
  function insertDateTime(): void {
    const now = new Date()
    const p2 = (n: number) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())}:${p2(now.getSeconds())}`
    const range = currentTextRange()
    const offset = range ? range.from : activeEditOffset()
    transformActiveText((text) => {
      if (offset < 0) return text + (text.endsWith('\n') || text === '' ? '' : '\n') + stamp + '\n'
      return text.slice(0, offset) + stamp + text.slice(offset)
    })
  }

  /**
   * Inserts an empty YAML front matter block at the top when the tab has none.
   * An existing block is reported instead of silently doing nothing (0.20.1).
   */
  function insertYaml(): void {
    const tab = tabs.active
    if (!tab || tab.kind !== 'markdown') return
    if (hasFrontmatter(tab.content)) {
      void notify(t('alerts.yamlExists'))
      return
    }
    transformActiveBody((body, yaml) => {
      // The block lives only on the front of the document; a stale `yaml` here
      // means another surface won the race, so keep it.
      if (hasFrontmatter(yaml)) return { yaml, body }
      return { yaml: '---\ntitle:\ndate:\ntags:\n---\n\n', body }
    })
  }
  function closeActiveTab(): void {
    const tab = tabs.active
    if (tab) void requestCloseTab(tab.id)
  }

  /**
   * Ctrl+Tab / Ctrl+PageDown and their reverse (see `onKeydownCapture`).
   *
   * Returns false when there is nothing to cycle through, so the key keeps its
   * default meaning instead of being swallowed on a single-tab document.
   * Wraps at both ends, like every other tab strip.
   */
  function cycleTab(delta: number): boolean {
    const list = tabs.tabs
    if (list.length < 2) return false
    const current = list.findIndex((tab) => tab.id === tabs.activeId)
    const from = current < 0 ? 0 : current
    const next = (from + delta + list.length) % list.length
    tabs.select(list[next].id)
    return true
  }

  /**
   * × / 文件 ▸ 关闭标签 / Ctrl+W. Unsaved edits are asked about first — the
   * answer must arrive before anything leaves the bar, otherwise "取消" has
   * nothing left to restore (the old `window.confirm` was an async Tauri
   * dialog, so it was always truthy and the tab closed immediately).
   */
  async function requestCloseTab(id: string): Promise<void> {
    const tab = tabs.tabs.find((item) => item.id === id)
    if (!tab) return
    if (!tab.dirty) {
      tabs.close(id)
      return
    }
    if (tab.root === DEMO_ROOT) {
      // The demo drawer has no disk file; "save" cannot work, so only offer
      // discard/cancel instead of a button that silently fails.
      const discard = await ask({
        title: t('ask.unsavableTitle'),
        message: t('ask.demoClose', { title: tab.title }),
        detail: tab.path,
        buttons: [
          { id: 'discard', label: t('ask.discardAndClose'), kind: 'danger' },
          { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
        ],
        cancelId: 'cancel'
      })
      if (discard === 'discard') tabs.close(id, true)
      return
    }
    const choice = await ask({
      title: t('ask.unsavedTitle'),
      message: t('ask.unsavedClose', { title: tab.title }),
      detail: tab.path,
      buttons: [
        { id: 'save', label: t('ask.saveAndClose'), kind: 'primary' },
        { id: 'discard', label: t('ask.discardAndClose'), kind: 'danger' },
        { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
      ],
      cancelId: 'cancel'
    })
    if (choice !== 'save' && choice !== 'discard') return
    if (choice === 'save') {
      // 'conflict' / 'error' keep the tab and its text; the banner explains why.
      const outcome = await tabs.save(id, true)
      if (outcome !== 'saved' && outcome !== 'noop') {
        tabs.select(id)
        return
      }
    }
    tabs.close(id, true)
  }

  /** File ▸ 搜索抽屉: filters the sidebar by file name and content. */
  function focusDrawerSearch(): void {
    if (!settings.value.sidebarVisible) {
      settings.update({ sidebarVisible: true })
    }
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('.sidebar-search input')
      input?.focus()
      input?.select()
    })
  }

  async function minimizeWindow(): Promise<void> {
    try {
      await appWindow?.minimize()
    } catch {
      // Not running inside Tauri.
    }
  }

  async function toggleMaximizeWindow(): Promise<void> {
    try {
      await appWindow?.toggleMaximize()
    } catch {
      // Not running inside Tauri.
    }
  }

  /**
   * Titlebar close button and OS close requests share this path. With
   * close-to-tray off (the default) it quits the process; with it on, the
   * window hides and the tray icon keeps the app alive.
   */
  let quitInFlight = false

  async function requestWindowClose(): Promise<void> {
    if (!settings.value.closeToTray) {
      await requestQuit()
      return
    }
    // Hiding keeps every tab alive in memory, so it must not run the
    // save/confirm gate: an unsavable demo tab would otherwise block the hide
    // with a dialog on every close.
    try {
      // No tray icon (unexpected) means hiding would strand the process.
      if (!(await hideMainWindow())) await requestQuit()
    } catch {
      // Not running inside Tauri.
    }
  }

  /**
   * File ▸ Exit and the tray's "quit" item. Close-to-tray must not intercept
   * this path: save first, then end the process.
   */
  async function requestQuit(): Promise<void> {
    if (quitInFlight) return
    quitInFlight = true
    try {
      if (!(await flushDirtyTabs('quit'))) return
      // Record the tabs before the process dies; the debounced write may still
      // be pending, and the next launch must see the exact current tab set.
      await persistSessionNow()
      await exitApp()
    } catch {
      // Not running inside Tauri.
    } finally {
      quitInFlight = false
    }
  }
</script>

<svelte:window onclick={closeMenuOnOutsideClick} />

<div class="app" class:sidebar-hidden={!drawer.isOpen || !settings.value.sidebarVisible}>
  <header class="menubar" data-tauri-drag-region>
    <img class="app-mark" src={logo} alt="" data-tauri-drag-region />

    <div class="menus" role="menubar" aria-label={t('app.menuAria')}>
      {#each menus as menu, menuIndex (menu.id)}
        <div
          class="menu-root"
          role="none"
          data-menu={menu.id}
          onmouseenter={() => hoverMenu(menu.id)}>
          <button
            class="menu-trigger"
            class:open={openMenu === menu.id}
            aria-haspopup="menu"
            aria-expanded={openMenu === menu.id}
            onclick={(event) => toggleMenu(menu.id, event.detail === 0)}
            onkeydown={(event) => void onMenuTriggerKeydown(event, menuIndex)}>
            {menu.label}
          </button>
          {#if openMenu === menu.id}
            <div
              class="menu-pop"
              role="menu"
              tabindex="-1"
              aria-label={menu.label}
              onkeydown={(event) => void onMenuKeydown(event)}>
              {#each menu.entries as item}
                {#if 'separator' in item}
                  <div class="menu-sep" role="separator"></div>
                {:else if 'children' in item}
                  <div
                    class="menu-item menu-group"
                    class:disabled={!!item.disabled}
                    class:open={openSubmenu === item.label}
                    role="menuitem"
                    tabindex="-1"
                    aria-haspopup="menu"
                    aria-expanded={openSubmenu === item.label}
                    aria-disabled={item.disabled}>
                    <!-- Same check gutter as a real item, so every label in the
                         popup starts on one column (a group can never be checked). -->
                    <span class="menu-check" aria-hidden="true"></span>
                    <span class="menu-label">{item.label}</span>
                    <span class="menu-arrow" aria-hidden="true">›</span>
                    <div class="menu-sub" role="menu">
                      {#each item.children as child}
                        {#if 'separator' in child}
                          <div class="menu-sep" role="separator"></div>
                        {:else}
                          <button
                            class="menu-item"
                            role="menuitem"
                            tabindex="-1"
                            disabled={child.disabled}
                            title={child.title}
                            onclick={() => chooseMenu(child.run)}>
                            <span class="menu-check">{child.checked ? '✓' : ''}</span>
                            <span class="menu-label">{child.label}</span>
                            {#if child.shortcut}
                              <span class="menu-shortcut">{child.shortcut}</span>
                            {/if}
                          </button>
                        {/if}
                      {/each}
                    </div>
                  </div>
                {:else}
                  <button
                    class="menu-item"
                    role="menuitem"
                    tabindex="-1"
                    disabled={item.disabled}
                    title={item.title}
                    onclick={() => chooseMenu(item.run)}>
                    <span class="menu-check">{item.checked ? '✓' : ''}</span>
                    <span class="menu-label">{item.label}</span>
                    {#if item.shortcut}
                      <span class="menu-shortcut">{item.shortcut}</span>
                    {/if}
                  </button>
                {/if}
              {/each}
            </div>
          {/if}
        </div>
      {/each}
    </div>

    <div class="menubar-spacer" data-tauri-drag-region></div>

    {#if IS_TAURI}
      <div class="window-controls">
        <button
          class="window-btn"
          title={t('app.minimize')}
          aria-label={t('app.minimize')}
          onclick={() => void minimizeWindow()}>–</button>
        <button
          class="window-btn"
          title={t('app.maximize')}
          aria-label={t('app.maximizeAria')}
          onclick={() => void toggleMaximizeWindow()}>□</button>
        <button
          class="window-btn close"
          title={t('common.close')}
          aria-label={t('app.closeWindow')}
          onclick={() => void requestWindowClose()}>×</button>
      </div>
    {/if}
  </header>

  <TabBar onnew={() => void openNewDoc()} onclose={(id) => void requestCloseTab(id)}>
    {#snippet leading()}
      <button
        class="icon-btn tabbar-edge-btn"
        class:active={drawer.isOpen && settings.value.sidebarVisible}
        title={t('app.sidebarToggle')}
        aria-label={t('app.sidebarToggle')}
        disabled={!drawer.isOpen}
        onclick={toggleSidebar}>☰</button>
    {/snippet}
    {#snippet trailing()}
      <button
        class="icon-btn tabbar-edge-btn"
        class:active={markdownTabActive && outlineVisible}
        title={t('menu.toggleOutline')}
        aria-label={t('menu.toggleOutline')}
        disabled={!markdownTabActive}
        onclick={toggleOutline}>≣</button>
    {/snippet}
  </TabBar>

  {#if drawer.isOpen}
    <Sidebar
      onnew={openNewDoc}
      ontrash={() => (showTrash = true)}
      onopenhit={(path, query, offset, matchText) =>
        void openSearchHit(path, query, offset, matchText)}
    />
  {:else}
    <div></div>
  {/if}

  <main class="main">
    <ConflictBar />
    <FindBar />
    <div class="editor-area">
      <div class="editor-main">
        <!--
          Every open tab keeps its own pane so switching only toggles visibility.
          Rebuilding Milkdown on each switch cost ~0.1 s per tab (more on large
          documents) and dropped undo history and the caret.
        -->
        {#each tabs.tabs as tab (tab.id)}
          {@const isActive = tab.id === tabs.activeId}
          <div class="editor-pane" class:pane-hidden={!isActive}>
            {#if tab.kind === 'text'}
              <TextPane {tab} active={isActive} />
            {:else}
              <EditorPane {tab} active={isActive} />
            {/if}
          </div>
        {/each}
        {#if !tabs.active}
          {#if !drawer.isOpen}
            <Welcome onopen={() => void openDrawer()} ondemo={() => void openDemo()} busy={drawer.loading} />
          {:else}
            <div class="welcome">
              <div class="welcome-card">
                <h1 style="font-size:22px">{t('app.startWriting')}</h1>
                <p>{t('app.startDesc')}</p>
                <div class="welcome-actions">
                  <button class="button primary" onclick={() => void openNewDoc()}>{t('app.newNote')}</button>
                  <button class="button" onclick={() => (showSettings = true)}>{t('app.openSettings')}</button>
                </div>
              </div>
            </div>
          {/if}
        {/if}
      </div>
      {#if outlineVisible && tabs.active?.kind === 'markdown'}
        <Outline markdown={tabs.active.content} />
      {/if}
    </div>
  </main>

  <StatusBar />
</div>

{#if tabs.active && tabs.active.kind === 'markdown'}
  <LazyExportDialog open={showExport} tab={tabs.active} onclose={() => (showExport = false)} />
{/if}
<!-- Printing supports plain-text tabs too (AUDIT A-80), so the dialog must stay
     outside the Markdown-only block above. Keeping it inside meant the component
     never mounted for a text tab, `showPrint` stayed pending, and the dialog
     popped only once a Markdown tab became active. -->
<LazyPrintDialog open={showPrint} tab={tabs.active} onclose={() => (showPrint = false)} />
<LazyNewDocDialog
  open={showNewDoc}
  folder={newDocFolder}
  root={newDocRoot}
  onclose={() => (showNewDoc = false)}
  oncreate={createNewDoc}
/>
<LazySettingsDialog open={showSettings} onclose={() => (showSettings = false)} />
<LazyShortcutsDialog open={showShortcuts} onclose={() => (showShortcuts = false)} />
<LazyTrashDialog open={showTrash} onclose={() => (showTrash = false)} />
<!-- One shared confirmation / text prompt for the whole shell. -->
<AskDialog />

{#if showAbout}
  <div
    class="modal-backdrop"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget) showAbout = false
    }}
  >
    <div
      class="modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('about.title')}
      tabindex="-1"
      use:modalFocus={{ onEscape: () => (showAbout = false) }}
    >
      <div class="modal-head">
        <h2>{t('about.title')}</h2>
      </div>
      <div class="modal-body">
        <img class="about-logo" src={logo} alt="" />
        <p><strong>{BRAND_NAME} {BRAND_NAME_ZH}</strong> {APP_VERSION}</p>
        <p class="hint about-slogan">{isEnglish() ? BRAND_SLOGAN_EN : BRAND_SLOGAN_ZH}</p>
        <p class="hint">{t('about.desc')}</p>
      </div>
      <div class="modal-foot">
        <span class="about-contact">{t('about.contact')}</span>
        <span class="spacer"></span>
        <button class="button primary" onclick={() => (showAbout = false)}>{t('common.close')}</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .about-logo {
    display: block;
    width: 56px;
    height: 56px;
    border-radius: 14px;
    margin-bottom: 12px;
  }

  .about-contact {
    font-size: 11px;
    color: var(--text-faint);
    letter-spacing: 0.02em;
    user-select: text;
  }

  .about-slogan {
    letter-spacing: 0.18em;
    color: var(--accent);
  }
</style>
