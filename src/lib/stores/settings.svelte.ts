// MARK#EZVE.COM
import type { HtmlExportMode } from '../types'
import { pathKey } from '../paths'
import {
  BAND_LIBRARY_LIMIT,
  BAND_PRESET_NAME_MAX,
  DEFAULT_PAPER,
  MARGIN_DEFAULT_MM,
  clampMarginMm,
  defaultBands,
  isPrintFontSize,
  isPaperId,
  normalizeBandPresets,
  normalizeBands,
  type PaperId,
  type PrintBandPreset,
  type PrintBands
} from '../print/paper'
import { loadSettingsFile, quarantineSettingsFile, saveSettingsFile } from '../api/settings-file'
import {
  addFindTerm as addFindTermToList,
  clearFindHistory as clearFindList,
  emptyFindHistory,
  normalizeFindHistory,
  rememberFindTerm as rememberFindInList,
  removeFindTerm as removeFindFromList,
  toggleFindPin as toggleFindPinInList,
  type FindHistory,
  type FindHistoryField
} from '../find-history'

const STORAGE_KEY = 'markdrawer.settings.v1'
/** Previous product name; read once so existing installs keep their settings. */
const LEGACY_KEY = 'markup.settings.v1'
/** Legacy outline flag, folded into `outlineVisible` on first data-file load. */
export const OUTLINE_STORAGE_KEY = 'markdrawer.outline'

const IS_TAURI = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export type AppTheme = 'light' | 'dark' | 'system'
/** Stored preference; `system` follows the operating system's UI language. */
export type Language = 'system' | 'zh' | 'en'
/** Concrete interface language, i.e. `Language` with `system` resolved. */
export type ResolvedLanguage = 'zh' | 'en'

/** Palette half used for printing; `auto` follows the running appearance. */
export type PrintTheme = 'auto' | 'light' | 'dark'
export type PrintDuplex = 'default' | 'none' | 'long' | 'short'
export type PrintColor = 'default' | 'color' | 'grayscale'
export type PrintMarginMode = 'theme' | 'custom'
/** `'theme'` keeps the palette's size; a number is points. */
export type PrintFontSize = 'theme' | number

/**
 * Last-used print dialog choices. They are remembered because a user who
 * prints a note usually prints the next one the same way.
 */
export interface PrintPreferences {
  /** Printer name; empty means "whatever Windows has as default". */
  printer: string
  paper: PaperId
  landscape: boolean
  marginMode: PrintMarginMode
  /**
   * 上下 / 左右 margins in millimetres, used when `marginMode` is `custom`.
   *
   * Replaces the old single `marginMm` (0.16.0): one number could not express the
   * common request of a short head margin with a wider side binding margin.
   */
  marginVerticalMm: number
  marginHorizontalMm: number
  copies: number
  duplex: PrintDuplex
  color: PrintColor
  /** Print the page background (needed for a dark print theme). */
  background: boolean
  /**
   * Body size in points, or `'theme'` to keep the palette's `--mk-print-font-size`.
   * This is a print preference (unlike the editor font size, which only changes the
   * screen) and it feeds the paginator, so the page count shown is the count that
   * prints (ADR-058).
   */
  fontSize: PrintFontSize
  theme: PrintTheme
  /**
   * Header and footer text, drawn inside the page margins so enabling one never
   * changes the page count (ADR-060). A fresh install prints what 0.16.0 printed:
   * nothing above the text and the sheet number centred below it.
   */
  bands: PrintBands
  /**
   * Named band sets saved for reuse. The dialog writes this library directly and
   * `remember()` deliberately leaves it alone, so saving the current print job
   * can never overwrite a template.
   */
  bandPresets: PrintBandPreset[]
}

