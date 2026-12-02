// MARK#EZVE.COM

/**
 * Manual URL <-> Markdown-link conversion for the 编辑 menu.
 *
 * Pure functions operating on raw document text (YAML front matter included),
 * so they work in the source view, the split mirror and plain-text tabs as
 * well as the rich editor. The caller writes the result back via
 * `tabs.update`.
 *
 * Safety:
 * - Fenced code blocks and inline code spans are never modified.
 * - Bare URLs that are already the target of a `[text](url)` link, an image
 *   `![alt](url)`, or a `<url>` autolink are not re-wrapped.
 * - `convertLinksToUrls` only unwraps `[url](url)` where the link text equals
 *   the target; a titled link like `[Google](https://google.com)` is kept.
 */

/** A bare URL: http(s) or a `www.` host followed by non-whitespace chars. */
const BARE_URL = /(?:https?:\/\/|www\.)[^\s<>()\[\]`"'|]+/g

/** `[url](url)` links whose text equals the target, and `[url](url "title")`. */
const SAME_TEXT_LINK = /\[((?:https?:\/\/|www\.)[^\s\]]+)\]\(\s*(?:https?:\/\/[^\s)]+|www\.[^\s)]+)\s*\)/g

/** Fenced code block or an inline code span. */
const CODE_SEGMENT = /(`{3,}[\s\S]*?`{3,})|(`[^`\n]*`)/g

interface Segment {
  code: boolean
  value: string
}

function splitSegments(text: string): Segment[] {
  const segments: Segment[] = []
  const re = CODE_SEGMENT
  re.lastIndex = 0
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) segments.push({ code: false, value: text.slice(last, m.index) })
    segments.push({ code: true, value: m[0] })
    last = m.index + m[0].length
  }
  if (last < text.length) segments.push({ code: false, value: text.slice(last) })
  return segments
}

/**
 * Wraps every bare URL in prose as `[url](url)`.
 *
 * Code segments pass through. A URL whose immediately-preceding character is
 * `]` (already a link target), `<` (an autolink), or `` ` `` (inline code) is
 * skipped so we never double-wrap.
 */
export function convertUrlsToLinks(text: string): string {
  return splitSegments(text)
    .map((seg) => {
      if (seg.code) return seg.value
      BARE_URL.lastIndex = 0
      return seg.value.replace(BARE_URL, (match, offset, source) => {
        const before = source[offset - 1]
        if (before === ']' || before === '<' || before === '`') return match
        // Drop trailing sentence punctuation so `url.` -> `[url](url).`
        const trimmed = match.replace(/[.,;:!?]+$/, '')
        const suffix = match.slice(trimmed.length)
        return `[${trimmed}](${trimmed})${suffix}`
      })
    })
    .join('')
}

/**
 * Unwraps `[url](url)` links back to the bare `url`. Links whose visible text
 * differs from the target are left untouched (their title is meaningful).
 */
export function convertLinksToUrls(text: string): string {
  SAME_TEXT_LINK.lastIndex = 0
  return text.replace(SAME_TEXT_LINK, (_full, url) => url)
}
