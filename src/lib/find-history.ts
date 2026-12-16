// MARK#EZVE.COM
/**
 * Recently used find / replace terms.
 *
 * Two independent lists, because a query ("TODO") and a replacement ("DONE") are
 * not interchangeable. Entries are recorded only when a search or a replacement
 * actually runs — recording every keystroke would fill the list with prefixes
 * ("T", "TO", "TOD"). Pinned entries float to the top and survive 「清空」, which
 * is the only way "clear the history but keep this one" can work without a
 * second storage slot (ADR-066).
 *
 * Pure functions only: the settings store owns persistence, the find bar owns
 * the popover.
 */

export type FindHistoryField = 'query' | 'replacement'

export interface FindHistoryEntry {
  readonly text: string
  readonly pinned: boolean
}

export interface FindHistory {
  readonly query: readonly FindHistoryEntry[]
  readonly replacement: readonly FindHistoryEntry[]
}

/** Entries kept per field; the oldest unpinned term falls off the end. */
export const FIND_HISTORY_LIMIT = 20

/** Longest term remembered; a paragraph pasted into the box is not a keyword. */
export const FIND_HISTORY_TEXT_MAX = 200

export function emptyFindHistory(): FindHistory {
  return { query: [], replacement: [] }
}

/**
 * Pinned first, then recency, capped. Called after every mutation so the stored
 * order is also the displayed order — no second sort in the component.
 */
function grouped(entries: readonly FindHistoryEntry[]): FindHistoryEntry[] {
  const pinned = entries.filter((entry) => entry.pinned)
  const rest = entries.filter((entry) => !entry.pinned)
  return [...pinned, ...rest].slice(0, FIND_HISTORY_LIMIT)
}

function usable(text: string): string | null {
  if (!text.trim()) return null
  return text.slice(0, FIND_HISTORY_TEXT_MAX)
}

/** Validates the saved lists; rejects duplicates so a hand-edited file is safe. */
export function normalizeFindHistory(raw: unknown): FindHistory {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<FindHistory>
  return {
    query: normalizeList(source.query),
    replacement: normalizeList(source.replacement)
  }
}

function normalizeList(raw: unknown): FindHistoryEntry[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: FindHistoryEntry[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const item = entry as Partial<FindHistoryEntry>
    if (typeof item.text !== 'string') continue
    const text = usable(item.text)
    if (text === null || seen.has(text)) continue
    seen.add(text)
    out.push({ text, pinned: item.pinned === true })
  }
  return grouped(out)
}

/** Moves a term to the front (keeping its pin) after a search or replacement. */
export function rememberFindTerm(
  list: readonly FindHistoryEntry[],
  text: string
): readonly FindHistoryEntry[] {
  const value = usable(text)
  if (value === null) return list
  // Already the newest unpinned term: skip the settings write on every Enter.
  if (list[0]?.text === value && !list[0].pinned) return list
  const existing = list.find((entry) => entry.text === value)
  return grouped([
    { text: value, pinned: existing?.pinned ?? false },
    ...list.filter((entry) => entry.text !== value)
  ])
}

/** Adds a term the user typed into the history field by hand. */
export function addFindTerm(
  list: readonly FindHistoryEntry[],
  text: string
): readonly FindHistoryEntry[] {
  return rememberFindTerm(list, text)
}

/** Flips one entry's pin and re-groups, so pinned rows are always on top. */
export function toggleFindPin(
  list: readonly FindHistoryEntry[],
  text: string
): readonly FindHistoryEntry[] {
  return grouped(
    list.map((entry) => (entry.text === text ? { ...entry, pinned: !entry.pinned } : entry))
  )
}

export function removeFindTerm(
  list: readonly FindHistoryEntry[],
  text: string
): readonly FindHistoryEntry[] {
  return list.filter((entry) => entry.text !== text)
}

/** 「清空」 drops the recent terms and keeps the ones the user pinned. */
export function clearFindHistory(list: readonly FindHistoryEntry[]): readonly FindHistoryEntry[] {
  return list.filter((entry) => entry.pinned)
}

/** How many rows 「清空」 would actually remove; disables the button at zero. */
export function unpinnedFindCount(list: readonly FindHistoryEntry[]): number {
  return list.filter((entry) => !entry.pinned).length
}