export const DEFAULT_PRINT: PrintPreferences = {
  printer: '',
  paper: DEFAULT_PAPER,
  landscape: false,
  marginMode: 'custom',
  marginVerticalMm: MARGIN_DEFAULT_MM,
  marginHorizontalMm: MARGIN_DEFAULT_MM,
  copies: 1,
  duplex: 'default',
  color: 'default',
  background: false,
  // Light paper by default: it is what the previous PDF path produced, and a
  // dark page silently consumes a lot of toner (ADR-055).
  theme: 'light',
  // The palette decides the body size unless the user overrides it per print job.
  fontSize: 'theme',
  // Nothing above the text, the sheet number below it: the 0.16.0 output.
  bands: defaultBands(),
  bandPresets: []
}

/**
 * Picks a language from the browser/WebView preference list. Chinese variants
 * (`zh-CN`, `zh-TW`, `zh-Hans`, …) map to `zh`; everything else falls back to
 * English, which is the safer default for an unknown locale.
 */
export function detectSystemLanguage(): ResolvedLanguage {
  if (typeof navigator === 'undefined') return 'zh'
  const tags = navigator.languages?.length ? navigator.languages : [navigator.language]
  const tag = (tags[0] ?? '').toLowerCase()
  if (!tag) return 'zh'
  return tag.startsWith('zh') ? 'zh' : 'en'
}

export interface SettingsState {
  /** Interface language; follows the system on a fresh install. */
  language: Language
  /**
   * Appearance: `system` (the default since 0.14.1), `light` or `dark`.
   * `system` is resolved at runtime through `resolvedTheme`.
   */
  theme: AppTheme
  /**
   * 0.14.1 migration marker: the appearance default used to be `light` and is
   * now `system`. Like `htmlModeMigrated`, old installs are flipped once and
   * the marker then keeps whatever the user picks afterwards.
   */
  themeSystemMigrated: boolean
  /**
   * Palette id: `one` (built-in) or `theme:<app-relative-path>`.
   *
   * A palette supplies both the light and the dark half of the colour set; the
   * appearance setting above decides which half is used. Legacy values
   * `light`/`dark` are migrated to `one` by `normalize` — they never selected a
   * palette, they only switched the appearance.
   */
  documentTheme: string
  editorFontSize: number
  /**
   * F2.8 timer autosave (independent switch).
   *
   * Off by default: nothing is written behind the user's back until they ask
   * for it in 设置 ▸ 自动保存. The blur switch below is off as well.
   */
  autosaveTimer: boolean
  autosaveInterval: number
  /** F2.8 blur autosave (independent switch) */
  autosaveBlur: boolean
  spellcheck: boolean
  /** Render Mermaid diagrams in export preview / exported HTML */
  renderMermaid: boolean
  /** Skip rendering off-screen blocks in long documents (F2.7 stage 1) */
  chunkedRendering: boolean
  /**
   * Show Crepe's floating formatting bar when text is selected. Off by default
   * because it covers the selection and causes accidental taps; shortcuts and
   * the Format menu keep working either way.
   */
  selectionToolbar: boolean
  /** F7.4 export defaults */
  defaultHtmlMode: HtmlExportMode
  /**
   * 0.14.0 migration marker: the HTML default used to be a folder export and
   * became a single file. Old installs are flipped once, then the marker keeps
   * the user's own later choice.
   */
  htmlModeMigrated: boolean
  /**
   * 0.20.2 migration marker: autosave used to start on (every 30 s). Old
   * installs are switched off once, because the stored `true` was the old
   * default rather than a deliberate choice; afterwards the marker keeps
   * whatever the user picks.
   */
  autosaveDefaultMigrated: boolean
  /** Remembered print dialog choices. */
  print: PrintPreferences
  sidebarVisible: boolean
  /** Whether the right-hand outline panel is shown (was its own localStorage key). */
  outlineVisible: boolean
  /**
   * Close button behavior. Off (default) quits the app; on hides the window to
   * the system tray. The tray icon is only visible while this is on.
   */
  closeToTray: boolean
  /**
   * Reopen the tabs that were open at the last quit. The record lives in
   * `data/session.json`; while this is off the app neither reads nor writes it,
   * so the previous record survives and is restored after turning it back on.
   */
  restoreTabs: boolean
  /**
   * Layout-generation marker. Bumped when the shipped panel defaults change so
   * existing installs pick up the new layout once; see `LAYOUT_REVISION`.
   */
  layoutRevision: number
  /** Shortcut id → combo. Only actions the user rebound appear here. */
  shortcuts: Record<string, string>
  /** Most recently opened drawers, newest first (bounded to 10). */
  recentDrawers: string[]
  /** Record recently used files into `recentFiles`. Off keeps the old list. */
  recentFilesEnabled: boolean
  /** Maximum number of `recentFiles` entries (1–50). */
  recentFilesLimit: number
  /** Most recently used file paths, newest first. */
  recentFiles: string[]
  /**
   * Recently used find / replace terms. Recorded when a search or replacement
   * runs, not per keystroke; pinned entries survive 「清空」 (ADR-066). Lives in
   * settings because a term is worth keeping across launches.
   */
  findHistory: FindHistory
}

