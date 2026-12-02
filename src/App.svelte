<script lang="ts">
  // MARK#EZVE.COM
  import { onMount } from 'svelte'
  import ConflictBar from './lib/components/ConflictBar.svelte'
  import EditorPane from './lib/components/EditorPane.svelte'
  import FindBar from './lib/components/FindBar.svelte'
  import LazyExportDialog from './lib/components/LazyExportDialog.svelte'
  import NewDocDialog from './lib/components/NewDocDialog.svelte'
  import Outline from './lib/components/Outline.svelte'
  import SettingsDialog from './lib/components/SettingsDialog.svelte'
  import ShortcutsDialog from './lib/components/ShortcutsDialog.svelte'
  import Sidebar from './lib/components/Sidebar.svelte'
  import StatusBar from './lib/components/StatusBar.svelte'
  import TabBar from './lib/components/TabBar.svelte'
  import TextPane from './lib/components/TextPane.svelte'
  import Welcome from './lib/components/Welcome.svelte'
  import { getCurrentWindow } from '@tauri-apps/api/window'
  import { listenOpenFile, listenDrawerChanges, listenFileChanges, takeLaunchFile } from './lib/api/tauri'
  import { watchFiles } from './lib/api/drawer'
  import { DEMO_ROOT } from './lib/api/mock'
  import { APP_VERSION, BRAND_NAME, BRAND_NAME_ZH, BRAND_SLOGAN_EN, BRAND_SLOGAN_ZH, WELCOME_DOC } from './lib/brand'
  import { runEditorAction, type EditorAction } from './lib/editor/actions'
