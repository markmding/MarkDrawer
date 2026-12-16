// MARK#EZVE.COM

/**
 * Whole-document text operations for the 编辑 menu: line ops, case conversion,
 * selection ops and utilities. Pure, so the caller writes the result back via
 * `tabs.update` and marks the tab dirty.
 *
 * Line/case operations act on the active tab's content plus the caret/selection
 * reported by the active editor. Line operations require a caret and are
 * disabled in the menu when none is available; case operations act on the
 * selected range, or on the caret's line when the selection is collapsed.
 * Whole-document operations (whitespace / URL / line order) are explicit and
 * labelled as such in the menu.
 */

export interface OpRange {
  from: number
  to: number
}

/** Splits into lines keeping a stable join; used by every line op. */
function lines(text: string): string[] {
  return text.split('\n')
}

function join(lines: string[]): string {
  return lines.join('\n')
}

/** Index of the line that contains character position `pos`. */
function lineIndexOf(text: string, pos: number): number {
  const upTo = pos <= text.length ? text.slice(0, pos) : text
  const count = upTo.split('\n').length - 1
  return Math.max(0, Math.min(count, lines(text).length - 1))
}

// ---- Line operations --------------------------------------------------------

/** Delete the single line that contains `pos`. */
export function deleteLine(text: string, pos: number): string {
  const all = lines(text)
  const i = lineIndexOf(text, pos)
  all.splice(i, 1)
  return join(all)
}

/** Move the line containing `pos` one line up (no-op at the top). */
export function moveLineUp(text: string, pos: number): string {
  const all = lines(text)
  const i = lineIndexOf(text, pos)
  if (i === 0) return text
  ;[all[i - 1], all[i]] = [all[i], all[i - 1]]
  return join(all)
}

/** Move the line containing `pos` one line down (no-op at the bottom). */
export function moveLineDown(text: string, pos: number): string {
  const all = lines(text)
  const i = lineIndexOf(text, pos)
  if (i >= all.length - 1) return text
  ;[all[i], all[i + 1]] = [all[i + 1], all[i]]
  return join(all)
}

/** Duplicate the line containing `pos`, inserting the copy below it. */
export function copyLine(text: string, pos: number): string {
  const all = lines(text)
  const i = lineIndexOf(text, pos)
  all.splice(i + 1, 0, all[i])
  return join(all)
}

/** Insert a blank line above the line containing `pos`. */
export function insertLineAbove(text: string, pos: number): string {
  const all = lines(text)
  const i = lineIndexOf(text, pos)
  all.splice(i, 0, '')
  return join(all)
}

/** Insert a blank line below the line containing `pos`. */
export function insertLineBelow(text: string, pos: number): string {
  const all = lines(text)
  const i = lineIndexOf(text, pos)
  all.splice(i + 1, 0, '')
  return join(all)
}

/** Remove all trailing spaces/tabs from every line. */
export function trimTrailingWhitespace(text: string): string {
  return lines(text)
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
}

/** Collapse three or more consecutive blank lines into a single blank line. */
export function collapseBlankLines(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n')
}

/** Reverse the order of all lines. */
export function reverseLines(text: string): string {
  return lines(text).reverse().join('\n')
}

/**
 * Character range of the line containing `pos`, excluding the trailing newline.
 * Used by case operations when the selection is collapsed: they act on the
 * caret's line instead of silently rewriting the whole document.
 */
export function lineRangeAt(text: string, pos: number): OpRange {
  const at = Math.max(0, Math.min(pos, text.length))
  const from = text.lastIndexOf('\n', Math.max(0, at - 1)) + 1
  const newline = text.indexOf('\n', at)
  return { from, to: newline < 0 ? text.length : newline }
}

// ---- Case operations (apply to the selected range, or the caret's line) ---

function sliceForRange(text: string, range: OpRange | null): { before: string; mid: string; after: string } {
  if (!range) return { before: '', mid: text, after: '' }
  return { before: text.slice(0, range.from), mid: text.slice(range.from, range.to), after: text.slice(range.to) }
}

function caseOp(text: string, range: OpRange | null, fn: (s: string) => string): string {
  const { before, mid, after } = sliceForRange(text, range)
  return before + fn(mid) + after
}

export function toUpperCase(text: string, range: OpRange | null): string {
  return caseOp(text, range, (s) => s.toUpperCase())
}

export function toLowerCase(text: string, range: OpRange | null): string {
  return caseOp(text, range, (s) => s.toLowerCase())
}

/** Capitalise the first character of every word. */
export function toTitleCase(text: string, range: OpRange | null): string {
  return caseOp(text, range, (s) => s.replace(/(^|\s)\S/g, (c) => c.toUpperCase()))
}

/** Swap the case of every letter. */
export function swapCase(text: string, range: OpRange | null): string {
  return caseOp(text, range, (s) =>
    s.replace(/[a-zA-Z]/g, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()))
  )
}

// ---- Selection operations ---------------------------------------------------

/** Invert the selection: select every character not currently selected. */
export function invertSelection(text: string, range: OpRange): OpRange[] {
  const from = range.from
  const to = range.to
  if (from === 0 && to === text.length) return []
  const out: OpRange[] = []
  if (from > 0) out.push({ from: 0, to: from })
  if (to < text.length) out.push({ from: to, to: text.length })
  return out
}

/** Remove the selected range (whole document when no range is passed). */
export function deleteSelection(text: string, range: OpRange | null): string {
  if (!range) return ''
  return text.slice(0, range.from) + text.slice(range.to)
}