/**
 * Current layout generation. 2 = both side panels default to closed (they used
 * to default to open), so a saved `sidebarVisible: true` under generation 1 is
 * the old default rather than a deliberate choice.
 *
 * The migration only re-forces the **sidebar**. `outlineVisible` is deliberately
 * left alone: since 0.8.1 it is folded in from the legacy `markdrawer.outline`
 * key on a fresh install, and resetting it here would throw that fold away
 * (`init()` passes it into `normalize()` on purpose).
 */
const LAYOUT_REVISION = 2

const defaults: SettingsState = {
  language: 'system',
  // Follow the OS out of the box; the menu and the Settings select list it first.
  theme: 'system',
  // Fresh installs need no migration; an old saved state has no marker and is
  // rewritten by `normalize`.
  themeSystemMigrated: true,
  documentTheme: 'one',
  editorFontSize: 16,
  autosaveTimer: false,
  autosaveInterval: 30,
  autosaveBlur: false,
  spellcheck: false,
  renderMermaid: true,
  chunkedRendering: true,
  selectionToolbar: false,
  defaultHtmlMode: 'single',
  // Fresh installs need no migration; an old saved state has no marker and is
  // rewritten by `normalize`.
  htmlModeMigrated: true,
  // Same marker pattern: an old saved state has no key, so `normalize` switches
  // autosave off once; a fresh install already starts with it off.
  autosaveDefaultMigrated: true,
  print: { ...DEFAULT_PRINT },
  sidebarVisible: false,
  outlineVisible: false,
  closeToTray: false,
  restoreTabs: false,
  // 0 = "not migrated yet"; fresh installs are stamped in `freshState`. Keeping
  // the marker out of `defaults` is what lets an old saved state be recognised.
  layoutRevision: 0,
  shortcuts: {},
  recentDrawers: [],
  recentFilesEnabled: true,
  recentFilesLimit: 10,
  recentFiles: [],
  findHistory: emptyFindHistory()
}

/** Fresh install: nothing to migrate, just record the generation. */
function freshState(): SettingsState {
  return { ...defaults, layoutRevision: LAYOUT_REVISION }
}