import { convertLinksToUrls, convertUrlsToLinks } from './lib/editor/url-link'
import {
  collapseBlankLines,
  copyLine,
  deleteLine,
  deleteSelection,
  insertLineAbove,
  insertLineBelow,
  moveLineDown,
  moveLineUp,
  reverseLines,
  swapCase,
  toLowerCase,
  toTitleCase,
  toUpperCase,
  trimTrailingWhitespace
} from './lib/editor/text-ops'
  import { closeFind, findState, openFind } from './lib/editor/find.svelte'
  import { FRONTMATTER_EVENT } from './lib/editor/frontmatter-view'
  import { isEnglish, t } from './lib/i18n'
  import { basename, dirname, isTextFile } from './lib/paths'
  import { hasFrontmatter } from './lib/markdown/frontmatter'
  import { transformActiveBody, transformActiveText } from './lib/editor/text-ops-engine.svelte'
  import {
    comboMatches,
    displayCombo,
    resolveShortcuts,
    SHORTCUT_DEFS,
    type ShortcutId
  } from './lib/shortcuts'
  import { OUTLINE_STORAGE_KEY, settings } from './lib/stores/settings.svelte'
  import { tabs } from './lib/stores/tabs.svelte'
  import { themes } from './lib/stores/themes.svelte'
  import { drawer } from './lib/stores/drawer.svelte'
  import type { ViewMode } from './lib/types'

  let viewMode = $state<ViewMode>('wysiwyg')
  // Outline visibility is a UI preference, not a document setting; keep it in
  // localStorage so it survives restarts without touching the settings file.
  let outlineVisible = $state(
    typeof localStorage !== 'undefined' && localStorage.getItem(OUTLINE_STORAGE_KEY) === '1'
  )
  let showExport = $state(false)
  let showSettings = $state(false)
  // Keyboard bindings live in their own dialog; the settings page stays a
  // plain preferences list.
  let showShortcuts = $state(false)
  let showNewDoc = $state(false)
  let showAbout = $state(false)
  let newDocFolder = $state('')
  let openMenu = $state<string | null>(null)
  let focusBeforeMenu: HTMLElement | null = null
  let lastEditorFocus: HTMLElement | null = null

  const IS_TAURI = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  const appWindow = IS_TAURI ? getCurrentWindow() : null

  const textTabActive = $derived(tabs.active?.kind === 'text')
  const markdownTabActive = $derived(tabs.active?.kind === 'markdown')
  const canFormat = $derived(markdownTabActive && viewMode !== 'source')
  /** Effective bindings: user overrides layered over the defaults. */
  const shortcuts = $derived(resolveShortcuts(settings.value.shortcuts))

  interface MenuAction {
    label: string
    shortcut?: string
    disabled?: boolean
    checked?: boolean
    run: () => void
  }
  type MenuEntry = MenuAction | { separator: true }
  interface Menu {
    id: string
    label: string
    entries: MenuEntry[]
  }

  const menus = $derived<Menu[]>([
    {
      id: 'file',
      label: t('menu.file'),
      entries: [
        {
          label: t('menu.openDrawer'),
          shortcut: displayCombo(shortcuts.openDrawer),
          run: () => void openDrawer()
        },
        {
          label: t('menu.openContainingDrawer'),
          disabled: !tabs.active || drawer.root === tabs.active.root,
          run: () => void openContainingDrawer()
        },
        {
          label: t('menu.newNote'),
          shortcut: displayCombo(shortcuts.newNote),
          run: () => void openNewDoc()
        },
        {
          label: t('menu.searchDrawer'),
          shortcut: displayCombo(shortcuts.searchDrawer),
          disabled: !drawer.isOpen,
          run: focusDrawerSearch
        },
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
        { separator: true },
        {
          label: t('menu.closeTab'),
          shortcut: displayCombo(shortcuts.closeTab),
          disabled: !tabs.active,
          run: closeActiveTab
        }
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
          run: () => bodyFullOp(convertUrlsToLinks)
        },
        {
          label: t('menu.convertLinks'),
          disabled: !tabs.active,
          run: () => bodyFullOp(convertLinksToUrls)
        },
        {
          label: t('menu.insertYaml'),
          disabled: !tabs.active,
          run: insertYaml
        },
        {
          label: t('menu.insertDateTime'),
          disabled: !tabs.active,
          run: insertDateTime
        },
        { separator: true },
        {
          label: t('menu.deleteLine'),
          disabled: !tabs.active,
          run: () => lineOp((b, p) => deleteLine(b, p), activeSelection()?.from ?? 0)
        },
        {
          label: t('menu.moveLineUp'),
          disabled: !tabs.active,
          run: () => lineOp((b, p) => moveLineUp(b, p), activeSelection()?.from ?? 0)
        },
        {
          label: t('menu.moveLineDown'),
          disabled: !tabs.active,
          run: () => lineOp((b, p) => moveLineDown(b, p), activeSelection()?.from ?? 0)
        },
        {
          label: t('menu.copyLine'),
          disabled: !tabs.active,
          run: () => lineOp((b, p) => copyLine(b, p), activeSelection()?.from ?? 0)
        },
        {
          label: t('menu.insertLineAbove'),
          disabled: !tabs.active,
          run: () => lineOp((b, p) => insertLineAbove(b, p), activeSelection()?.from ?? 0)
        },
        {
          label: t('menu.insertLineBelow'),
          disabled: !tabs.active,
          run: () => lineOp((b, p) => insertLineBelow(b, p), activeSelection()?.from ?? 0)
        },
        { separator: true },
        {
          label: t('menu.uppercase'),
          disabled: !tabs.active,
          run: () => bodyFullOp((b) => toUpperCase(b, null))
        },
        {
          label: t('menu.lowercase'),
          disabled: !tabs.active,
          run: () => bodyFullOp((b) => toLowerCase(b, null))
        },
        {
          label: t('menu.titlecase'),
          disabled: !tabs.active,
          run: () => bodyFullOp((b) => toTitleCase(b, null))
        },
        {
          label: t('menu.swapcase'),
          disabled: !tabs.active,
          run: () => bodyFullOp((b) => swapCase(b, null))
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
          checked: viewMode === 'wysiwyg',
          disabled: textTabActive,
          run: () => (viewMode = 'wysiwyg')
        },
        {
          label: t('menu.source'),
          shortcut: displayCombo(shortcuts.toggleSource),
          checked: viewMode === 'source',
          disabled: textTabActive,
          run: () => (viewMode = 'source')
        },
        {
          label: t('menu.split'),
          shortcut: displayCombo(shortcuts.split),
          checked: viewMode === 'split',
          disabled: textTabActive,
          run: () => (viewMode = 'split')
        },
        { separator: true },
        {
          label: t('menu.toggleSidebar'),
          shortcut: displayCombo(shortcuts.toggleSidebar),
          checked: settings.value.sidebarVisible,
          run: toggleSidebar
        },
        {
          label: t('menu.outline'),
          shortcut: displayCombo(shortcuts.outline),
          checked: outlineVisible,
          disabled: !markdownTabActive,
          run: toggleOutline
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
    'save',
    'export',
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
      case 'find':
        if (!tabs.active) return false
        openFind(false)
        return true
      case 'replace':
        if (!tabs.active) return false
        openFind(true)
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
        viewMode = viewMode === 'wysiwyg' ? 'source' : 'wysiwyg'
        return true
      case 'split':
        if (!markdownTabActive) return false
        viewMode = 'split'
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

  // Export and Markdown preview modes do not apply to plain-text files.
  $effect(() => {
    if (textTabActive) showExport = false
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

  onMount(() => {
    let watcherTimer: ReturnType<typeof setTimeout> | undefined
    let unlisten: (() => void) | undefined
    let disposed = false

    // Themes are app-level (next to the executable), so load them before a
    // drawer is even opened.
    void themes.load()

    void listenDrawerChanges((events) => {
      const paths = events.map((event) => event.path)
      const themeChanged = paths.some((path) => /[\\/]themes[\\/]/i.test(path))
      clearTimeout(watcherTimer)
      watcherTimer = setTimeout(() => {
        void drawer.refresh().then(() => {
          if (themeChanged) void themes.load()
        })
        tabs.syncFromDisk(paths)
      }, 350)
    }).then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })

    // Single-file tabs get their own debounced stream, mirroring the drawer
    // watcher so a burst of external edits collapses into one reload pass.
    let fileTimer: ReturnType<typeof setTimeout> | undefined
    let unlistenFiles: (() => void) | undefined
    void listenFileChanges((events) => {
      const paths = events.map((event) => event.path)
      clearTimeout(fileTimer)
      fileTimer = setTimeout(() => tabs.syncFromDisk(paths), 350)
    })
      .then((fn) => {
        if (disposed) fn()
        else unlistenFiles = fn
      })
      .catch(() => {
        // Not running inside Tauri.
      })

    // Files opened from Explorer, "open with", or the command line. The first
    // launch path is queued in Rust until the webview is ready; later launches
    // arrive as `open-file` events via the single-instance plugin.
    let unlistenOpenFile: (() => void) | undefined
    void listenOpenFile((path) => void openExternalFile(path))
      .then(async (fn) => {
        if (disposed) {
          fn()
          return
        }
        unlistenOpenFile = fn
        const launchFile = await takeLaunchFile()
        if (launchFile && !disposed) void openExternalFile(launchFile)
      })
      .catch(() => {
        // Not running inside Tauri.
      })

    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && openMenu) {
        openMenu = null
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
      if (markdownTabActive) viewMode = 'source'
    }

    // Format-group shortcuts are matched in the *capture* phase, ahead of the
    // editor's own key handlers. ProseMirror and CodeMirror call preventDefault
    // on the keys they own, so a bubble-phase handler never sees Ctrl+Enter
    // (task-status) while the caret is in the editor. Claiming format combos in
    // capture lets them work regardless of which editor surface is focused.
    // App / view shortcuts stay on the bubble handler below, so text fields
    // and the find bar keep their own editing keys.
    const onKeydownCapture = (event: KeyboardEvent) => {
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
      unlistenFiles?.()
      unlistenOpenFile?.()
      window.removeEventListener('keydown', onKeydown)
      window.removeEventListener('keydown', onKeydownCapture, true)
      window.removeEventListener('focusin', onFocusIn)
      window.removeEventListener(FRONTMATTER_EVENT, onEditFrontmatter)
    }
  })

  async function openDrawer(): Promise<boolean> {
    // Save edits before the old drawer's tabs go away; a conflict or a failed
    // write cancels the switch instead of silently dropping text.
    if (tabs.dirtyCount > 0) {
      await tabs.saveAll()
      if (tabs.dirtyCount > 0) {
        window.alert(t('alerts.unsavedSwitch'))
        return false
      }
    }
    const previous = drawer.root
    const opened = await drawer.choose()
    if (opened) {
      // Single-file tabs live in their own folders and stay open.
      if (previous) tabs.closeRoot(previous)
      await themes.load()
    } else if (drawer.error) {
      window.alert(drawer.error)
    }
    return opened
  }

  async function openDemo(): Promise<void> {
    const previous = drawer.root
    await drawer.openDemo()
    if (previous) tabs.closeRoot(previous)
    await themes.load()
    await tabs.open(DEMO_ROOT, WELCOME_DOC)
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
   */
  async function openExternalFile(rawPath: string): Promise<void> {
    const target = plainPath(rawPath)
    if (!isTextFile(target)) {
      window.alert(t('drawer.unsupported'))
      return
    }
    try {
      await tabs.openAbsolute(target)
    } catch (cause) {
      window.alert(cause instanceof Error ? cause.message : String(cause))
    }
  }

  /** Explicit upgrade: turn the active single-file tab's folder into a drawer. */
  async function openContainingDrawer(): Promise<void> {
    const tab = tabs.active
    if (!tab || drawer.root === tab.root) return
    if (tabs.dirtyCount > 0) {
      await tabs.saveAll()
      if (tabs.dirtyCount > 0) {
        window.alert(t('alerts.unsavedSwitch'))
        return
      }
    }
    const previous = drawer.root
    const opened = await drawer.open(tab.root)
    if (!opened) {
      window.alert(drawer.error ?? t('alerts.openFailed', { folder: tab.root }))
      return
    }
    if (previous) tabs.closeRoot(previous)
    await themes.load()
  }

  async function openNewDoc(folder?: string): Promise<void> {
    // Clicking "new note" before choosing a folder used to do nothing at all.
    // Ask for the Drawer first, then continue with the new-note dialog. The
    // browser preview has no folder picker, so it falls back to the demo drawer.
    if (!drawer.isOpen) {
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
      (tabs.active && drawer.root && tabs.active.root === drawer.root
        ? dirname(tabs.active.path)
        : '')
    showNewDoc = true
  }

  async function createNewDoc(name: string, content: string): Promise<void> {
    await tabs.createAndOpen(newDocFolder, name, content)
  }

  async function saveActive(force = false): Promise<void> {
    const tab = tabs.active
    if (!tab) return
    const outcome = await tabs.save(tab.id, force)
    // Conflicts surface as a non-blocking banner above the editor.
    if (outcome === 'error' && tabs.saveError) {
      window.alert(tabs.saveError.replace(/^ENCODING:/, ''))
    }
  }

  function toggleSidebar(): void {
    settings.update({ sidebarVisible: !settings.value.sidebarVisible })
  }

  function toggleOutline(): void {
    outlineVisible = !outlineVisible
    try {
      localStorage.setItem(OUTLINE_STORAGE_KEY, outlineVisible ? '1' : '0')
    } catch {
      // Private/storage-disabled contexts: the panel still toggles for now.
    }
  }

  function toggleMenu(id: string): void {
    if (openMenu === id) {
      openMenu = null
      return
    }
    if (!openMenu) {
      focusBeforeMenu = document.activeElement as HTMLElement | null
    }
    openMenu = id
  }

  function hoverMenu(id: string): void {
    if (openMenu && openMenu !== id) openMenu = id
  }

  function chooseMenu(run: () => void): void {
    const previous = lastEditorFocus?.isConnected ? lastEditorFocus : focusBeforeMenu
    focusBeforeMenu = null
    openMenu = null
    if (previous?.isConnected) previous.focus()
    run()
  }

  function closeMenuOnOutsideClick(event: MouseEvent): void {
    if (!openMenu) return
    const target = event.target as Element | null
    if (!target?.closest?.('.menubar')) openMenu = null
  }

  function format(action: EditorAction): void {
    runEditorAction(action)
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
    const hasYaml = !!document.querySelector('.mk-frontmatter')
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
   * Runs a line op on the editor body (pos = line offset within the body),
   * leaving the YAML front matter untouched.
   */
  function lineOp(fn: (body: string, pos: number) => string, pos: number): void {
    transformActiveBody((body, yaml) => ({ yaml, body: fn(body, pos) }))
  }

  /** Whole-body op (case / whitespace / URL convert) that preserves the YAML card. */
  function bodyFullOp(fn: (body: string) => string): void {
    transformActiveBody((body, yaml) => ({ yaml, body: fn(body) }))
  }

  /** Inserts the current local date/time (YYYY-MM-DD HH:mm:ss) at the caret. */
  function insertDateTime(): void {
    const now = new Date()
    const p2 = (n: number) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())}:${p2(now.getSeconds())}`
    const offset = activeEditOffset()
    transformActiveText((text) => {
      if (offset < 0) return text + (text.endsWith('\n') || text === '' ? '' : '\n') + stamp + '\n'
      return text.slice(0, offset) + stamp + text.slice(offset)
    })
  }

  /** Inserts an empty YAML front matter block at the top when the tab has none. */
  function insertYaml(): void {
    if (tabs.active?.kind !== 'markdown') return
    transformActiveBody((body, yaml) => {
      if (hasFrontmatter(yaml)) return { yaml, body }
      return { yaml: '---\ntitle:\ndate:\ntags:\n---\n\n', body }
    })
  }
  function closeActiveTab(): void {
    const tab = tabs.active
    if (tab) tabs.close(tab.id)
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

  async function closeWindow(): Promise<void> {
    try {
      await appWindow?.close()
    } catch {
      // Not running inside Tauri.
    }
  }
</script>

<svelte:window onclick={closeMenuOnOutsideClick} />

<div class="app" class:sidebar-hidden={!drawer.isOpen || !settings.value.sidebarVisible}>
  <header class="menubar" data-tauri-drag-region>
    <div class="app-mark" data-tauri-drag-region aria-hidden="true">文</div>

    <div class="menus" role="menubar" aria-label={t('app.menuAria')}>
      {#each menus as menu (menu.id)}
        <div class="menu-root" role="none" onmouseenter={() => hoverMenu(menu.id)}>
          <button
            class="menu-trigger"
            class:open={openMenu === menu.id}
            aria-haspopup="menu"
            aria-expanded={openMenu === menu.id}
            onclick={() => toggleMenu(menu.id)}>
            {menu.label}
          </button>
          {#if openMenu === menu.id}
            <div class="menu-pop" role="menu" aria-label={menu.label}>
              {#each menu.entries as item}
                {#if 'separator' in item}
                  <div class="menu-sep" role="separator"></div>
                {:else}
                  <button
                    class="menu-item"
                    role="menuitem"
                    disabled={item.disabled}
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
          onclick={() => void closeWindow()}>×</button>
      </div>
    {/if}
  </header>

  <TabBar onnew={() => void openNewDoc()}>
    {#snippet leading()}
      <button
        class="icon-btn tabbar-edge-btn"
        class:active={settings.value.sidebarVisible}
        title={t('app.sidebarToggle')}
        aria-label={t('app.sidebarToggle')}
        onclick={toggleSidebar}>☰</button>
    {/snippet}
    {#snippet trailing()}
      <button
        class="icon-btn tabbar-edge-btn"
        class:active={outlineVisible}
        title={t('menu.toggleOutline')}
        aria-label={t('menu.toggleOutline')}
        disabled={!markdownTabActive}
        onclick={toggleOutline}>≣</button>
    {/snippet}
  </TabBar>

  {#if drawer.isOpen}
    <Sidebar onnew={openNewDoc} />
  {:else}
    <div></div>
  {/if}

  <main class="main">
    <ConflictBar />
    <FindBar />
    <div class="editor-area">
      <div class="editor-main">
        {#if tabs.active}
          {#if tabs.active.kind === 'text'}
            <TextPane tab={tabs.active} />
          {:else}
            <EditorPane tab={tabs.active} mode={viewMode} />
          {/if}
        {:else if !drawer.isOpen}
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
      </div>
      {#if outlineVisible && tabs.active?.kind === 'markdown'}
        <Outline markdown={tabs.active.content} onclose={toggleOutline} />
      {/if}
    </div>
  </main>

  <StatusBar />
</div>

{#if tabs.active && tabs.active.kind === 'markdown'}
  <LazyExportDialog open={showExport} tab={tabs.active} onclose={() => (showExport = false)} />
{/if}
<NewDocDialog
  open={showNewDoc}
  folder={newDocFolder}
  onclose={() => (showNewDoc = false)}
  oncreate={createNewDoc}
/>
<SettingsDialog open={showSettings} onclose={() => (showSettings = false)} />
<ShortcutsDialog open={showShortcuts} onclose={() => (showShortcuts = false)} />

{#if showAbout}
  <div
    class="modal-backdrop"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget) showAbout = false
    }}
  >
    <div class="modal" role="dialog" aria-modal="true" aria-label={t('about.title')} tabindex="-1">
      <div class="modal-head">
        <h2>{t('about.title')}</h2>
      </div>
      <div class="modal-body">
        <p><strong>{BRAND_NAME} {BRAND_NAME_ZH}</strong> {APP_VERSION}</p>
        <p class="hint about-slogan">{isEnglish() ? BRAND_SLOGAN_EN : BRAND_SLOGAN_ZH}</p>
        <p class="hint">{t('about.desc')}</p>
        <p class="hint">Tauri 2 · Svelte 5 · Milkdown / ProseMirror · CodeMirror 6</p>
      </div>
      <div class="modal-foot">
        <span class="spacer"></span>
        <button class="button primary" onclick={() => (showAbout = false)}>{t('common.close')}</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .about-slogan {
    letter-spacing: 0.18em;
    color: var(--accent);
  }
</style>
