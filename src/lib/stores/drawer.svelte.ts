// MARK#EZVE.COM
import * as api from '../api/drawer'
import { DEMO_ROOT } from '../api/mock'
import { pickDrawerFolder } from '../api/tauri'
import type { DrawerEntry, DrawerInfo } from '../types'

/**
 * A drawer is one folder of notes: the product's name for what used to be the
 * drawer. Opening a drawer never writes into it until the user edits something.
 */
class DrawerStore {
  root = $state<string | null>(null)
  name = $state('')
  entries = $state<DrawerEntry[]>([])
  expanded = $state<Record<string, boolean>>({})
  loading = $state(false)
  error = $state<string | null>(null)
  isDemo = $state(false)
  /**
   * False when the app's own folders (`data/`, `attachments/`) could not be
   * created, so pasted attachments will fail. The drawer itself still reads,
   * which is why this is a warning rather than an `error`.
   */
  appDirsOk = $state(true)
  /**
   * False when the drawer opened but its file watcher could not start, so
   * automatic refresh is unavailable. The drawer is still usable (the tree and
   * search read the real folder), which is why this is a warning and not an
   * `error`: reporting the open as failed used to leave the new drawer applied
   * while the caller thought nothing had happened (TASKS E39).
   */
  watchOk = $state(true)

  get isOpen(): boolean {
    return this.root !== null
  }

  async choose(): Promise<boolean> {
    const path = await pickDrawerFolder()
    if (!path) return false
    return this.open(path)
  }

  async open(path: string): Promise<boolean> {
    const generation = ++this.openGeneration
    this.loading = true
    this.error = null
    try {
      const info = await api.openDrawer(path)
      // A later open/choose superseded this one; keep the newest drawer.
      if (generation !== this.openGeneration) return false
      this.apply(info)
      // Watching is a separate step: the folder is already open, so a watcher
      // failure must not report the open as failed — that left the caller
      // closing the *old* drawer's tabs while the new root was live, and the
      // files of the new one looked like stray single-file tabs (E39).
      let watching = true
      if (!this.isDemo) {
        try {
          await api.watchDrawer(info.root)
        } catch {
          watching = false
        }
        // A superseded open must not overwrite the newest drawer's flag.
        if (generation !== this.openGeneration) return false
      }
      this.watchOk = watching
      return true
    } catch (error) {
      if (generation !== this.openGeneration) return false
      this.error = error instanceof Error ? error.message : String(error)
      return false
    } finally {
      if (generation === this.openGeneration) this.loading = false
    }
  }

  async openDemo(): Promise<void> {
    const generation = ++this.openGeneration
    this.loading = true
    this.error = null
    try {
      const info = await api.openDrawer(DEMO_ROOT)
      if (generation !== this.openGeneration) return
      this.apply(info)
      this.isDemo = true
      // The demo drawer has no watcher by design, so it is never "degraded".
      this.watchOk = true
      // Stop watching any real drawer that was open before switching to demo.
      await api.unwatchDrawer()
    } finally {
      if (generation === this.openGeneration) this.loading = false
    }
  }

  /** Directories whose level has already been fetched (lazy loading). */
  private loadedLevels = new Set<string>()
  private levelInFlight: Map<string, Promise<void>> = new Map()

  private refreshInFlight: Promise<void> | null = null
  /** A change arrived while a scan was running; run once more when it ends. */
  private refreshAgain = false
  /** Guards `open` results from a slower, superseded drawer switch. */
  private openGeneration = 0

  async refresh(): Promise<void> {
    if (!this.root) return
    if (this.refreshInFlight) {
      this.refreshAgain = true
      return this.refreshInFlight
    }
    this.refreshInFlight = this.doRefreshLoop().finally(() => {
      this.refreshInFlight = null
    })
    return this.refreshInFlight
  }

  /**
   * Rescans until no change arrived during the scan. A burst of watcher events
   * during a slow scan would otherwise leave the tree stale forever, because
   * every later `refresh` was folded into the already-running request.
   */
  private async doRefreshLoop(): Promise<void> {
    do {
      this.refreshAgain = false
      const root = this.root
      if (!root) return
      try {
        const info = await api.openDrawer(root)
        // The user switched drawers while this scan was in flight.
        if (this.root !== root) return
        const expanded = this.expanded
        this.apply(info)
        this.expanded = expanded
      } catch (error) {
        if (this.root !== root) return
        this.error = error instanceof Error ? error.message : String(error)
      }
    } while (this.refreshAgain && this.root)
  }