/** Validates an untrusted saved object and applies layout migrations in memory. */
function normalizePrint(raw: unknown): PrintPreferences {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<PrintPreferences> & {
    /** 0.16.0 replaced this single value with a vertical/horizontal pair. */
    marginMm?: number
  }
  const copies = Number(source.copies)
  // An old file carries one margin: it becomes both values, so a 0.15.x install
  // that chose 25 mm keeps printing 25 mm on every side instead of resetting.
  const legacy = Number(source.marginMm)
  const legacyMm = Number.isFinite(legacy) ? clampMarginMm(legacy) : MARGIN_DEFAULT_MM
  const vertical = Number(source.marginVerticalMm)
  const horizontal = Number(source.marginHorizontalMm)
  return {
    printer: typeof source.printer === 'string' ? source.printer : DEFAULT_PRINT.printer,
    paper: isPaperId(source.paper) ? source.paper : DEFAULT_PRINT.paper,
    landscape: source.landscape === true,
    // `theme` is only kept when it was explicitly stored: the default is now a
    // tight custom margin, and an unset value must not resurrect the old default.
    marginMode: source.marginMode === 'theme' ? 'theme' : 'custom',
    // The floor is a printing fact, not a preference: below ~3 mm nothing lands on
    // paper, and below ~5 mm the page number is at risk (ADR-058, ADR-059).
    marginVerticalMm: Number.isFinite(vertical) ? clampMarginMm(vertical) : legacyMm,
    marginHorizontalMm: Number.isFinite(horizontal) ? clampMarginMm(horizontal) : legacyMm,
    copies: Number.isFinite(copies) ? Math.min(99, Math.max(1, Math.round(copies))) : 1,
    duplex: source.duplex === 'none' || source.duplex === 'long' || source.duplex === 'short'
      ? source.duplex
      : 'default',
    color: source.color === 'color' || source.color === 'grayscale' ? source.color : 'default',
    background: source.background === true,
    theme: source.theme === 'auto' || source.theme === 'dark' ? source.theme : 'light',
    fontSize:
      source.fontSize === 'theme' || isPrintFontSize(source.fontSize)
        ? source.fontSize
        : DEFAULT_PRINT.fontSize,
    // Absent in every file written before 0.17.0, so this is where the default
    // page-number footer comes from for an upgrading install.
    bands: normalizeBands(source.bands),
    bandPresets: normalizeBandPresets(source.bandPresets)
  }
}

