// MARK#EZVE.COM
/**
 * File-type icons for the drawer sidebar.
 *
 * Source: Tabler Icons v3.56.0, outline set — MIT licensed, see
 * `LICENSE-tabler.txt` next to this file. Only the path data is vendored so the
 * app stays offline-capable and adds no runtime dependency; the markup is
 * copied verbatim (minus Tabler's bounding-box path) so a licence audit can
 * compare it against the published SVGs.
 *
 * All icons share Tabler's 24×24 viewBox and are drawn with
 * `stroke="currentColor"`, so they follow the theme and the selected row colour.
 */
import { extensionOf, isTextFile } from '../paths'

export type FileIconName =
  | 'markdown'
  | 'text'
  | 'code'
  | 'spreadsheet'
  | 'image'
  | 'audio'
  | 'video'
  | 'pdf'
  | 'word'
  | 'excel'
  | 'slides'
  | 'archive'
  | 'file'
  | 'folder'
  | 'folderOpen'

/** Inner path data, one entry per `<path d="…">`. */
export const FILE_ICON_PATHS: Record<FileIconName, string[]> = {
  markdown: [
    'M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10',
    'M7 15v-6l2 2l2 -2v6',
    'M14 13l2 2l2 -2m-2 2v-6'
  ],
  text: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2',
    'M9 9l1 0',
    'M9 13l6 0',
    'M9 17l6 0'
  ],
  code: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2',
    'M10 13l-1 2l1 2',
    'M14 13l1 2l-1 2'
  ],
  spreadsheet: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2',
    'M8 11h8v7h-8l0 -7',
    'M8 15h8',
    'M11 11v7'
  ],
  image: [
    'M15 8h.01',
    'M3 6a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v12a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3v-12',
    'M3 16l5 -5c.928 -.893 2.072 -.893 3 0l5 5',
    'M14 14l1 -1c.928 -.893 2.072 -.893 3 0l3 3'
  ],
  audio: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2',
    'M10 16a1 1 0 1 0 2 0a1 1 0 1 0 -2 0',
    'M12 16l0 -5l2 1'
  ],
  video: [
    'M4 6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2l0 -12',
    'M8 4l0 16',
    'M16 4l0 16',
    'M4 8l4 0',
    'M4 16l4 0',
    'M4 12l16 0',
    'M16 8l4 0',
    'M16 16l4 0'
  ],
  pdf: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M5 12v-7a2 2 0 0 1 2 -2h7l5 5v4',
    'M5 18h1.5a1.5 1.5 0 0 0 0 -3h-1.5v6',
    'M17 18h2',
    'M20 15h-3v6',
    'M11 15v6h1a2 2 0 0 0 2 -2v-2a2 2 0 0 0 -2 -2h-1'
  ],
  word: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M5 12v-7a2 2 0 0 1 2 -2h7l5 5v4',
    'M2 15v6h1a2 2 0 0 0 2 -2v-2a2 2 0 0 0 -2 -2h-1',
    'M17 16.5a1.5 1.5 0 0 0 -3 0v3a1.5 1.5 0 0 0 3 0',
    'M9.5 15a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1 -3 0v-3a1.5 1.5 0 0 1 1.5 -1.5',
    'M19.5 15l3 6',
    'M19.5 21l3 -6'
  ],
  excel: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M5 12v-7a2 2 0 0 1 2 -2h7l5 5v4',
    'M4 15l4 6',
    'M4 21l4 -6',
    'M17 20.25c0 .414 .336 .75 .75 .75h1.25a1 1 0 0 0 1 -1v-1a1 1 0 0 0 -1 -1h-1a1 1 0 0 1 -1 -1v-1a1 1 0 0 1 1 -1h1.25a.75 .75 0 0 1 .75 .75',
    'M11 15v6h3'
  ],
  slides: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M5 18h1.5a1.5 1.5 0 0 0 0 -3h-1.5v6',
    'M11 18h1.5a1.5 1.5 0 0 0 0 -3h-1.5v6',
    'M16.5 15h3',
    'M18 15v6',
    'M5 12v-7a2 2 0 0 1 2 -2h7l5 5v4'
  ],
  archive: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M5 12v-7a2 2 0 0 1 2 -2h7l5 5v4',
    'M16 18h1.5a1.5 1.5 0 0 0 0 -3h-1.5v6',
    'M12 15v6',
    'M5 15h3l-3 6h3'
  ],
  file: [
    'M14 3v4a1 1 0 0 0 1 1h4',
    'M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2'
  ],
  folder: [
    'M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2'
  ],
  folderOpen: [
    'M5 19l2.757 -7.351a1 1 0 0 1 .936 -.649h12.307a1 1 0 0 1 .986 1.164l-.996 5.211a2 2 0 0 1 -1.964 1.625h-14.026a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2h4l3 3h7a2 2 0 0 1 2 2v2'
  ]
}

const IMAGE = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tif', 'tiff',
  'avif', 'heic', 'heif', 'svg'
])
const AUDIO = new Set(['mp3', 'wav', 'flac', 'ogg', 'oga', 'm4a', 'aac', 'opus', 'wma', 'aiff'])
const VIDEO = new Set(['mp4', 'mkv', 'mov', 'webm', 'avi', 'wmv', 'flv', 'm4v', 'mpg', 'mpeg'])
const ARCHIVE = new Set(['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'lz4'])
const PROSE_FILENAMES = new Set([
  'readme', 'license', 'licence', 'changelog', 'notice', 'authors', 'copying', 'todo'
])
const WORD = new Set(['doc', 'docx', 'rtf', 'odt'])
const EXCEL = new Set(['xls', 'xlsx', 'ods'])
const SLIDES = new Set(['ppt', 'pptx', 'odp'])

/**
 * Picks an icon from the file extension. Anything the source editor can open
 * but no group above claims is treated as code (json, yaml, toml, css, html…),
 * which keeps configuration files visually distinct from prose.
 */
export function fileIconName(name: string): FileIconName {
  const ext = extensionOf(name)
  if (/^(md|markdown|mdx)$/.test(ext)) return 'markdown'
  if (ext === 'csv' || ext === 'tsv') return 'spreadsheet'
  if (IMAGE.has(ext)) return 'image'
  if (AUDIO.has(ext)) return 'audio'
  if (VIDEO.has(ext)) return 'video'
  if (ext === 'pdf') return 'pdf'
  if (WORD.has(ext)) return 'word'
  if (EXCEL.has(ext)) return 'excel'
  if (SLIDES.has(ext)) return 'slides'
  if (ARCHIVE.has(ext)) return 'archive'
  if (ext === 'txt' || ext === 'text' || ext === 'log') return 'text'
  // `README`, `LICENSE`… are prose, even though the source editor can open them.
  if (PROSE_FILENAMES.has(name.toLowerCase())) return 'text'
  if (isTextFile(name)) return 'code'
  return 'file'
}
