// MARK#EZVE.COM
import * as api from '../api/drawer'
import {
  basename,
  ensureMdExtension,
  isMarkdown,
  joinPath,
  osDefaultEol,
  pathKey,
  samePath,
  stripExtension
} from '../paths'
import type { ChangedPath, DocPayload, Encoding, Eol, ViewMode } from '../types'
import { forgetHandoff } from '../editor/caret-bridge'
import { drawer } from './drawer.svelte'

export interface Tab {
  /**
   * Absolute path with forward slashes. It is unique across roots (a drawer
   * note and a single-file tab can share a relative path) and doubles as the
   * tab id.
   */
  id: string
  /**
   * Base folder for reads and writes: the drawer root for drawer tabs, or the
   * file's own folder for single-file tabs opened from the OS.
   */
  root: string
  /** Path relative to `root`, forward slashes. */
  path: string
  title: string
  /** Markdown tabs use the rich editor; text tabs always use the source editor. */
  kind: 'markdown' | 'text'
  content: string
  /** Modification time the tab was opened with; `null` = the OS reported none. */
  mtime: number | null
  encoding: Encoding
  eol: Eol
  bom: boolean
  /**
   * True after the user picked an encoding explicitly (status bar, 重新打开 or
   * 转换). External reloads then decode with `encoding` instead of re-guessing,
   * so a short file cannot silently flip to another legacy encoding.
   */
  encodingLocked: boolean
  dirty: boolean
  saving: boolean
  /**
   * Which editing surface the tab is showing. Per tab, not global: opening a
   * huge note in 源码 must not turn every other open note into source mode.
   * Text tabs are always `source`.
   */
  mode: ViewMode
  /**
   * Content generation, bumped only when `content` actually changes (encoding
   * and EOL edits do not count). Editor surfaces compare it to the revision
   * they last applied, so echoes are skipped and a late write built on stale
   * text can be rejected instead of overwriting newer content.
   */
  revision: number
  /**
   * Bumped on every edit (and on encoding/EOL changes). `save` compares it
   * across the await so typing during a slow write keeps the tab dirty.
   */
  version: number
}

export type SaveOutcome = 'saved' | 'conflict' | 'error' | 'noop' | 'demo'

/**
 * Per-open behaviour.
 *
 * `activate: false` loads a tab without making it the active one. Session
 * restore uses it so restored 「预览」 tabs do not build a Crepe editor for a
 * note nobody has looked at yet (see `RichSurface`'s `everActive`): in the
 * 30-tab measurement the 23 extra editors cost ~260 MB (594 MB total instead of
 * 334 MB with one editor), for notes nobody opened.
 */
export interface OpenOptions {
  activate?: boolean
}

/** Why a tab's on-disk state and the copy in the editor diverged. */
export type ConflictReason = 'changed' | 'missing'

/**
 * Builds the absolute tab id for a root + relative path. Scheme roots such as
 * the demo drawer (`mark-drawer://demo`) must survive untouched, so this only
 * trims a trailing slash instead of running the path through `joinPath`.
 */
export function tabId(root: string, rel: string): string {
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const path = rel.replace(/\\/g, '/').replace(/^\/+/, '')
  return path ? `${base}/${path}` : base
}

class TabsStore {
  tabs = $state<Tab[]>([])
  activeId = $state<string | null>(null)
  lastSavedAt = $state<number | null>(null)
  saveError = $state<string | null>(null)
  /**
   * Conflicts keyed by tab id, shown by the non-blocking banner on the tab.
   * `changed` means the file was modified outside the app (or its mtime moved
   * under unsaved edits); `missing` means it was deleted or renamed away. A map
   * rather than a single slot keeps a background tab from losing its notice.
   */
  conflicts = $state<Record<string, ConflictReason>>({})

