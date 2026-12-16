// MARK#EZVE.COM
export type EntryKind = 'dir' | 'file'

export interface DrawerEntry {
  /** Display name, e.g. `指南` or `note.md` */
  name: string
  /** Drawer-relative path with forward slashes, e.g. `指南/入门.md` */
  path: string
  kind: EntryKind
  /** Modification time in ms since epoch (files only) */
  mtime?: number
  children?: DrawerEntry[]
}

export interface DrawerInfo {
  /** Absolute drawer root. In demo mode this is a virtual URI. */
  root: string
  name: string
  entries: DrawerEntry[]
  /**
   * False when the app's own folders (`data/`, `attachments/`) could not be
   * created, so pasted attachments would fail. The drawer still reads fine;
   * the shell warns once instead of failing silently.
   */
  appDirsOk?: boolean
}

/** One entry in the drawer-local trash, newest first. */
export interface TrashItem {
  /** Opaque id accepted by restore/purge; never a path. */
  id: string
  name: string
  /** Original drawer-relative path; absent for pre-metadata entries. */
  originalRel?: string
  /** Deletion time in ms since epoch. */
  deletedAt?: number
  kind: 'file' | 'dir'
  size?: number
  /** True when the entry predates the metadata layout. */
  legacy: boolean
}

/** One Explorer integration's state, reported by the backend. */
export interface VerbStatus {
  registered: boolean
  pointsToCurrentExe: boolean
}

/** Windows Explorer integration state reported by the backend. */
export interface AssociationStatus {
  supported: boolean
  /** Preview verb + ProgID + "打开方式" entry. */
  preview: VerbStatus
  /** 「以源码模式打开」 right-click verb. */
  source: VerbStatus
}

/** Result of opening one file from the OS (single-file mode). */
export interface OpenFileInfo {
  /** Folder that becomes the tab's read/write base. */
  root: string
  /** File name relative to `root`. */
  rel: string
  /** Display name of the file. */
  name: string
  doc: DocPayload
}

export type Encoding =
  | 'utf8'
  | 'gbk'
  | 'gb18030'
  | 'big5'
  | 'shift_jis'
  | 'euc-jp'
  | 'euc-kr'
  | 'ansi'
export type Eol = 'lf' | 'crlf'

export interface DocPayload {
  content: string
  /**
   * Modification time in ms, or `null` when the OS could not report one.
   * `null` is a real state: the save path still checks for a conflict instead
   * of treating the tab as "never compared" (E40-2).
   */
  mtime: number | null
  /** Detected on-disk encoding */
  encoding: Encoding
  /** Detected on-disk line ending */
  eol: Eol
  /** UTF-8 BOM present (only meaningful for utf8) */
  bom: boolean
  /** Some bytes could not be decoded and became U+FFFD */
  lossy: boolean
}

/** Target format used when saving a document. */
export interface WriteOptions {
  encoding: Encoding
  eol: Eol
  bom: boolean
}

export interface WriteResult {
  /** `null` only if the OS refused to report the new stamp right after writing. */
  mtime: number | null
}

export interface SearchHit {
  path: string
  title: string
  snippet: string
  score: number
  /** `path` when the query matched the file name, `content` otherwise. */
  matchKind: 'path' | 'content'
  /** Character offset of the first match in the document. */
  offset: number
  /** Exact matched substring; empty when only the filename matched. */
  matchText: string
}

/** Drawer search result plus how it was produced. */
export interface SearchResponse {
  hits: SearchHit[]
  /** True when the index was unavailable and a slower file scan was used. */
  degraded: boolean
}

export interface ExportFile {
  /** Destination-relative path, forward slashes */
  path: string
  encoding: 'utf8' | 'base64'
  content: string
}

export interface SaveAttachmentResult {
  /** Path used in Markdown, e.g. `attachments/pasted-1.png` */
  path: string
  name: string
}

/** Read-only resource stored next to the executable (theme or template). */
export interface AssetFile {
  name: string
  /** App-relative path, e.g. `themes/Nord.css` */
  path: string
  content: string
}

export type ViewMode = 'wysiwyg' | 'source' | 'split'
export type HtmlExportMode = 'folder' | 'single'

/** One changed path reported by the file watcher, with what happened to it. */
export interface ChangedPath {
  path: string
  kind: 'modify' | 'create' | 'remove'
}