  /**
   * Toggles a directory. When expanding a directory whose level has not been
   * loaded yet (its `children` is `undefined`), the one level is fetched
   * lazily first; collapsing is always zero-IO.
   */
  async toggle(path: string): Promise<void> {
    const expanding = !this.isExpanded(path)
    const entry = this.findEntry(path)
    if (expanding && entry?.kind === 'dir' && entry.children === undefined) {
      await this.loadLevel(path)
    }
    this.expanded = { ...this.expanded, [path]: expanding }
  }

  isExpanded(path: string): boolean {
    return this.expanded[path] ?? true
  }

  expandAll(value: boolean): void {
    // Collapsing is zero-IO (already-loaded children stay in memory).
    // Expanding everything needs the full tree, so it is a refresh first.
    if (value) {
      void this.refresh().then(() => {
        this.expanded = this.collapsedToExpanded(this.entries, true)
      })
      return
    }
    this.expanded = this.collapsedToExpanded(this.entries, false)
  }

  /**
   * Finds an entry by its drawer-relative path. The search only descends into
   * already-loaded levels; unexpanded lazy directories are still found by
   * their own path.
   */
  findEntry(path: string): DrawerEntry | undefined {
    const walk = (list: DrawerEntry[]): DrawerEntry | undefined => {
      for (const entry of list) {
        if (entry.path === path) return entry
        if (entry.children) {
          const found = walk(entry.children)
          if (found) return found
        }
      }
      return undefined
    }
    return walk(this.entries)
  }

  private async loadLevel(path: string): Promise<void> {
    if (this.loadedLevels.has(path) || !this.root) return
    const existing = this.levelInFlight.get(path)
    if (existing) {
      await existing
      return
    }
    /**
     * E14: the request belongs to the drawer that was open when it started.
     * `apply()` clears `loadedLevels` / `levelInFlight` on a switch, but the
     * in-flight promise survives, and splicing its result by relative path
     * would graft the old drawer's children into the new tree. Compare the root
     * before touching any state (and before clearing our own in-flight marker,
     * which by then may belong to the new drawer).
     */
    const root = this.root
    const task = (async () => {
      try {
        const children = await api.listDirLevel(root, path)
        if (root !== this.root) return
        this.loadedLevels.add(path)
        this.attachLevel(path, children)
      } catch (error) {
        if (root !== this.root) return
        this.error = error instanceof Error ? error.message : String(error)
      } finally {
        if (root === this.root) this.levelInFlight.delete(path)
      }
    })()
    this.levelInFlight.set(path, task)
    await task
  }

  /** Splices freshly-loaded children into the matching directory node. */
  private attachLevel(dirPath: string, children: DrawerEntry[]): void {
    this.entries = this.replaceChildren(this.entries, dirPath, children)
  }

  private replaceChildren(
    list: DrawerEntry[],
    dirPath: string,
    children: DrawerEntry[]
  ): DrawerEntry[] {
    return list.map((entry) => {
      if (entry.kind === 'dir' && entry.path === dirPath) {
        return { ...entry, children }
      }
      if (entry.kind === 'dir' && entry.children) {
        return { ...entry, children: this.replaceChildren(entry.children, dirPath, children) }
      }
      return entry
    })
  }

  private collapsedToExpanded(entries: DrawerEntry[], value: boolean): Record<string, boolean> {
    const next: Record<string, boolean> = {}
    const walk = (list: DrawerEntry[]) => {
      for (const entry of list) {
        if (entry.kind === 'dir') {
          next[entry.path] = value
          if (entry.children) walk(entry.children)
        }
      }
    }
    walk(entries)
    return next
  }

  private apply(info: DrawerInfo): void {
    // A watcher-driven rescan usually finds the same tree. Assigning a fresh
    // array anyway re-renders every row (the sidebar visibly refreshed after
    // each save); keep the old identity when nothing changed.
    const sameTree = this.root === info.root && sameEntries(this.entries, info.entries)
    this.root = info.root
    this.name = info.name
    if (!sameTree) this.entries = info.entries
    this.isDemo = api.isDemoRoot(info.root)
    this.appDirsOk = info.appDirsOk !== false
    // A fresh full tree reloaded the levels we had fetched lazily.
    this.loadedLevels.clear()
    this.levelInFlight.clear()
  }
}

/** Structural equality for two drawer trees (paths, kinds, names, children). */
function sameEntries(a: DrawerEntry[], b: DrawerEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]
    const right = b[index]
    if (left.path !== right.path || left.kind !== right.kind || left.name !== right.name) {
      return false
    }
    const leftChildren = left.children ?? []
    const rightChildren = right.children ?? []
    if (leftChildren.length !== rightChildren.length) return false
    if (!sameEntries(leftChildren, rightChildren)) return false
  }
  return true
}

export const drawer = new DrawerStore()