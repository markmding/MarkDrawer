// MARK#EZVE.COM

/**
 * Keeps the Markdown source clean of WYSIWYG artefacts and preserves the
 * document's blank-line density across a 预览 ↔ 源码 round-trip.
 *
 * The editor serializes its document to Markdown on every change. Older builds
 * wrote empty paragraphs as `<br />` (a Milkdown placeholder), which polluted
 * `.md` files with HTML. The serializer patch in `editor/serializer.ts` stops
 * that at the source; this pass cleans documents saved by older builds and
 * reports anything else that looks editor-generated so a new path cannot slip
 * through unnoticed.
 *
 * The remark AST has no concept of "several blank lines": a run of them
 * collapses to a single paragraph gap, so a CRLF / multi-blank document opened
 * in 预览 comes back with its blank lines eaten. `preserveBlankLines` re-expands
 * the serialized output to match the original blank-line runs, so switching to
 * 源码 and saving does not silently reflow the document.
 */

/** A block that only holds the empty-paragraph placeholder. */
const PLACEHOLDER_LINE = /^[ \t]*<br\s*\/?>[ \t]*\r?$/i

/** Wrappers a WYSIWYG editor might emit around ordinary text. */
const EDITOR_WRAPPER = /^[ \t]*<\/?(?:p|div|span|section|article)\b/i

export interface NormalizedMarkdown {
  markdown: string
  /** Human-readable `line: text` entries for unexpected editor HTML. */
  warnings: string[]
}

interface Gap {
  /** The block text (one or more content lines). */
  block: string
  /** Number of blank lines that *followed* this block in the source. */
  trailing: number
}

/**
 * Splits `text` into blocks separated by one-or-more blank lines and records,
 * for each block, how many blank lines followed it in the original. The last
 * block's trailing count is the run of trailing newlines at EOF.
 */
function gapsOf(text: string): Gap[] {
  const lines = text.split('\n')
  const gaps: Gap[] = []
  let i = 0
  while (i < lines.length) {
    // A block starts at a non-empty line.
    if (lines[i].trim() === '') {
      i++
      continue
    }
    // Consume the block: consecutive non-empty lines.
    let blockEnd = i
    while (blockEnd < lines.length && lines[blockEnd].trim() !== '') blockEnd++
    const block = lines.slice(i, blockEnd).join('\n')
    // Consume the blank run after the block.
    let blankEnd = blockEnd
    while (blankEnd < lines.length && lines[blankEnd].trim() === '') blankEnd++
    const trailing = blankEnd - blockEnd
    gaps.push({ block, trailing })
    i = blankEnd
  }
  return gaps
}

/**
 * Re-expands the blank-line runs of `serialized` to match the runs in
 * `original`.
 *
 * The remark AST turns a run of N blank lines between two blocks into exactly
 * one blank line, so `a\n\n\n\nb` becomes `a\n\nb` after a 预览 round-trip. We
 * walk the blocks of `serialized` in order and, for each gap, emit as many
 * blank lines as the corresponding gap had in `original`. When the block count
 * disagrees (the editor added or removed a block) the lock-step is unsafe and
 * we return `serialized` untouched.
 */
export function preserveBlankLines(serialized: string, original: string): string {
  if (original === '') return serialized
  const sGaps = gapsOf(serialized)
  const oGaps = gapsOf(original)
  if (sGaps.length !== oGaps.length) return serialized

  // Build the result block by block. The separator between block i and i+1 is
  // a run of `oGaps[i].trailing` blank lines, i.e. `trailing + 1` newlines
  // (each blank line contributes one newline, plus the one ending the block).
  // The very end of the document mirrors the original's trailing newlines.
  const blocks = sGaps.map((gap) => gap.block)
  let result = blocks[0]
  for (let i = 0; i < blocks.length - 1; i++) {
    const newlines = oGaps[i].trailing + 1
    result += '\n'.repeat(newlines) + blocks[i + 1]
  }
  const lastOriginal = oGaps[oGaps.length - 1]
  // The original document ends with `lastOriginal.trailing` newlines after its
  // final block; the serialized one ends with a single newline.
  const tailNewlines = lastOriginal.trailing
  result += '\n'.repeat(tailNewlines)
  return result
}

export function normalizeEditorMarkdown(markdown: string): NormalizedMarkdown {
  const warnings: string[] = []

  if (markdown.includes('<')) {
    const lines = markdown.split('\n')
    const kept: string[] = []
    let changed = false
    lines.forEach((line, index) => {
      if (PLACEHOLDER_LINE.test(line)) {
        changed = true
        return
      }
      if (EDITOR_WRAPPER.test(line)) warnings.push(`${index + 1}: ${line.trim()}`)
      kept.push(line)
    })
    if (changed) markdown = kept.join('\n')
  }

  if (warnings.length > 0 && import.meta.env.DEV) {
    console.warn(
      '[mark-drawer] 编辑器在 Markdown 源码中产生了 HTML，请检查序列化：',
      warnings.slice(0, 10)
    )
  }

  return { markdown, warnings }
}

/**
 * Wraps `normalizeEditorMarkdown` for the rich-editor round-trip: clean the
 * serialized Markdown, then restore the original document's blank-line density
 * so a 预览 ↔ 源码 switch does not collapse multi-blank runs or convert EOLs.
 */
export function normalizeForRoundTrip(
  serialized: string,
  original: string
): NormalizedMarkdown {
  const cleaned = normalizeEditorMarkdown(serialized)
  const markdown = preserveBlankLines(cleaned.markdown, original)
  return { markdown, warnings: cleaned.warnings }
}