/** Validates an untrusted saved object and applies layout migrations in memory. */
function normalize(parsed: Partial<SettingsState>): SettingsState {
  if (parsed.language !== 'zh' && parsed.language !== 'en' && parsed.language !== 'system') {
    parsed.language = 'system'
  }
  if (typeof parsed.shortcuts !== 'object' || parsed.shortcuts === null) parsed.shortcuts = {}
  if (!Array.isArray(parsed.recentDrawers)) parsed.recentDrawers = []
  else {
    parsed.recentDrawers = Array.from(
      new Set(parsed.recentDrawers.filter((item): item is string => typeof item === 'string'))
    ).slice(0, 10)
  }
  if (typeof parsed.recentFilesEnabled !== 'boolean') parsed.recentFilesEnabled = true
  const storedLimit = Number(parsed.recentFilesLimit)
  parsed.recentFilesLimit = Number.isFinite(storedLimit)
    ? Math.min(50, Math.max(1, Math.round(storedLimit)))
    : defaults.recentFilesLimit
  if (!Array.isArray(parsed.recentFiles)) parsed.recentFiles = []
  else {
    const seen = new Set<string>()
    parsed.recentFiles = parsed.recentFiles
      .filter((item): item is string => typeof item === 'string' && item.length > 0)
      .filter((item) => {
        const key = pathKey(item)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, parsed.recentFilesLimit)
  }
  const merged = { ...defaults, ...parsed }
  merged.print = normalizePrint(parsed.print)
  merged.findHistory = normalizeFindHistory(parsed.findHistory)
  // 0.14.0: HTML export defaults to one self-contained file. Installs saved
  // before that have no marker, so their stored `folder` was the old default
  // rather than a choice; the marker is written once and later choices survive.
  if (parsed.htmlModeMigrated !== true) merged.defaultHtmlMode = 'single'
  merged.htmlModeMigrated = true
  // 0.20.2: autosave used to be on out of the box (every 30 s). A stored `true`
  // from before this marker is that old default, not a decision — switch it off
  // once, then keep whatever the user chooses from here on.
  if (parsed.autosaveDefaultMigrated !== true) merged.autosaveTimer = false
  merged.autosaveDefaultMigrated = true
  if (merged.defaultHtmlMode !== 'single' && merged.defaultHtmlMode !== 'folder') {
    merged.defaultHtmlMode = 'single'
  }
  // 0.14.1: the appearance default used to be `light` and is now `system`.
  // Installs saved before that have no marker, so their stored value is the old
  // default; flip it once, then keep whatever the user picks afterwards.
  if (parsed.themeSystemMigrated !== true) merged.theme = 'system'
  merged.themeSystemMigrated = true
  if (merged.theme !== 'light' && merged.theme !== 'dark' && merged.theme !== 'system') {
    merged.theme = 'system'
  }
  // 0.12.1: the palette selector used to contain the built-in Light/Dark
  // entries, so `documentTheme` doubled as an appearance switch. Those two
  // values never injected any palette; the appearance setting already records
  // the mode, so collapsing them to `one` keeps the current look.
  if (merged.documentTheme === 'light' || merged.documentTheme === 'dark') {
    merged.documentTheme = 'one'
  }
  if (typeof merged.documentTheme !== 'string' || !merged.documentTheme) {
    merged.documentTheme = 'one'
  }
  // 0.10.8 removed `openExternalInSource`: Explorer now has its own
  // 「以源码模式打开」 verb, and a plain double-click is preview again. Drop the
  // stale key so it is not written back into the settings file forever.
  delete (merged as SettingsState & { openExternalInSource?: boolean }).openExternalInSource
  // 0.14.0 moved the print range into the print dialog, where it always starts
  // at "all"; the old key would otherwise survive every rewrite of the file.
  delete (merged as SettingsState & { defaultPageRange?: string }).defaultPageRange
  // 0.15.0 (ADR-058): the first page number is per document now, so a value left
  // behind by an older settings file must not keep coming back on every write.
  delete (merged as { defaultPageStart?: number }).defaultPageStart
  // 0.20.2 removed the 「网址自动转 Markdown 链接」 switch: bare URLs are always
  // plain text now. Drop the stale key so it is not written back forever.
  delete (merged as { autolinkUrls?: boolean }).autolinkUrls
  // One-time layout migration: the sidebar used to start open, so whatever the
  // stored value, apply the current default instead of restoring an old
  // generation's choice. `outlineVisible` is not re-forced — see LAYOUT_REVISION.
  if (parsed.layoutRevision !== LAYOUT_REVISION) {
    merged.sidebarVisible = defaults.sidebarVisible
    merged.layoutRevision = LAYOUT_REVISION
  }
  return merged
}

/**
 * True only for a JSON object, the only top-level shape `settings.json` can have.
 *
 * `JSON.parse('42')` and `JSON.parse('null')` succeed, and `normalize()` then
 * throws on a primitive (it assigns fields in strict-mode module code) — the same
 * damage as truncated text, so `init()` treats both as a broken file (TASKS E43).
 */
function isSettingsObject(value: unknown): value is Partial<SettingsState> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Browser seed. On desktop `init()` replaces this with the data-file state. */
function load(): SettingsState {
  if (typeof localStorage === 'undefined') return freshState()
  try {
    const raw = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(LEGACY_KEY)
    if (!raw) return freshState()
    const parsed = JSON.parse(raw) as Partial<SettingsState>
    const merged = normalize(parsed)
    if (
      parsed.layoutRevision !== LAYOUT_REVISION ||
      parsed.htmlModeMigrated !== true ||
      parsed.themeSystemMigrated !== true ||
      parsed.autosaveDefaultMigrated !== true
    ) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(merged))
    }
    return merged
  } catch {
    return freshState()
  }
}