  /**
   * Writes currently in the air, keyed by tab id. A second `save` for the same
   * tab reuses this promise instead of returning `noop`, so `saveAll` can wait
   * for an autosave that started just before a close instead of reporting the
   * tab as blocked (E12).
   */
  private inFlight = new Map<string, Promise<SaveOutcome>>()

  /** Conflict reason for one tab, if any. */
  conflictFor(id: string): ConflictReason | null {
    return this.conflicts[id] ?? null
  }

  get active(): Tab | undefined {
    return this.tabs.find((tab) => tab.id === this.activeId)
  }

  get dirtyCount(): number {
    return this.tabs.filter((tab) => tab.dirty).length
  }

  /**
   * Finds an open tab by path, comparing through [`pathKey`] so Windows case
   * differences, separators and trailing slashes cannot create duplicates
   * (e.g. opening a file from Explorer and then from the drawer).
   */
  private find(id: string): Tab | undefined {
    const key = pathKey(id)
    return this.tabs.find((tab) => pathKey(tab.id) === key)
  }

  /** Opens a file that belongs to `root` (a drawer, or the file's own folder). */
  async open(
    root: string,
    path: string,
    mode?: ViewMode,
    options?: OpenOptions
  ): Promise<void> {
    const id = tabId(root, path)
    const activate = options?.activate !== false
    const existing = this.find(id)
    if (existing) {
      if (activate) this.activeId = existing.id
      // 「以源码模式打开」 from Explorer is an explicit command, so it also
      // applies to a note that is already open; a plain open (drawer click,
      // double-click, drop) passes no mode and never moves an open note to the
      // other surface.
      if (mode) this.setMode(existing.id, mode)
      return
    }
    const doc = await api.readDoc(root, path)
    this.add(root, path, doc, undefined, mode, activate)
  }

  /**
   * Single-file mode: reads exactly one file, without opening or scanning its
   * folder. The folder only becomes the tab's read/write base.
   *
   * If a drawer is already open and the file lives inside it, the drawer
   * representation is used instead, so the tab is never duplicated under two
   * different roots.
   *
   * `mode` comes from the Explorer verb「以源码模式打开」(`--source`). Errors
   * propagate to the caller so a failed hand-off is reported instead of
   * silently leaving the tab bar unchanged.
   */
  async openAbsolute(absPath: string, mode?: ViewMode, options?: OpenOptions): Promise<void> {
    const normalized = absPath.replace(/\\/g, '/')
    const rel = drawer.root ? this.findInDrawer(drawer.root, normalized) : null
    if (drawer.root && rel) {
      await this.open(drawer.root, rel, mode, options)
      return
    }
    const info = await api.openFile(absPath)
    const id = tabId(info.root, info.rel)
    const existing = this.find(id)
    if (existing) {
      if (options?.activate !== false) this.activeId = existing.id
      if (mode) this.setMode(existing.id, mode)
      return
    }
    this.add(info.root, info.rel, info.doc, info.name, mode, options?.activate !== false)
  }

  /**
   * Drawer-relative path of `absPath` when it lies under `drawer.root`, or null.
   *
   * Both sides are compared through [`pathKey`] (Windows is case-insensitive),
   * and the leading separator is removed: the caller hands the result to Rust,
   * where a rooted relative path such as `/note.md` is rejected as outside the
   * drawer. Getting that wrong made an Explorer double-click of a file inside
   * the open drawer fail with no visible reaction.
   */
  private findInDrawer(root: string, absPath: string): string | null {
    const rootSlashed = root.replace(/\\/g, '/').replace(/\/+$/, '')
    const fileSlashed = absPath.replace(/\\/g, '/')
    const drawerKey = pathKey(rootSlashed)
    const fileKey = pathKey(fileSlashed)
    if (!drawerKey || fileKey === drawerKey || !fileKey.startsWith(`${drawerKey}/`)) {
      return null
    }
    const rel = fileSlashed.slice(rootSlashed.length).replace(/^\/+/, '')
    return rel || null
  }

