// MARK#EZVE.COM
/**
 * Open-tab session, persisted between launches while 「启动时恢复标签」 is on.
 *
 * Only file-backed tabs are recorded: order, absolute path, per-tab view mode,
 * the active tab and the drawer that was open. A tab whose encoding the user
 * picked by hand also records that target plus the file stamp it was chosen at,
 * so a short file that `chardetng` would guess differently is still decoded the
 * same way after a restart — but only while the file is provably unchanged
 * (E30). Unsaved buffers are never
 * stored — a restore reads whatever is on disk, exactly like reopening the
 * files by hand. The demo drawer (`mark-drawer://demo`) and any other scheme
 * root are skipped because they cannot be reopened from a path.
 *
 * The record lives in `data/session.json`, not `settings.json`: preferences are
 * stable and hand-editable, while this file changes on every tab open/close/
 * switch. Both are written atomically by Rust.
 */
import type { Encoding, ViewMode } from './types'
import { isEncoding } from './encoding'
import { loadSessionFile, saveSessionFile } from './api/settings-file'

export interface SessionTab {
  /** Absolute path with forward slashes (also the tab id). */
  path: string
  mode: ViewMode
  /**
   * Save target the user picked by hand (文件 ▸ 以编码打开 / 转换为编码).
   *
   * Only written while the tab's encoding is locked: an auto-detected label is
   * re-derived from the bytes on the next read and would only go stale here.
   * Absent means "detect again", which is what every pre-0.21.1 record and every
   * untouched tab carries.
   */
  encoding?: Encoding
  /** BOM flag of that target; only meaningful when `encoding` is UTF-8. */
  bom?: boolean
  /**
   * The file's stamp when the lock was recorded. The restore drops the entry
   * when the file no longer matches, so a note rewritten by another editor in
   * another encoding is not mis-decoded under a remembered label (E30).
   */
  mtime?: number | null
}

export interface SessionRecord {
  version: 1
  drawerRoot: string | null
  active: string | null
  tabs: SessionTab[]
  /** Milliseconds since the epoch; informational only. */
  savedAt: number
}

/** A path is restorable only when it is a real file path, not a scheme root. */
export function isRestorablePath(path: string | null | undefined): path is string {
  return !!path && !/^[a-z][a-z0-9+.-]*:\/\//i.test(path)
}

function isViewMode(value: unknown): value is ViewMode {
  return value === 'wysiwyg' || value === 'source' || value === 'split'
}

/**
 * Parses an untrusted file. Anything malformed yields `null` so a hand-edited
 * or truncated session cannot stop the app from starting; the file is kept on
 * disk and simply replaced by the next successful write.
 */
export function parseSession(raw: string | null): SessionRecord | null {
  if (!raw) return null
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof data !== 'object' || data === null) return null
  const value = data as Partial<SessionRecord>
  if (value.version !== 1) return null

  const tabs: SessionTab[] = []
  if (Array.isArray(value.tabs)) {
    for (const entry of value.tabs) {
      if (typeof entry !== 'object' || entry === null) continue
      const tab = entry as Partial<SessionTab>
      if (!isRestorablePath(tab.path)) continue
      const parsed: SessionTab = {
        path: tab.path,
        mode: isViewMode(tab.mode) ? tab.mode : 'wysiwyg'
      }
      // An unknown or hand-edited label is dropped instead of being forwarded to
      // Rust, and a missing stamp becomes `null`, which the restore treats as
      // "cannot verify" and therefore ignores (E30).
      if (isEncoding(tab.encoding)) {
        parsed.encoding = tab.encoding
        parsed.bom = tab.encoding === 'utf8' && tab.bom === true
        parsed.mtime = typeof tab.mtime === 'number' ? tab.mtime : null
      }
      tabs.push(parsed)
    }
  }

  return {
    version: 1,
    drawerRoot: isRestorablePath(value.drawerRoot) ? value.drawerRoot : null,
    active: isRestorablePath(value.active) ? value.active : null,
    tabs,
    savedAt: typeof value.savedAt === 'number' ? value.savedAt : 0
  }
}

/**
 * The hand-picked encoding a restore may re-apply, or `null` when auto-detection
 * must win.
 *
 * Two things must hold: the record has to carry a lock at all, and the file's
 * stamp has to still match the one the lock was chosen on. A missing stamp on
 * either side is "cannot verify" — decoding a note somebody else rewrote under a
 * remembered label would turn it into mojibake, which is worse than forgetting
 * the choice (E30).
 */
export function restoredEncoding(
  tab: SessionTab,
  openedMtime: number | null
): { encoding: Encoding; bom: boolean } | null {
  if (!tab.encoding || tab.mtime == null) return null
  if (tab.mtime !== openedMtime) return null
  return { encoding: tab.encoding, bom: tab.bom === true }
}

export async function readSession(): Promise<SessionRecord | null> {
  return parseSession(await loadSessionFile())
}

/** Serializes writes so a debounced burst cannot land out of order. */
let writeQueue: Promise<void> = Promise.resolve()
/** Last record key actually written; skips redundant rewrites (e.g. at boot). */
let lastKey = ''

function recordKey(record: SessionRecord): string {
  return JSON.stringify({ drawerRoot: record.drawerRoot, active: record.active, tabs: record.tabs })
}

/**
 * Queues one atomic write. `savedAt` is excluded from the duplicate check so a
 * close-then-restart with the same tabs does not rewrite the file.
 */
export function queueSessionWrite(record: SessionRecord): Promise<void> {
  const key = recordKey(record)
  if (key === lastKey) return writeQueue
  lastKey = key
  writeQueue = writeQueue
    .then(() => saveSessionFile(JSON.stringify(record)))
    .then((ok) => {
      // A failed write must not poison the queue, but the key must be forgotten
      // so the next tab change retries instead of being treated as written.
      if (!ok) lastKey = ''
    })
    .catch(() => {
      lastKey = ''
    })
  return writeQueue
}

/** Resolves when every queued write has finished (used before quitting). */
export function flushSession(): Promise<void> {
  return writeQueue
}

/** Matches paths the way Windows does, for locating the recorded active tab. */
export function sameSessionPath(a: string, b: string): boolean {
  const normalize = (value: string) => value.replace(/\\/g, '/').toLowerCase()
  return normalize(a) === normalize(b)
}