/** Removes the old browser-only sources once the data file owns the settings. */
function clearBrowserSettings(): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem(LEGACY_KEY)
    localStorage.removeItem(OUTLINE_STORAGE_KEY)
  } catch {
    // Storage disabled: nothing left to clean up.
  }
}

class SettingsStore {
  value = $state<SettingsState>(load())
  /** Detected OS language; refreshed when the system preference changes. */
  systemLanguage = $state<ResolvedLanguage>(detectSystemLanguage())
  /** Concrete interface language, used by i18n and `<html lang>`. */
  resolvedLanguage = $derived<ResolvedLanguage>(
    this.value.language === 'system' ? this.systemLanguage : this.value.language
  )
  /** Serializes file writes so a burst of updates cannot reorder them. */
  private writeQueue: Promise<void> = Promise.resolve()
  /**
   * True when the last write to `data/settings.json` failed. The Settings
   * dialog shows it, so a read-only install location is not mistaken for a
   * working one while every change silently disappears on restart.
   */
  saveFailed = $state(false)
  /**
   * Set when `data/settings.json` existed but could not be parsed (TASKS E43).
   *
   * `preserved` is the archive the original was renamed to; `null` means even
   * that failed, in which case nothing is written this session — the defaults
   * would otherwise replace a file that may be one comma away from valid, and
   * the user would have no copy left.
   */
  fileInvalid = $state<{ preserved: string | null } | null>(null)
  /**
   * Set when the settings file existed but could not be **read** (locked by
   * another process, permissions). Distinct from `fileInvalid`: nothing is known
   * about its contents, so it is not renamed and never replaced this session.
   */
  readFailed = $state(false)
  /** Set when a corrupt/unreadable file must not be replaced, so saving is off. */
  private writeBlocked = false
  /** Media query kept alive so `theme: 'system'` follows live OS changes. */
  private systemThemeQuery: MediaQueryList | null = null
  /**
   * OS preference, kept in reactive state so `resolvedTheme` re-evaluates when
   * the user flips Windows/macOS to dark while the app is running. Reading
   * `matchMedia()` inside the getter would return a fresh value but would not
   * notify any `$derived` that depends on it.
   */
  systemDark = $state(
    typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
  )

  /**
   * The light/dark half of the palette that is actually in use.
   *
   * Export and the Settings copy read this instead of `value.theme`: with
   * `'system'` the stored value says nothing about the current mode.
   */
  get resolvedTheme(): 'light' | 'dark' {
    if (this.value.theme !== 'system') return this.value.theme
    return this.systemDark ? 'dark' : 'light'
  }

  /**
   * Makes `theme: 'system'` live.
   *
   * `applyTheme()` used to resolve the OS preference once at startup, so
   * switching Windows/macOS to dark while MarkDrawer was running kept the old
   * colours until the next launch.
   */
  watchSystemTheme(): void {
    if (typeof window === 'undefined' || this.systemThemeQuery) return
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    this.systemThemeQuery = query
    this.systemDark = query.matches
    // `applyTheme()` runs inside an `$effect` that reads `systemDark`, so the
    // effect re-applies the root attributes; no direct call is needed here.
    query.addEventListener('change', (event) => {
      this.systemDark = event.matches
    })
  }

  refreshSystemLanguage(): void {
    this.systemLanguage = detectSystemLanguage()
  }