  /**
   * Whether the tab's file belongs to the currently open drawer.
   *
   * This is path containment, not `tab.root === drawer.root`, on purpose: a
   * file opened as a standalone tab keeps its own folder as `root` even after a
   * drawer that contains it is opened (ADR-018 only prevents duplicate tabs, it
   * does not re-root an open one), while the tab is visibly part of the drawer.
   */
  inDrawer(tab: Tab): boolean {
    const root = drawer.root
    if (!root) return false
    return this.findInDrawer(root, tab.id) !== null
  }

  /**
   * Creates a new note and opens it. `root` is the read/write base: the drawer
   * root when a drawer is open, or the active tab's own folder in single-file
   * mode. `folder` is the drawer-relative directory to create in.
   */
  async createAndOpen(
    root: string,
    folder: string,
    rawName: string,
    content = ''
  ): Promise<void> {
    const name = ensureMdExtension(rawName.trim())
    const rel = joinPath(folder, name)
    await api.createEntry(root, rel, 'file')
    if (content) {
      await api.writeDoc(root, rel, content, 0, true, {
        encoding: 'utf8',
        eol: osDefaultEol(),
        bom: false
      })
    }
    // Only refresh the drawer tree when this root is the open drawer; in
    // single-file mode there is no tree to refresh.
    if (root === drawer.root) await drawer.refresh()
    await this.open(root, rel)
  }

  select(id: string | null): void {
    this.activeId = id
  }

