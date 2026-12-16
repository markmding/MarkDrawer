// MARK#EZVE.COM
/**
 * Encoding catalogue shared by the File menu, the status bar and the Settings
 * copy. Encoding names are technical identifiers and stay untranslated.
 */
import type { Encoding } from './types'

export interface EncodingOption {
  id: Encoding
  label: string
}

/** Auto-detected / re-openable encodings, Unicode first, then CJK. */
export const ENCODING_OPTIONS: EncodingOption[] = [
  { id: 'utf8', label: 'UTF-8' },
  { id: 'gbk', label: 'GBK' },
  { id: 'gb18030', label: 'GB18030' },
  { id: 'big5', label: 'Big5' },
  { id: 'shift_jis', label: 'Shift_JIS' },
  { id: 'euc-jp', label: 'EUC-JP' },
  { id: 'euc-kr', label: 'EUC-KR' },
  { id: 'ansi', label: 'ANSI (Windows-1252)' }
]

/** Save targets; UTF-8 also offers the BOM variant. */
export const CONVERT_OPTIONS: Array<EncodingOption & { bom: boolean }> = [
  { id: 'utf8', bom: false, label: 'UTF-8' },
  { id: 'utf8', bom: true, label: 'UTF-8 BOM' },
  ...ENCODING_OPTIONS.filter((option) => option.id !== 'utf8').map((option) => ({
    ...option,
    bom: false
  }))
]

/**
 * Targets offered by 「以编码打开」. Same list as the conversion menu since
 * 0.19.0: BOM belongs to the file, so "open as UTF-8 BOM" means "decode UTF-8
 * and write the BOM on the next save" — the only reading under which the entry
 * differs from plain UTF-8 at all (ADR-065).
 */
export const REOPEN_OPTIONS: Array<EncodingOption & { bom: boolean }> = CONVERT_OPTIONS

export function encodingLabel(encoding: Encoding, bom = false): string {
  const option = CONVERT_OPTIONS.find(
    (item) => item.id === encoding && item.bom === (encoding === 'utf8' ? bom : false)
  )
  return option?.label ?? encoding
}

/** Menu check helper: encoding plus the BOM flag for UTF-8. */
export function isCurrentEncoding(
  current: Encoding,
  currentBom: boolean,
  encoding: Encoding,
  bom = false
): boolean {
  if (current !== encoding) return false
  return encoding === 'utf8' ? currentBom === bom : !bom
}

/**
 * Narrows an untrusted value to a catalogue id.
 *
 * Used on `data/session.json`, which a user may edit by hand: an unknown label
 * must fall back to auto-detection rather than reach `read_doc_as`, where Rust
 * would reject the whole file open.
 */
export function isEncoding(value: unknown): value is Encoding {
  return (
    typeof value === 'string' && ENCODING_OPTIONS.some((option) => option.id === value)
  )
}