  /**
   * Loads the data-file settings (or migrates the browser state into it).
   * Called once from App.svelte after the UI has mounted; the browser demo is a
   * no-op and keeps using localStorage.
   */
  async init(): Promise<void> {
    if (!IS_TAURI) return
    let raw: string | null
    try {
      raw = await loadSettingsFile()
    } catch {
      // Unreadable file (locked, permissions): keep the in-memory state and stop
      // writing for this session. Treating an IO error as "fresh install" would
      // write the defaults over a file that may still hold every setting
      // (TASKS E43); `readFailed` explains the silent-looking behaviour.
      this.readFailed = true
      this.writeBlocked = true
      return
    }
    if (raw === null) {
      // Fresh desktop install: fold the legacy outline key in, persist once,
      // then drop the browser keys so the file becomes the single source.
      let legacyOutline = false
      if (typeof localStorage !== 'undefined') {
        try {
          legacyOutline = localStorage.getItem(OUTLINE_STORAGE_KEY) === '1'
        } catch {
          // Storage disabled: keep the default.
        }
      }
      this.value = normalize({ ...this.value, outlineVisible: legacyOutline })
      clearBrowserSettings()
      this.persist()
      return
    }
    let parsed: Partial<SettingsState>
    try {
      const value: unknown = JSON.parse(raw)
      if (!isSettingsObject(value)) {
        // Valid JSON of the wrong shape (`null`, `42`, `"x"`) is as broken as a
        // truncated file: `normalize()` cannot read it.
        await this.quarantineInvalidFile()
        return
      }
      parsed = value
    } catch {
      await this.quarantineInvalidFile()
      return
    }
    this.value = normalize(parsed)
    clearBrowserSettings()
    // A one-shot migration must be written back, or the next launch would redo it
    // and the marker would never stick. `layoutRevision` belongs here too: without
    // it the panel layout is re-forced on every launch until the user happens to
    // change some other setting.
    if (
      parsed.htmlModeMigrated !== true ||
      parsed.themeSystemMigrated !== true ||
      parsed.autosaveDefaultMigrated !== true ||
      parsed.layoutRevision !== LAYOUT_REVISION
    ) {
      this.persist()
    }
  }

  /**
   * Keeps a settings file `JSON.parse` rejected instead of letting the next save
   * overwrite it (TASKS E43).
   *
   * The defaults stay in memory and the Settings dialog says where the original
   * went. When the archive itself cannot be created nothing is written for the
   * rest of the session: overwriting is the one outcome that loses data, and
   * there is no second copy of the text by then.
   */
  private async quarantineInvalidFile(): Promise<void> {
    let preserved: string | null = null
    try {
      preserved = await quarantineSettingsFile()
    } catch {
      // Locked by another process, or the folder went read-only mid-startup.
      preserved = null
    }
    this.fileInvalid = { preserved }
    this.writeBlocked = preserved === null
  }

  update(patch: Partial<SettingsState>): void {
    this.value = { ...this.value, ...patch }
    this.persist()
  }

  /**
   * Records a file as recently used. `recentFilesLimit` caps the list, and the
   * comparison goes through `pathKey` so Windows case variants do not appear
   * twice. Turning the feature off stops recording but keeps the old list, just
   * like 「启动时恢复标签」 keeps its last session record.
   */
  rememberRecentFile(path: string): void {
    if (!this.value.recentFilesEnabled || !path) return
    const key = pathKey(path)
    // Already the newest entry: skip the write so clicking around the tab bar
    // does not rewrite settings.json every time.
    if (this.value.recentFiles[0] && pathKey(this.value.recentFiles[0]) === key) return
    const rest = this.value.recentFiles.filter((item) => pathKey(item) !== key)
    this.update({
      recentFiles: [path, ...rest].slice(0, this.value.recentFilesLimit)
    })
  }

  forgetRecentFile(path: string): void {
    const key = pathKey(path)
    this.update({ recentFiles: this.value.recentFiles.filter((item) => pathKey(item) !== key) })
  }

  clearRecentFiles(): void {
    this.update({ recentFiles: [] })
  }

  /** Changes the cap and trims the list immediately, keeping newest first. */
  setRecentFilesLimit(limit: number): void {
    const next = Number.isFinite(limit) ? Math.min(50, Math.max(1, Math.round(limit))) : 10
    this.update({
      recentFilesLimit: next,
      recentFiles: this.value.recentFiles.slice(0, next)
    })
  }

