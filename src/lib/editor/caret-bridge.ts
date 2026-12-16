// MARK#EZVE.COM
//
// Hand-off between the two editing surfaces.
//
// 预览 (ProseMirror) and 源码 (CodeMirror) keep separate documents, so a mode
// switch cannot hand a live selection from one to the other. Each surface
// instead reports two Markdown character offsets before it is hidden: the caret
// range and the offset of the block at the top of its viewport. The receiving
// surface consumes the hint once it is on screen. The hint is consumed
// immediately so a later tab switch does not replay an old position.
//
// Offsets are characters into `Tab.content` (YAML front matter included), which
// is exactly the CodeMirror document and the Markdown the rich editor was built
// from. Source offsets therefore transfer verbatim; the reverse direction would
// need a Markdown parser, so the rich surface lands on the block that contains
// the same line (block-level, see ADR-025 and ADR-081).
import type { Node as ProseNode } from '@milkdown/kit/prose/model'

export interface CaretRange {
  /** Start offset, characters into the Markdown text. */
  from: number
  /** End offset; equals `from` for a collapsed caret. */
  to: number
}

/**
 * Everything one surface tells the other when it is hidden.
 *
 * `caret` is where the editing position was; `anchor` is the block that was at
 * the top of the viewport, which is how a reading position survives the switch
 * even when the user never moved the caret (ADR-081). Either field may be
 * `null`: an anchor is skipped when the viewport could not be measured, and a
 * caret is skipped when the surface had nothing usable to report. A hint with
 * both fields empty is never stored.
 */
export interface Handoff {
  caret: CaretRange | null
  anchor: number | null
}

const hints = new Map<string, Handoff>()

/** Records the position of a surface that is about to be hidden. */
export function rememberHandoff(id: string, handoff: Handoff): void {
  const caret = handoff.caret
    ? {
        from: Math.max(0, handoff.caret.from),
        to: Math.max(0, handoff.caret.to)
      }
    : null
  if (caret && caret.to < caret.from) caret.to = caret.from
  const anchor =
    handoff.anchor != null && Number.isFinite(handoff.anchor) && handoff.anchor >= 0
      ? Math.floor(handoff.anchor)
      : null
  if (!caret && anchor === null) {
    hints.delete(id)
    return
  }
  hints.set(id, { caret, anchor })
}

/** Consumes the pending hint; the caller applies it and nobody sees it twice. */
export function takeHandoff(id: string): Handoff | null {
  const hint = hints.get(id)
  if (!hint) return null
  hints.delete(id)
  return hint
}

/** Drops a hint when its tab is gone, so a reopened path starts clean. */
export function forgetHandoff(id: string): void {
  hints.delete(id)
}

/** Leading block markers and inline syntax a Markdown line may carry. */
const BLOCK_PREFIX = /^(?:>[ \t]*)*(?:(?:#{1,6}|[-*+]|\d+[.)])[ \t]+)?(?:\[[ xX~]\][ \t]+)?/
const LINK_TARGET = /\[([^\]]*)\]\([^)]*\)/g
const INLINE_MARKERS = /[*_`~]/g

/**
 * The plain text a rendered block shows for one Markdown line: block markers,
 * link targets and inline emphasis markers removed. Used only to locate the
 * block that holds the source caret, so it does not have to be exact.
 */
export function plainLineText(line: string): string {
  let text = line.replace(/\r$/, '').replace(/^\s+/, '')
  text = text.replace(/^(?:>[ \t]*)+/, '')
  text = text.replace(/^(?:#{1,6}|[-*+]|\d+[.)])[ \t]+/, '')
  text = text.replace(/^\[[ xX~]\][ \t]*/, '')
  text = text.replace(LINK_TARGET, '$1')
  text = text.replace(INLINE_MARKERS, '')
  return text.trim()
}

/**
 * Loose comparison key: the visible characters of a block or a Markdown line
 * with whitespace and Markdown punctuation dropped. A table row (`| 列 A |`) and
 * its rendered cells (`列 A列 B`) do not share a substring, but they do share
 * this key, so the block lookup survives block syntax that the visible text
 * does not keep.
 */
function matchKey(text: string): string {
  return text.replace(/[\s|*_`~#>+\-()[\]!:\\]/g, '')
}

/** Counts earlier lines whose plain text equals `text`. */
function occurrenceBefore(markdown: string, text: string, before: number): number {
  let count = 0
  let index = 0
  while (index < before) {
    let end = markdown.indexOf('\n', index)
    if (end < 0 || end > before) end = before
    if (plainLineText(markdown.slice(index, end)) === text) count += 1
    index = end + 1
  }
  return count
}

/**
 * Top-level ProseMirror position of the block that corresponds to a Markdown
 * character offset.
 *
 * The line at `offset` is reduced to its visible text and matched against the
 * top-level blocks in document order. Repeated lines are disambiguated by
 * counting how many identical lines came before, so a table of contents with
 * 20 "简介" links still lands on the right block. A second pass compares
 * punctuation-free keys, which covers table rows and inline markup. Blank or
 * otherwise unmatchable lines fall back to the closest earlier line, then to
 * the document start.
 */
export function blockPositionForOffset(
  doc: ProseNode,
  markdown: string,
  offset: number
): number {
  const length = markdown.length
  let start = Math.min(Math.max(0, offset), length)
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const lineStart = markdown.lastIndexOf('\n', Math.max(0, start - 1)) + 1
    let lineEnd = markdown.indexOf('\n', start)
    if (lineEnd < 0) lineEnd = length
    const text = plainLineText(markdown.slice(lineStart, lineEnd))
    if (matchKey(text).length >= 2) {
      const wanted = occurrenceBefore(markdown, text, lineStart)
      const key = matchKey(text)
      let seen = 0
      let found: number | null = null
      doc.forEach((node, pos) => {
        if (found != null) return
        const block = node.textContent
        const matches = block.includes(text) || matchKey(block).includes(key)
        if (!matches) return
        if (seen === wanted) found = pos
        seen += 1
      })
      if (found != null) return found
      // A block can show the same text twice (a loose list); the first
      // occurrence is close enough for a block-level fallback.
      doc.forEach((node, pos) => {
        if (found != null) return
        const block = node.textContent
        if (block.includes(text) || matchKey(block).includes(key)) found = pos
      })
      if (found != null) return found
    }
    if (lineStart === 0) break
    start = lineStart - 1
  }
  return 0
}