  /** Changing the target encoding marks the tab dirty; the next save converts. */
  setEncoding(id: string, encoding: Encoding, bom: boolean): void {
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab) return
    if (tab.encoding === encoding && tab.bom === bom) return
    tab.encoding = encoding
    tab.bom = encoding === 'utf8' ? bom : false
    tab.encodingLocked = true
    tab.dirty = true
    tab.version += 1
  }

  /**
   * 文件 ▸ 以编码打开: re-read the on-disk bytes, either as an explicit
   * encoding or with auto-detection (`encoding === null`).
   *
   * Replaces the editor content, so the caller must confirm before discarding
   * unsaved edits. Returns whether any byte had to become U+FFFD.
   *
   * An explicit read also sets the save target: `bom` is honoured for UTF-8, so
   * choosing 「UTF-8 BOM」 on a BOM-less file keeps the text as decoded and marks
   * the tab dirty, because the target no longer matches the bytes on disk — the
   * next save is then allowed to write the BOM (ADR-065). Auto-detection keeps
   * the file's own BOM and leaves the tab clean.
   */
  async reloadAs(id: string, encoding: Encoding | null, bom = false): Promise<boolean> {
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab) return false
    const doc = encoding
      ? await api.readDocAs(tab.root, tab.path, encoding)
      : await api.readDoc(tab.root, tab.path)
    tab.content = doc.content
    tab.mtime = doc.mtime
    tab.encoding = encoding === null ? doc.encoding : encoding
    tab.bom = encoding === null ? doc.bom : encoding === 'utf8' ? bom : false
    tab.eol = doc.eol
    tab.encodingLocked = encoding !== null
    // A dirty tab is what makes the next Ctrl+S write the chosen target. Without
    // this the tab stays clean after picking 「UTF-8 BOM」, save is a no-op, and
    // the BOM never reaches the file (ADR-065).
    tab.dirty =
      encoding !== null && (tab.encoding !== doc.encoding || tab.bom !== doc.bom)
    tab.version += 1
    tab.revision += 1
    delete this.conflicts[id]
    this.saveError = null
    return doc.lossy
  }

  /**
   * Re-applies the encoding the user locked by hand, remembered in
   * `data/session.json` (E30).
   *
   * The caller only calls this after confirming the recorded file stamp still
   * matches, so this never guesses: when auto-detection already landed on the
   * same target the flag is set without a second read, and otherwise the bytes
   * are decoded once through `readDocAs` — the alternative is showing the
   * detection's text under the remembered label.
   */
  async applyRestoredEncoding(id: string, encoding: Encoding, bom: boolean): Promise<void> {
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab) return
    if (tab.encoding === encoding && tab.bom === bom) {
      tab.encodingLocked = true
      return
    }
    await this.reloadAs(id, encoding, bom)
  }

  /**
   * 文件 ▸ 转换为编码: switch the save target and write immediately.
   *
   * The target is restored when the write is blocked (unrepresentable
   * characters, a conflict, the demo drawer), so the tab is not left in a state
   * where every later save fails. The original dirty flag is restored only when
   * nothing was typed while the write was in the air.
   */
  async convertEncoding(
    id: string,
    encoding: Encoding,
    bom: boolean
  ): Promise<{ outcome: SaveOutcome; error: string | null }> {
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab) return { outcome: 'noop', error: null }
    const previous = {
      encoding: tab.encoding,
      bom: tab.bom,
      dirty: tab.dirty,
      locked: tab.encodingLocked
    }
    this.setEncoding(id, encoding, bom)
    // Same guard as `performSave`: text typed while the write was in the air
    // bumped `version`, so the rollback below must not clear `dirty` for it.
    const versionAtSave = tab.version
    const outcome = await this.save(id)
    if (outcome === 'saved' || outcome === 'noop') {
      return { outcome, error: null }
    }
    tab.encoding = previous.encoding
    tab.bom = previous.bom
    tab.dirty = previous.dirty || tab.version !== versionAtSave
    tab.encodingLocked = previous.locked
    tab.version += 1
    // The failure belongs to this one conversion, not to the tab's save state:
    // the target was rolled back, so the status bar must not keep reporting
    // 保存失败 until the next edit. The caller shows `error` in a dialog.
    const error = this.saveError
    this.saveError = null
    return { outcome, error }
  }

  setEol(id: string, eol: Eol): void {
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab || tab.eol === eol) return
    tab.eol = eol
    tab.dirty = true
    tab.version += 1
  }

  /** Resolves a save conflict from the non-blocking banner. */
  async resolveConflict(id: string, action: 'reload' | 'overwrite'): Promise<boolean> {
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab) return false
    const missing = this.conflicts[id] === 'missing'

    if (action === 'overwrite') {
      const outcome = await this.save(id, true)
      return outcome === 'saved'
    }

    // Reloading a deleted file is meaningless; treat it as "discard and close".
    if (missing) {
      this.close(id, true)
      return true
    }

    try {
      const doc = await this.readForTab(tab)
      tab.content = doc.content
      tab.mtime = doc.mtime
      tab.encoding = doc.encoding
      tab.eol = doc.eol
      tab.bom = doc.bom
      tab.dirty = false
      tab.version += 1
      tab.revision += 1
      delete this.conflicts[id]
      this.saveError = null
      return true
    } catch (error) {
      this.saveError = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  /** Drops all tabs (demo reset / explicit workspace replacement). */
  reset(): void {
    this.tabs = []
    this.activeId = null
    this.saveError = null
    this.conflicts = {}
    this.lastSavedAt = null
  }

  update(id: string, content: string): void {
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab || tab.content === content) return
    tab.content = content
    tab.dirty = true
    tab.version += 1
    tab.revision += 1
  }

  /**
   * Applies an editor-surface edit only when that surface was still working
   * from `base` (the revision it last applied). A stale write — one built on
   * text that a watcher reload or another surface has since replaced — is
   * rejected so it cannot silently clobber newer content. The caller pulls the
   * current revision and re-applies.
   */
  updateFrom(id: string, content: string, base: number): boolean {
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab) return false
    if (tab.content === content) return true
    // `base` may legitimately be ahead when the surface already applied the
    // newest text; only reject a surface that is behind the store.
    if (base < tab.revision) return false
    this.update(id, content)
    return true
  }

  /**
   * Switches one tab's editing surface. Text tabs are always source; asking
   * for one of them to show 预览 is a no-op.
   */
  setMode(id: string | null, mode: ViewMode): void {
    if (!id) return
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab || tab.kind === 'text' || tab.mode === mode) return
    tab.mode = mode
  }

  async save(id: string, force = false): Promise<SaveOutcome> {
    const tab = this.tabs.find((item) => item.id === id)
    if (!tab) return 'noop'
    // A pending conflict must be resolved explicitly; don't retry in the background.
    if (this.conflicts[id] && !force) return 'conflict'
    if (!tab.dirty && !force) return 'noop'
    // The demo drawer only exists in memory. Pretending to save would clear
    // `dirty` and let quitting drop the edits without asking; keep it dirty so
    // the close gate can warn instead.
    if (api.isDemoRoot(tab.root)) return 'demo'
    // Join a write that is already running instead of returning `noop`; callers
    // that are about to quit must be able to wait for it (E12).
    const running = this.inFlight.get(id)
    if (running) {
      const outcome = await running
      // A forced save must not inherit the unforced result: 「覆盖保存」 while an
      // autosave happened to be in the air has to retry with `force`.
      if (force && outcome !== 'saved' && tab.dirty) return this.save(id, true)
      return outcome
    }

    const task = this.performSave(tab, id, force)
    this.inFlight.set(id, task)
    try {
      return await task
    } finally {
      this.inFlight.delete(id)
    }
  }

  private async performSave(tab: Tab, id: string, force: boolean): Promise<SaveOutcome> {
    tab.saving = true
    this.saveError = null
    // Snapshot the edit generation: anything typed while the write is in the
    // air must keep the tab dirty, or the next autosave/close would drop it.
    const savingVersion = tab.version
    try {
      const result = await api.writeDoc(tab.root, tab.path, tab.content, tab.mtime, force, {
        encoding: tab.encoding,
        eol: tab.eol,
        bom: tab.bom
      })
      tab.mtime = result.mtime
      tab.dirty = tab.version !== savingVersion
      this.lastSavedAt = Date.now()
      delete this.conflicts[id]
      return 'saved'
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('CONFLICT')) {
        this.conflicts[id] = 'changed'
        this.saveError = null
        return 'conflict'
      }
      this.saveError = message
      return 'error'
    } finally {
      tab.saving = false
    }
  }

  async saveAll(): Promise<void> {
    for (const tab of this.tabs.filter((item) => item.dirty)) {
      await this.save(tab.id)
    }
    // A write that was already in the air when the loop reached its tab saved
    // the text it snapshotted before the newest keystrokes. Those tabs are
    // still dirty and idle now; save the newest text before anyone decides the
    // close is blocked (E12).
    for (const tab of this.tabs.filter((item) => item.dirty && !item.saving)) {
      await this.save(tab.id)
    }
  }

  /** Keeps open drawer tabs pointing at the new location after rename/move. */
  renameInRoot(root: string, from: string, to: string): void {
    const fromId = tabId(root, from)
    const toId = tabId(root, to)
    const fromKey = pathKey(fromId)
    const previousActive = this.activeId
    for (const tab of this.tabs) {
      if (!samePath(tab.root, root)) continue
      const tabKey = pathKey(tab.path)
      if (tabKey === pathKey(from)) {
        const wasMarkdown = tab.kind === 'markdown'
        tab.path = to
        tab.id = toId
        // Renaming across types (e.g. note.md → note.txt) switches editors.
        const markdown = isMarkdown(to)
        tab.kind = markdown ? 'markdown' : 'text'
        tab.title = markdown ? stripExtension(basename(to)) : basename(to)
        // Plain text has no rich surface; a text→Markdown rename starts in 预览.
        if (!markdown) tab.mode = 'source'
        else if (!wasMarkdown) tab.mode = 'wysiwyg'
      } else if (tabKey.startsWith(`${pathKey(from)}/`)) {
        const next = `${to}${tab.path.slice(from.length)}`
        tab.path = next
        tab.id = tabId(root, next)
      }
    }
    if (previousActive && samePath(previousActive, fromId)) {
      this.activeId = toId
    } else if (previousActive && pathKey(previousActive).startsWith(`${fromKey}/`)) {
      this.activeId = `${toId}${previousActive.slice(fromId.length)}`
    }
  }

  closeByPath(root: string, path: string, force = false): void {
    const key = pathKey(tabId(root, path))
    const targets = this.tabs.filter((tab) => {
      const tabKey = pathKey(tab.id)
      return tabKey === key || tabKey.startsWith(`${key}/`)
    })
    for (const tab of targets) this.close(tab.id, force)
  }

  /** True when any open tab at or below `root/path` has unsaved edits. */
  hasDirtyUnder(root: string, path: string): boolean {
    const key = pathKey(tabId(root, path))
    return this.tabs.some((tab) => {
      const tabKey = pathKey(tab.id)
      return (tabKey === key || tabKey.startsWith(`${key}/`)) && tab.dirty
    })
  }

  /**
   * Closes every tab based in `root`, e.g. when another drawer replaces it.
   * Forced: every caller saves first (`flushDirtyTabs`), and a tab that is
   * still dirty after that belongs to a caller that already aborted.
   */
  closeRoot(root: string): void {
    for (const tab of [...this.tabs]) {
      if (samePath(tab.root, root)) this.close(tab.id, true)
    }
  }

  /**
   * Removes a tab from the bar. Returns false when the tab has unsaved edits and
   * `force` is not set — the caller owns the question ("保存并关闭 / 不保存 /
   * 取消") because it is UI, not state, and the answer must be awaited before
   * anything is removed. The previous version called `window.confirm` here; in
   * the desktop build that global is an async function, so it was always truthy
   * and the tab disappeared before the user could cancel.
   */
  close(id: string, force = false): boolean {
    const tab = this.find(id)
    if (!tab) return false
    if (tab.dirty && !force) return false
    if (this.conflicts[tab.id]) delete this.conflicts[tab.id]
    forgetHandoff(tab.id)
    const index = this.tabs.indexOf(tab)
    this.tabs.splice(index, 1)
    if (this.activeId === tab.id) {
      const next = this.tabs[index] ?? this.tabs[index - 1]
      this.activeId = next?.id ?? null
    }
    return true
  }

  /**
   * Called when the file watcher reports external changes.
   *
   * `remove` cannot be taken at face value: replacing a file on Windows may
   * surface as remove+create, and our own atomic save (temp file + rename) can
   * emit a remove for the target too. Every remove is therefore verified on
   * disk — a file that still exists is treated as an ordinary external edit,
   * and only a genuinely missing file closes / flags the tab.
   */
  async syncFromDisk(events: ChangedPath[]): Promise<void> {
    if (events.length === 0) return
    // A path can appear more than once in a batch (modify then remove); the
    // last event wins so a delete is not downgraded to a reload.
    const kinds = new Map<string, ChangedPath['kind']>()
    const removed: string[] = []
    for (const event of events) {
      const key = pathKey(event.path)
      kinds.set(key, event.kind)
      if (event.kind === 'remove') removed.push(key)
    }

    for (const tab of [...this.tabs]) {
      if (!this.tabs.includes(tab)) continue
      const key = pathKey(tab.id)
      const kind = kinds.get(key)
      // Removing a folder reports only the folder, not each file below it.
      const ancestorRemoved = removed.some((prefix) => key.startsWith(`${prefix}/`))
      if (!kind && !ancestorRemoved) continue

      if (kind === 'remove' || ancestorRemoved) {
        const doc = await this.readIfPresent(tab)
        if (!this.tabs.includes(tab)) continue
        if (doc) {
          // The "remove" was a rename-over: the file is still there.
          this.applyExternal(tab, doc)
        } else if (!tab.dirty) {
          // Clean tabs simply go away with the file.
          this.close(tab.id, true)
        } else {
          // Keep the unsaved text, but block the next save until the user
          // chooses between recreating the file and discarding the edits.
          this.conflicts[tab.id] = 'missing'
        }
        continue
      }

      // A create/modify proves the file is back; a stale "deleted" banner would
      // otherwise let "recreate" overwrite the newly restored content. Downgrade
      // it to a normal external-change conflict instead.
      if (this.conflicts[tab.id] === 'missing') {
        this.conflicts[tab.id] = 'changed'
      }
      // Unsaved tabs are not overwritten here; `applyExternal` raises a conflict
      // when the file really moved underneath and otherwise just adopts mtime.
      const doc = await this.readIfPresent(tab)
      if (!this.tabs.includes(tab)) continue
      if (doc) this.applyExternal(tab, doc)
    }
  }

  /**
   * Reads a tab's file the way the user expects: with the pinned encoding when
   * one was chosen explicitly, otherwise with auto-detection.
   */
  private async readForTab(tab: Tab): Promise<DocPayload> {
    return tab.encodingLocked
      ? api.readDocAs(tab.root, tab.path, tab.encoding)
      : api.readDoc(tab.root, tab.path)
  }

  /** Reads a file without throwing; `null` means it is gone or unreadable. */
  private async readIfPresent(tab: Tab): Promise<DocPayload | null> {
    try {
      return await this.readForTab(tab)
    } catch {
      return null
    }
  }

  /**
   * Applies on-disk content to a clean tab.
   *
   * A dirty tab is never overwritten — unsaved text wins until the user picks a
   * side — but a genuine external edit still raises a conflict so the banner can
   * ask. Our own atomic save also emits watcher events; matching mtime (or
   * identical content) tells it apart from an external edit.
   */
  private applyExternal(tab: Tab, doc: DocPayload): void {
    if (tab.dirty) {
      if (doc.content !== tab.content && doc.mtime !== tab.mtime) {
        this.conflicts[tab.id] = 'changed'
      } else if (doc.content === tab.content) {
        // Same bytes (our save, or a no-op touch): adopt the new mtime so the
        // next save does not false-positive on it.
        tab.mtime = doc.mtime
      }
      return
    }
    delete this.conflicts[tab.id]
    if (doc.content !== tab.content) {
      tab.content = doc.content
      tab.version += 1
      tab.revision += 1
    }
    // Refresh metadata even when content is unchanged, so the next save does
    // not false-positive on mtime. A pinned encoding survives external edits:
    // the content above was decoded with it, so re-guessing here would desync
    // the two.
    tab.mtime = doc.mtime
    if (!tab.encodingLocked) {
      tab.encoding = doc.encoding
      tab.bom = doc.bom
    }
    tab.eol = doc.eol
  }

  private add(
    root: string,
    path: string,
    doc: DocPayload,
    name = basename(path),
    mode?: ViewMode,
    activate = true
  ): void {
    const markdown = isMarkdown(path)
    const id = tabId(root, path)
    // Two concurrent opens can both miss the lookup in `open`; collapsing onto
    // the first tab here keeps a single tab per file.
    const existing = this.find(id)
    if (existing) {
      if (activate) this.activeId = existing.id
      return
    }
    this.tabs.push({
      id,
      root,
      path,
      title: markdown ? stripExtension(name) : name,
      kind: markdown ? 'markdown' : 'text',
      content: doc.content,
      mtime: doc.mtime,
      encoding: doc.encoding,
      eol: doc.eol,
      bom: doc.bom,
      encodingLocked: false,
      dirty: false,
      saving: false,
      mode: markdown ? (mode ?? 'wysiwyg') : 'source',
      revision: 0,
      version: 0
    })
    if (activate) this.activeId = id
  }
}

export const tabs = new TabsStore()