  /**
   * Records one find / replace term after a search or replacement actually ran.
   * Only the touched field is rewritten, so the two lists never overwrite each
   * other's recency.
   */
  rememberFindTerm(field: FindHistoryField, text: string): void {
    const next = rememberFindInList(this.value.findHistory[field], text)
    if (next === this.value.findHistory[field]) return
    this.update({ findHistory: { ...this.value.findHistory, [field]: next } })
  }

  /** Manual 「新增」 in the history popover; same list, same cap. */
  addFindTerm(field: FindHistoryField, text: string): void {
    const next = addFindTermToList(this.value.findHistory[field], text)
    if (next === this.value.findHistory[field]) return
    this.update({ findHistory: { ...this.value.findHistory, [field]: next } })
  }

  toggleFindPin(field: FindHistoryField, text: string): void {
    this.update({
      findHistory: {
        ...this.value.findHistory,
        [field]: toggleFindPinInList(this.value.findHistory[field], text)
      }
    })
  }

  forgetFindTerm(field: FindHistoryField, text: string): void {
    this.update({
      findHistory: {
        ...this.value.findHistory,
        [field]: removeFindFromList(this.value.findHistory[field], text)
      }
    })
  }

  /** 「清空」 keeps pinned rows: the pin is exactly "do not clear this one". */
  clearFindHistory(field: FindHistoryField): void {
    this.update({
      findHistory: {
        ...this.value.findHistory,
        [field]: clearFindList(this.value.findHistory[field])
      }
    })
  }

  /** Remembers one print dialog choice without clobbering the others. */
  setPrint(patch: Partial<PrintPreferences>): void {
    this.update({ print: { ...this.value.print, ...patch } })
  }

  forgetRecentDrawer(root: string): void {
    this.update({ recentDrawers: this.value.recentDrawers.filter((item) => item !== root) })
  }

  clearRecentDrawers(): void {
    this.update({ recentDrawers: [] })
  }

  setTheme(theme: AppTheme): void {
    this.update({ theme })
    this.applyTheme()
  }

  /** Binds `id` to `combo`; an empty combo removes the override (back to default). */
  setShortcut(id: string, combo: string): void {
    const next = { ...this.value.shortcuts }
    if (combo) next[id] = combo
    else delete next[id]
    this.update({ shortcuts: next })
  }

  resetShortcut(id: string): void {
    this.setShortcut(id, '')
  }

  resetAllShortcuts(): void {
    this.update({ shortcuts: {} })
  }

  /** Applies theme + typography to the document root. */
  applyTheme(): void {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    root.dataset.theme = this.resolvedTheme
    root.lang = this.resolvedLanguage === 'en' ? 'en' : 'zh-CN'
    root.style.setProperty('--editor-font-size', `${this.value.editorFontSize}px`)
  }

  private persist(): void {
    // The corrupt file could not be archived (E43): writing now would replace the
    // only copy of the user's hand-edited settings with the built-in defaults.
    if (this.writeBlocked) return
    const json = JSON.stringify(this.value)
    if (!IS_TAURI) {
      if (typeof localStorage === 'undefined') return
      try {
        localStorage.setItem(STORAGE_KEY, json)
      } catch {
        // Quota / private mode: settings stay in memory for this session.
      }
      return
    }
    this.writeQueue = this.writeQueue
      .then(async () => {
        const result = await saveSettingsFile(json)
        this.saveFailed = result === null
        if (result === null) {
          console.warn('[markdrawer] 设置写入失败，本次改动仅在内存中生效')
        }
      })
      .catch(() => {
        // A rejected link must not poison the queue: every later update would be
        // chained behind a rejected promise and never reach disk.
        this.saveFailed = true
      })
  }
}

export const settings = new SettingsStore()

// Chromium (and therefore the Tauri WebView) reports a changed OS language
// through this event. Harmless in browsers that never fire it.
if (typeof window !== 'undefined') {
  window.addEventListener('languagechange', () => settings.refreshSystemLanguage())
}
