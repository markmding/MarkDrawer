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
 * - Bare URLs that are already the target of a `[text](url)` link or an image
 *   `![alt](url)` are not wrapped a second time.
 * - `<url>` autolinks widen to `[url](url)` as well, since the serializer writes
 *   every link in that form; a file written by hand or by an older version may
 *   still contain the shorthand.
 * - `convertLinksToUrls` only unwraps `[url](url)` where the link text equals
 *   the target; a titled link like `[Google](https://google.com)` is kept.
 */

/** A bare URL: http(s) or a `www.` host followed by non-whitespace chars. */
const BARE_URL = /(?:https?:\/\/|www\.)[^\s<>()\[\]`"'|]+/g

/** `<url>` autolink — link syntax a note may already carry. */
const AUTOLINK_URL = /<(https?:\/\/[^\s<>]+)>/g

/** An existing `[text](target)` / `![alt](target)` construct. */
const LINK_CONSTRUCT = /!?\[[^\]]*\]\([^)]*\)/g

/**
 * A raw HTML tag. The name must be followed by whitespace, `/` or `>`, so an
 * autolink such as `<https://example.com>` (a colon right after the name) is
 * not mistaken for one.
 */
const HTML_TAG = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g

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

/** Collects the character ranges matched by a global regex. */
function rangesOf(text: string, re: RegExp): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  re.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    ranges.push([m.index, m.index + m[0].length])
    // Zero-length matches would loop forever on a pathological pattern.
    if (m[0].length === 0) re.lastIndex += 1
  }
  return ranges
}

/** Links, images and raw HTML tags: URLs inside them are not prose. */
function protectedRanges(text: string): Array<[number, number]> {
  return [...rangesOf(text, LINK_CONSTRUCT), ...rangesOf(text, HTML_TAG)]
}

function inside(ranges: Array<[number, number]>, offset: number): boolean {
  return ranges.some(([from, to]) => offset >= from && offset < to)
}

/**
 * Wraps every bare URL in prose as `[url](url)`, and widens `<url>` autolinks to
 * the same form.
 *
 * Code segments pass through. URLs that already sit inside a link or an image
 * are skipped so we never double-wrap; a URL directly after `<` is raw HTML, not
 * prose.
 */
export function convertUrlsToLinks(text: string): string {
  return splitSegments(text)
    .map((seg) => {
      if (seg.code) return seg.value
      const before = protectedRanges(seg.value)
      const widened = seg.value.replace(
        AUTOLINK_URL,
        (whole, url: string, offset: number) =>
          // An autolink inside a link label would nest two constructs.
          inside(before, offset) ? whole : `[${url}](${url})`
      )
      // Recompute after widening: the new `[url](url)` forms are already links,
      // so the bare-URL pass below must leave their targets alone.
      const ranges = protectedRanges(widened)
      BARE_URL.lastIndex = 0
      return widened.replace(BARE_URL, (match, offset: number, source: string) => {
        if (inside(ranges, offset)) return match
        if (source[offset - 1] === '<') return match
        // Drop trailing Western and CJK sentence punctuation so `url.` and
        // `url。` both become links with the punctuation left outside.
        const trimmed = match.replace(/[.,;:!?。，；：！？、]+$/, '')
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
