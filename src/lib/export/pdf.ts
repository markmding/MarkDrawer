// MARK#EZVE.COM
import {
  bandInsets,
  bandSidesOf,
  BAND_EDGE_MIN_PX,
  BAND_FONT_PT,
  BAND_LINE_HEIGHT,
  BAND_OFFSET_RATIO,
  DEFAULT_BANDS,
  DEFAULT_PAPER,
  fillBandText,
  mmToPx,
  ptToPx,
  pagePixels,
  pageMillimetres,
  type BandInsets,
  type BandVars,
  type PaperId,
  type PrintBand,
  type PrintBands,
  type PrintGeometry,
  type PrintMargins
} from '../print/paper'

/**
 * The pages a job prints.
 *
 * `all` needs no list, and every other choice — odd pages, even pages, a typed
 * `1-3, 7` — is a set of page numbers with holes in it, which `from`/`to` could
 * not describe (ADR-067).
 */
export type PageRange = { mode: 'all' } | { mode: 'pages'; pages: readonly number[] }

/** Page selection plus the geometry the pages are laid out for. */
export interface PrintPageOptions {
  /** Number printed on the first sheet of this job when `renumber` is on. */
  pageStart: number
  range: PageRange
  /**
   * True numbers the sheets consecutively from `pageStart`, which is what every
   * caller before 0.20.0 got and therefore the default. False keeps each sheet's
   * own document page number — the only truthful numbering for an odd-pages job,
   * which would otherwise print 1, 2, 3 instead of 1, 3, 5 (ADR-067).
   */
  renumber?: boolean
  geometry: PrintGeometry
  /** Which palette half the pages are printed with. */
  printTheme: 'light' | 'dark'
  /**
   * Header and footer text. Omitted keeps the 0.16.0 output: nothing above the
   * text, the sheet number centred below it.
   */
  bands?: PrintBands
  /** Values for `{title}` and `{date}`; the page numbers are filled per sheet. */
  bandContext?: Pick<BandVars, 'title' | 'date'>
}

export interface PaginatedDocument {
  total: number
  /** inner HTML of each content page */
  pages: string[]
  /** styles collected from the exported document */
  styles: string
  /**
   * Labels of top-level blocks taller than one page that could not be split.
   * Their content is clipped by the fixed-height print page, so the UI warns
   * instead of dropping it silently.
   */
  oversized: string[]
}

/** A ready-to-print document, shared by the iframe and the print-root paths. */
export interface PrintDocument {
  /** Standalone document; the browser demo prints this through an iframe. */
  html: string
  /** Print pages only (the `<body>` content). */
  body: string
  /** Styles collected from the exported document. */
  styles: string
  /** Page-box rules; identical for the standalone document and the app root. */
  printCss: string
  /** Palette half the pages were rendered with. */
  printTheme: 'light' | 'dark'
  printed: number
  total: number
  oversized: string[]
}

/**
 * Upper bound on any single "wait until the browser has loaded this" step.
 *
 * A remote image or popup page that never answers fires neither `load` nor
 * `error` (the OS keeps the connection attempt open for tens of seconds), and
 * the export dialog used to wait forever. Timing out is treated as "as loaded
 * as it is going to get": the worst case is a missing image in the PDF, never
 * a frozen modal.
 */
const LOAD_TIMEOUT_MS = 8000

/** Resolves when `work` settles or after `ms`, whichever comes first. */
function withLoadTimeout(work: Promise<unknown>, ms = LOAD_TIMEOUT_MS): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    void work.then(done, done)
  })
}

/** Printed typography and page box, read from the active theme's CSS vars. */
export interface PrintLayout {
  contentWidth: number
  contentHeight: number
  fontFamily: string
  fontSize: number
  lineHeight: number
  /** Page box in CSS pixels, already oriented. */
  page: { width: number; height: number }
  /** Page margins in CSS pixels. */
  margins: PrintMargins
  /** Extra retreat the bands took out of the content box, in CSS pixels. */
  insets: BandInsets
}

const FALLBACK_MARGINS: PrintMargins = {
  top: mmToPx(18),
  right: mmToPx(16),
  bottom: mmToPx(20),
  left: mmToPx(16)
}

const FALLBACK_LAYOUT: PrintLayout = (() => {
  const page = pagePixels('a4', false)
  return {
    contentWidth: page.width - FALLBACK_MARGINS.left - FALLBACK_MARGINS.right,
    contentHeight: page.height - FALLBACK_MARGINS.top - FALLBACK_MARGINS.bottom,
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
    fontSize: 14,
    lineHeight: 28,
    page,
    margins: FALLBACK_MARGINS,
    insets: { top: 0, bottom: 0 }
  }
})()

function measureLength(prop: string, fallback: string): number {
  const probe = document.createElement('div')
  probe.style.cssText =
    'position:absolute;left:-99999px;top:0;height:0;visibility:hidden;pointer-events:none;' +
    `width: var(${prop}, ${fallback});`
  document.body.appendChild(probe)
  const width = probe.getBoundingClientRect().width
  probe.remove()
  return width > 0 ? width : 0
}

/**
 * The theme's own page margins. Themes may set `--mk-print-margin-*`, so they
 * are measured instead of assumed; the print dialog's "use theme margins"
 * choice resolves to exactly these numbers.
 */
export function measurePrintMargins(): PrintMargins {
  if (typeof document === 'undefined') return { ...FALLBACK_MARGINS }
  const read = (prop: string, fallback: string, or: number): number =>
    measureLength(prop, fallback) || or
  return {
    top: read('--mk-print-margin-top', '18mm', FALLBACK_MARGINS.top),
    right: read('--mk-print-margin-right', '16mm', FALLBACK_MARGINS.right),
    bottom: read('--mk-print-margin-bottom', '20mm', FALLBACK_MARGINS.bottom),
    left: read('--mk-print-margin-left', '16mm', FALLBACK_MARGINS.left)
  }
}

/**
 * Measures the printable box for `geometry`, or for the theme default (A4
 * portrait with the theme's margins) when none is given.
 *
 * Measurement and printing must use the same font metrics and the same page
 * box, otherwise blocks land on the wrong page.
 */
export function measurePrintLayout(geometry?: PrintGeometry): PrintLayout {
  if (typeof document === 'undefined') return { ...FALLBACK_LAYOUT }

  const page = geometry
    ? pagePixels(geometry.paper, geometry.landscape)
    : pagePixels(DEFAULT_PAPER, false)
  const margins = geometry?.margins ?? measurePrintMargins()

  const probe = document.createElement('div')
  probe.style.cssText =
    'position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;white-space:nowrap;'
  probe.style.fontFamily = 'var(--mk-print-font, system-ui, sans-serif)'
  probe.style.fontSize = 'var(--mk-print-font-size, 10.5pt)'
  probe.style.lineHeight = 'var(--mk-print-line-height, 1.7)'
  probe.textContent = 'M'
  document.body.appendChild(probe)
  const computed = getComputedStyle(probe)
  let fontSize = Number.parseFloat(computed.fontSize) || FALLBACK_LAYOUT.fontSize
  let lineHeight = Number.parseFloat(computed.lineHeight) || fontSize * 1.7
  const fontFamily = computed.fontFamily || FALLBACK_LAYOUT.fontFamily
  probe.remove()

  // A requested body size wins over the palette, and the leading keeps its ratio:
  // 1.7 measured at 10.5 pt must still be 1.7 at 12 pt, or the page count in the
  // preview would not be the page count that prints.
  if (geometry?.fontSize) {
    const ratio = lineHeight / fontSize
    fontSize = ptToPx(geometry.fontSize)
    lineHeight = fontSize * ratio
  }

  const contentWidth = page.width - margins.left - margins.right
  // Bands eat into the margin; whatever they do not fit into comes out of the
  // text block, and the stylesheet pads the page by exactly the same amount.
  const insets = bandInsets(margins, geometry?.bandSides)
  const contentHeight = page.height - margins.top - margins.bottom - insets.top - insets.bottom
  if (contentWidth <= 0 || contentHeight <= 0) {
    return { ...FALLBACK_LAYOUT, page, margins, insets }
  }

  return { contentWidth, contentHeight, fontFamily, fontSize, lineHeight, page, margins, insets }
}

/**
 * Packs exported HTML into pages by measuring real layout in a hidden shadow
 * root. Blocks are atomic (a block taller than a page is split when possible,
 * otherwise clipped and reported), which keeps the result predictable for
 * typical notes.
 */
/** Blocks that can be grouped into a cloned wrapper when they overflow. */
const BLOCK_LEVEL = new Set([
  'P',
  'DIV',
  'SECTION',
  'ARTICLE',
  'BLOCKQUOTE',
  'UL',
  'OL',
  'PRE',
  'TABLE',
  'FIGURE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HR',
  'DL'
])

/** Human-readable label for the clip warning shown in the export dialog. */
function blockLabel(block: HTMLElement): string {
  const text = (block.textContent ?? '').replace(/\s+/g, ' ').trim()
  const tag = block.tagName.toLowerCase()
  if (!text) return tag
  return `${tag}: ${text.slice(0, 40)}${text.length > 40 ? '…' : ''}`
}

/**
 * Counts nodes a fragment added, so an overflowing append can be undone.
 * `appendChild(fragment)` moves every child out of the fragment.
 */
function appendTracked(target: Node, fragment: DocumentFragment): ChildNode[] {
  const before = target.childNodes.length
  target.appendChild(fragment)
  return Array.from(target.childNodes).slice(before) as ChildNode[]
}

/** Splits a `<pre>` into page-sized chunks without losing syntax spans. */
function splitPre(
  block: HTMLElement,
  probe: HTMLElement,
  maxHeight: number
): HTMLElement[] | null {
  const code = block.querySelector('code')
  if (!code) return null

  const textNodes: Text[] = []
  const starts: number[] = []
  let total = 0
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  while (node) {
    textNodes.push(node as Text)
    starts.push(total)
    total += (node.textContent ?? '').length
    node = walker.nextNode()
  }
  if (total === 0) return null

  const pointAt = (offset: number): { node: Text; offset: number } => {
    for (let i = textNodes.length - 1; i >= 0; i--) {
      if (offset >= starts[i]) {
        return {
          node: textNodes[i],
          offset: Math.min(offset - starts[i], textNodes[i].length)
        }
      }
    }
    return { node: textNodes[0], offset: 0 }
  }

  const slice = (from: number, to: number): DocumentFragment => {
    const range = document.createRange()
    const start = pointAt(from)
    const end = pointAt(to)
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset)
    return range.cloneContents()
  }

  // Line starts: offset 0, then the offset just after every newline.
  const lineStarts = [0]
  let offset = 0
  for (const text of textNodes) {
    const value = text.textContent ?? ''
    for (let i = 0; i < value.length; i++) {
      offset += 1
      if (value[i] === '\n') lineStarts.push(offset)
    }
  }

  const makeShell = (): { pre: HTMLElement; code: HTMLElement } => {
    const pre = block.cloneNode(false) as HTMLElement
    const codeShell = code.cloneNode(false) as HTMLElement
    pre.appendChild(codeShell)
    return { pre, code: codeShell }
  }

  const chunks: HTMLElement[] = []
  let current = makeShell()
  let hasLine = false

  for (let line = 0; line < lineStarts.length; line++) {
    const start = lineStarts[line]
    const end = line + 1 < lineStarts.length ? lineStarts[line + 1] - 1 : total
    const separator = hasLine ? document.createTextNode('\n') : null
    if (separator) current.code.appendChild(separator)
    const added = appendTracked(current.code, slice(start, Math.max(start, end)))

    if (probe.replaceChildren(current.pre), probe.scrollHeight > maxHeight) {
      if (hasLine) {
        // Undo the line and start a fresh chunk with it.
        if (separator) current.code.removeChild(separator)
        for (const child of added) current.code.removeChild(child)
        chunks.push(current.pre)
        current = makeShell()
        hasLine = false
        // Re-add the same line as the first line of the new chunk.
        const retry = appendTracked(current.code, slice(start, Math.max(start, end)))
        void retry
        hasLine = true
      } else {
        // A single line is taller than a page; keep it and let the warning fire.
        hasLine = true
        chunks.push(current.pre)
        current = makeShell()
        hasLine = false
      }
    } else {
      hasLine = true
    }
  }
  if (hasLine) chunks.push(current.pre)
  return chunks.length > 1 ? chunks : null
}

/** Splits a table by body rows, repeating the header on every page. */
function splitTable(
  block: HTMLElement,
  probe: HTMLElement,
  maxHeight: number
): HTMLElement[] | null {
  const table = block as HTMLTableElement
  const headRows = Array.from(table.tHead?.rows ?? [])
  const bodyRows = Array.from(table.tBodies).flatMap((body) => Array.from(body.rows))
  if (bodyRows.length < 2) return null

  const makeShell = (): { shell: HTMLTableElement; body: HTMLTableSectionElement } => {
    const shell = table.cloneNode(false) as HTMLTableElement
    for (const child of Array.from(table.children)) {
      if (child.tagName === 'COLGROUP' || child.tagName === 'CAPTION') {
        shell.appendChild(child.cloneNode(true))
      }
    }
    if (table.tHead && headRows.length > 0) {
      const head = table.tHead.cloneNode(false) as HTMLTableSectionElement
      for (const row of headRows) head.appendChild(row.cloneNode(true))
      shell.appendChild(head)
    }
    const body = (table.tBodies[0]?.cloneNode(false) as HTMLTableSectionElement | undefined) ??
      document.createElement('tbody')
    shell.appendChild(body)
    return { shell, body }
  }

  const chunks: HTMLElement[] = []
  let current = makeShell()
  let hasRow = false

  for (const row of bodyRows) {
    const added = appendTracked(current.body, (() => {
      const fragment = document.createDocumentFragment()
      fragment.appendChild(row.cloneNode(true))
      return fragment
    })())
    if (probe.replaceChildren(current.shell), probe.scrollHeight > maxHeight) {
      if (hasRow) {
        for (const child of added) current.body.removeChild(child)
        chunks.push(current.shell)
        current = makeShell()
        hasRow = false
        current.body.appendChild(row.cloneNode(true))
        hasRow = true
      } else {
        hasRow = true
        chunks.push(current.shell)
        current = makeShell()
        hasRow = false
      }
    } else {
      hasRow = true
    }
  }
  if (hasRow) chunks.push(current.shell)
  return chunks.length > 1 ? chunks : null
}

/** Splits an ordered/unordered list by items, keeping `ol` numbering intact. */
function splitList(
  block: HTMLElement,
  probe: HTMLElement,
  maxHeight: number
): HTMLElement[] | null {
  const items = Array.from(block.children).filter((child) => child.tagName === 'LI')
  if (items.length < 2) return null
  const ordered = block.tagName === 'OL'
  const startNumber = ordered ? Number((block as HTMLOListElement).getAttribute('start') ?? '1') || 1 : 1

  const makeShell = (firstIndex: number): HTMLElement => {
    const shell = block.cloneNode(false) as HTMLElement
    if (ordered) shell.setAttribute('start', String(startNumber + firstIndex))
    return shell
  }

  const chunks: HTMLElement[] = []
  let current = makeShell(0)
  let hasItem = false

  for (let index = 0; index < items.length; index++) {
    const fragment = document.createDocumentFragment()
    fragment.appendChild(items[index].cloneNode(true))
    const added = appendTracked(current, fragment)
    if (probe.replaceChildren(current), probe.scrollHeight > maxHeight) {
      if (hasItem) {
        for (const child of added) current.removeChild(child)
        chunks.push(current)
        current = makeShell(index)
        hasItem = false
        current.appendChild(items[index].cloneNode(true))
        hasItem = true
      } else {
        hasItem = true
        chunks.push(current)
        current = makeShell(index + 1)
        hasItem = false
      }
    } else {
      hasItem = true
    }
  }
  if (hasItem) chunks.push(current)
  return chunks.length > 1 ? chunks : null
}

/** Splits a wrapper whose children are all block-level (callouts, sections). */
function splitContainer(
  block: HTMLElement,
  probe: HTMLElement,
  maxHeight: number
): HTMLElement[] | null {
  const children = Array.from(block.children)
  if (children.length < 2) return null
  if (!children.every((child) => BLOCK_LEVEL.has(child.tagName))) return null

  const chunks: HTMLElement[] = []
  let current = block.cloneNode(false) as HTMLElement
  let hasChild = false

  for (const child of children) {
    const fragment = document.createDocumentFragment()
    fragment.appendChild(child.cloneNode(true))
    const added = appendTracked(current, fragment)
    if (probe.replaceChildren(current), probe.scrollHeight > maxHeight) {
      if (hasChild) {
        for (const node of added) current.removeChild(node)
        chunks.push(current)
        current = block.cloneNode(false) as HTMLElement
        hasChild = false
        current.appendChild(child.cloneNode(true))
        hasChild = true
      } else {
        hasChild = true
        chunks.push(current)
        current = block.cloneNode(false) as HTMLElement
        hasChild = false
      }
    } else {
      hasChild = true
    }
  }
  if (hasChild) chunks.push(current)
  return chunks.length > 1 ? chunks : null
}

/**
 * Replaces blocks taller than a page with page-sized pieces. Blocks that cannot
 * be split (a single huge image, one very long line) are reported so the export
 * dialog can warn instead of letting the print page clip them silently.
 */
function splitOversizedBlocks(
  stage: HTMLElement,
  probe: HTMLElement,
  maxHeight: number
): { nodes: HTMLElement[]; oversized: string[] } {
  const nodes: HTMLElement[] = []
  const oversized: string[] = []

  for (const child of Array.from(stage.children) as HTMLElement[]) {
    if (child.scrollHeight <= maxHeight) {
      nodes.push(child)
      continue
    }

    let pieces: HTMLElement[] | null = null
    switch (child.tagName) {
      case 'PRE':
        pieces = splitPre(child, probe, maxHeight)
        break
      case 'TABLE':
        pieces = splitTable(child, probe, maxHeight)
        break
      case 'UL':
      case 'OL':
        pieces = splitList(child, probe, maxHeight)
        break
      default:
        pieces = splitContainer(child, probe, maxHeight)
        break
    }

    if (pieces && pieces.length > 0) {
      for (const piece of pieces) {
        probe.replaceChildren(piece)
        // The splitter groups conservatively; a single unsplittable line or
        // image still overflows and must be reported.
        if (probe.scrollHeight > maxHeight) oversized.push(blockLabel(piece))
        nodes.push(piece)
      }
    } else {
      oversized.push(blockLabel(child))
      nodes.push(child)
    }
  }

  probe.replaceChildren()
  return { nodes, oversized }
}

export async function paginateHtml(
  html: string,
  geometry?: PrintGeometry
): Promise<PaginatedDocument> {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const styles = [...parsed.querySelectorAll('style')]
    .map((style) => style.textContent ?? '')
    .join('\n')
  const source = parsed.querySelector('.mark-drawer-doc')
  const content = source ? source.innerHTML : parsed.body.innerHTML
  const layout = measurePrintLayout(geometry)

  const host = document.createElement('div')
  host.style.cssText = `position:fixed;left:-20000px;top:0;width:${layout.contentWidth}px;visibility:hidden;font-size:${layout.fontSize}px;line-height:${layout.lineHeight}px;color:#1f2328;`
  const shadow = host.attachShadow({ mode: 'closed' })
  // Guards the inline <style> against a malformed custom font stack.
  const safeFamily = layout.fontFamily.replace(/[\\{};<>]/g, '')
  // `display: flow-root` is load-bearing. The real page has `padding` equal to the
  // margins, and padding stops the first and last child's margins from collapsing
  // out of the box; a padding-less measuring box silently lost them (25 px for a
  // paragraph-to-paragraph page, 57 px when an `h1` opened it), so the printed page
  // carried more than the paginator had counted and the last line landed under the
  // page number. A block formatting context contains those margins the same way
  // the padding does (0.17.2, ADR-062).
  shadow.innerHTML = `<style>${styles}
.mark-drawer-doc.stage, .mark-drawer-doc.page-measure {
  display: flow-root;
  max-width: none; margin: 0; padding: 0; width: ${layout.contentWidth}px;
  font-size: ${layout.fontSize}px; line-height: ${layout.lineHeight}px;
  font-family: ${safeFamily};
}</style><div class="mark-drawer-doc stage"></div>`
  document.body.appendChild(host)

  try {
    const stage = shadow.querySelector('.stage') as HTMLElement
    stage.innerHTML = content

    const images = [...shadow.querySelectorAll('img')]
    await withLoadTimeout(
      Promise.all(
        images.map(
          (image) =>
            new Promise<void>((resolve) => {
              if (image.complete) return resolve()
              image.addEventListener('load', () => resolve(), { once: true })
              image.addEventListener('error', () => resolve(), { once: true })
            })
        )
      )
    )
    await withLoadTimeout(document.fonts?.ready ?? Promise.resolve())

    // Blocks taller than one page are split first; anything that cannot be
    // split is reported so the dialog can warn instead of clipping silently.
    const probe = document.createElement('div')
    probe.className = 'mark-drawer-doc stage'
    probe.style.cssText =
      'position:absolute;left:-20000px;top:0;visibility:hidden;pointer-events:none;'
    shadow.appendChild(probe)
    const { nodes, oversized } = splitOversizedBlocks(stage, probe, layout.contentHeight)
    probe.remove()
    stage.replaceChildren()
    for (const node of nodes) stage.appendChild(node)

    const pages: HTMLElement[] = []
    const newPage = (): HTMLElement => {
      const page = document.createElement('div')
      page.className = 'mark-drawer-doc page-measure'
      shadow.appendChild(page)
      pages.push(page)
      return page
    }

    let current = newPage()
    for (const child of Array.from(stage.children)) {
      current.appendChild(child)
      if (current.scrollHeight > layout.contentHeight && current.children.length > 1) {
        current.removeChild(child)
        current = newPage()
        current.appendChild(child)
      }
    }
    if (current.children.length === 0 && pages.length > 1) {
      current.remove()
      pages.pop()
    }

    return {
      total: pages.length,
      pages: pages.map((page) => page.innerHTML),
      styles,
      oversized
    }
  } finally {
    host.remove()
  }
}

/**
 * Failure of the page assembly itself.
 *
 * `pdf.ts` stays free of i18n imports (tools/verify-print-layout.mjs bundles it
 * in Node), so it throws a stable `kind` and the print dialog turns that into
 * localized copy. Anything else is an unexpected error and is shown verbatim.
 */
export type PrintErrorKind = 'noContent' | 'invalidRange' | 'noPrintWindow'

export class PrintError extends Error {
  constructor(readonly kind: PrintErrorKind) {
    super(kind)
    this.name = 'PrintError'
  }
}

/** Escapes text for an HTML text node (no tags, no attribute context). */
function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * A plain-text file as one paginatable block.
 *
 * Text must never go through the Markdown renderer: `# 标题` would become a real
 * heading and `- 项目` a list, so printing would silently rewrite the file. The
 * content is escaped verbatim, and wrapped in `<pre><code>` because `splitPre` —
 * the only line-based splitter here — needs a `code` child to walk.
 */
export function buildPlainPrintBody(text: string): string {
  return `<pre class="mk-plain"><code>${escapeText(text)}</code></pre>`
}

/** Rounds to two decimals so the emitted CSS stays readable. */
function cssPx(value: number): string {
  return `${Math.round(value * 100) / 100}px`
}

/** One band slot, or '' when it renders to nothing. */
function bandSlot(align: 'left' | 'center' | 'right', text: string, vars: BandVars): string {
  const value = fillBandText(text, vars).trim()
  if (!value) return ''
  return `<span class="print-band-slot ${align}">${escapeText(value)}</span>`
}

/**
 * A header or footer as markup, or '' when every slot is empty.
 *
 * Kept as a real `<header>`/`<footer>` so the printed page keeps its landmark
 * structure. With one centred slot (the default page number) the flex rule makes
 * it look exactly as it did before 0.17.0; with two slots the left one starts at
 * the text column and the right one ends at it.
 */
function renderBand(
  kind: 'header' | 'footer',
  band: PrintBand,
  vars: BandVars,
  rule: boolean
): string {
  const slots = [
    bandSlot('left', band.left, vars),
    bandSlot('center', band.center, vars),
    bandSlot('right', band.right, vars)
  ]
  if (slots.every((slot) => !slot)) return ''
  return `<${kind} class="print-band print-${kind}${rule ? ' has-rule' : ''}">${slots.join('')}</${kind}>`
}

/**
 * Turns paginated content into print pages.
 *
 * `geometry` decides the page box: the box is sized in CSS pixels that convert
 * back to exactly the requested millimetres, so `@page` and the box agree and
 * nothing drifts by a pixel per page.
 */
export function buildPrintHtml(
  paginated: PaginatedDocument,
  options: PrintPageOptions
): PrintDocument {
  const total = paginated.total
  if (total === 0) throw new PrintError('noContent')

  // One list feeds the loop: `all` is simply every page, so a selection with
  // holes (odd pages, a typed `1-3, 7`) needs no second code path. The dialog
  // has already parsed and clamped its input; this repeats the filter so a
  // caller cannot index past the end of `paginated.pages`.
  const selection =
    options.range.mode === 'pages'
      ? [...new Set(options.range.pages.map((page) => Math.round(page)))]
          .filter((page) => page >= 1 && page <= total)
          .sort((left, right) => left - right)
      : Array.from({ length: total }, (_, index) => index + 1)
  if (selection.length === 0) throw new PrintError('invalidRange')

  const start = Math.max(1, Math.round(options.pageStart))
  const renumber = options.renumber ?? true
  const bands = options.bands ?? DEFAULT_BANDS
  const context = options.bandContext ?? { title: '', date: '' }
  /**
   * The number printed on sheet `index` of the job. Renumbering counts the
   * sheets (1, 2, 3 …) from `pageStart`; otherwise each sheet carries its own
   * document page number, so 5–8 prints 5, 6, 7, 8 and odd pages print 1, 3, 5
   * (`docs/AUDIT.md` A-83, ADR-058, ADR-067).
   */
  const numberAt = (index: number): number => (renumber ? start + index : selection[index])
  // `{pages}` is the last sheet of THIS job, so `第 {page} / {pages} 页` stays
  // truthful when only pages 5–7 are printed (ADR-060).
  const lastNumber = numberAt(selection.length - 1)
  const pages: string[] = []
  for (let index = 0; index < selection.length; index += 1) {
    const number = numberAt(index)
    const vars: BandVars = {
      page: String(number),
      pages: String(lastNumber),
      title: context.title,
      date: context.date
    }
    pages.push(
      `<section class="mark-drawer-doc print-page">${paginated.pages[selection[index] - 1]}` +
        `${renderBand('header', bands.header, vars, bands.rule)}` +
        `${renderBand('footer', bands.footer, vars, false)}</section>`
    )
  }

  const geometry = options.geometry
  const page = pagePixels(geometry.paper, geometry.landscape)
  const size = pageMillimetres(geometry.paper, geometry.landscape)
  const margins = geometry.margins
  // Bands sit inside the margins. Scaling them with the margin keeps them off the
  // text for wide margins; when the margin is thinner than a band needs, the text
  // block gives way by the same numbers the paginator measured with, so the two
  // can never disagree about where the body ends (ADR-062).
  const insets = bandInsets(margins, geometry.bandSides ?? bandSidesOf(bands))
  const bandTop = Math.max(BAND_EDGE_MIN_PX, margins.top * BAND_OFFSET_RATIO)
  const bandBottom = Math.max(BAND_EDGE_MIN_PX, margins.bottom * BAND_OFFSET_RATIO)

  const printCss = `
@page { size: ${size.width}mm ${size.height}mm; margin: 0; }
html, body { margin: 0; padding: 0; background: var(--mk-bg, #fff); }
.print-page {
  width: ${cssPx(page.width)}; height: ${cssPx(page.height)}; box-sizing: border-box;
  padding: ${cssPx(margins.top + insets.top)} ${cssPx(margins.right)}
    ${cssPx(margins.bottom + insets.bottom)} ${cssPx(margins.left)};
  position: relative; overflow: hidden; background: var(--mk-bg, #fff);
  font-family: var(--mk-print-font, system-ui, sans-serif);
  font-size: var(--mk-print-font-size, 10.5pt);
  line-height: var(--mk-print-line-height, 1.7);
  break-after: page; page-break-after: always;
}
${
  geometry.fontSize
    ? // The same pt value the paginator converted with, so nothing drifts between
      // measurement and output.
      `.print-page { font-size: ${geometry.fontSize}pt; }\n`
    : ''
}
.print-page:last-child { break-after: auto; page-break-after: auto; }
.print-page.mark-drawer-doc { max-width: none; margin: 0; }
/* Bands live inside the margins; the text block already stopped short of them. */
.print-band {
  position: absolute; left: ${cssPx(margins.left)}; right: ${cssPx(margins.right)};
  display: flex; align-items: baseline; gap: 8mm;
  font-size: ${BAND_FONT_PT}pt; line-height: ${BAND_LINE_HEIGHT}; color: var(--mk-muted, #666);
  white-space: nowrap;
}
.print-header { top: ${cssPx(bandTop)}; }
.print-footer { bottom: ${cssPx(bandBottom)}; }
.print-band.has-rule {
  border-bottom: 0.4pt solid var(--mk-border, #d0d0d0);
  padding-bottom: 1mm;
}
.print-band-slot { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.print-band-slot.left { text-align: left; }
.print-band-slot.center { text-align: center; }
.print-band-slot.right { text-align: right; }
`

  const body = pages.join('')
  return {
    html: `<!doctype html><html lang="zh-CN" data-print-theme="${options.printTheme}"><head><meta charset="utf-8" />
<style>${paginated.styles}</style><style>${printCss}</style></head>
<body>${body}</body></html>`,
    body,
    styles: paginated.styles,
    printCss,
    printTheme: options.printTheme,
    printed: selection.length,
    total,
    oversized: paginated.oversized
  }
}

/**
 * Screen-only rendering of the print pages for the dialog preview. `zoom`
 * scales the page box down to the available width; the pages keep their real
 * proportions, so a change of paper or orientation is visible immediately.
 */
export function buildPreviewHtml(doc: PrintDocument, zoom: number): string {
  const screenCss = `
html, body { margin: 0; padding: 0; background: transparent; }
body {
  display: flex; flex-direction: column; align-items: center;
  gap: 18px; padding: 18px; box-sizing: border-box;
}
.print-page {
  zoom: ${Math.round(zoom * 1000) / 1000};
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.22);
  flex: 0 0 auto;
}
`
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />
<style>${doc.styles}</style><style>${doc.printCss}</style><style>${screenCss}</style></head>
<body>${doc.body}</body></html>`
}

const PRINT_ROOT_ID = 'print-root'
const PRINT_STYLE_ID = 'mark-drawer-print-style'

/**
 * Mounts the print pages as the only visible subtree while printing.
 *
 * `ICoreWebView2_16::Print` prints the whole document — there is no "print this
 * region" argument — so the app UI has to disappear through a print-only
 * stylesheet instead of a separate window. The root stays `display:none` on
 * screen, which also keeps the dialog and preview untouched.
 *
 * Returns the mounted root so the caller can wait for its images.
 */
export function mountPrintRoot(doc: PrintDocument): HTMLElement {
  unmountPrintRoot()
  const style = document.createElement('style')
  style.id = PRINT_STYLE_ID
  style.textContent = `
#${PRINT_ROOT_ID} { display: none; }
@media print {
  html, body {
    height: auto !important; overflow: visible !important;
    margin: 0 !important; padding: 0 !important; background: #fff !important;
  }
  body > :not(#${PRINT_ROOT_ID}) { display: none !important; }
  #${PRINT_ROOT_ID} { display: block !important; }
  ${doc.styles}
  ${doc.printCss}
}
`
  const root = document.createElement('div')
  root.id = PRINT_ROOT_ID
  root.innerHTML = doc.body
  document.head.appendChild(style)
  document.body.appendChild(root)
  // The exported print rules read this to decide between white and dark paper.
  document.documentElement.dataset.printTheme = doc.printTheme
  return root
}

export function unmountPrintRoot(): void {
  if (typeof document === 'undefined') return
  document.getElementById(PRINT_ROOT_ID)?.remove()
  document.getElementById(PRINT_STYLE_ID)?.remove()
  delete document.documentElement.dataset.printTheme
}

/** Waits (bounded) until the print root's images and fonts have settled. */
export async function waitForPrintAssets(root: HTMLElement): Promise<void> {
  const images = [...root.querySelectorAll('img')]
  await withLoadTimeout(
    Promise.all(
      images.map(
        (image) =>
          new Promise<void>((resolve) => {
            if (image.complete) return resolve()
            image.addEventListener('load', () => resolve(), { once: true })
            image.addEventListener('error', () => resolve(), { once: true })
          })
      )
    )
  )
  await withLoadTimeout(document.fonts?.ready ?? Promise.resolve())
}

/**
 * Browser-demo fallback: print the standalone document through a hidden
 * iframe. Desktop prints through WebView2 instead, which is the only path that
 * can honour the printer and paper chosen in our own dialog.
 */
export async function printViaIframe(doc: PrintDocument): Promise<void> {
  const iframe = window.document.createElement('iframe')
  iframe.setAttribute('aria-hidden', 'true')
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;'
  iframe.srcdoc = doc.html

  await withLoadTimeout(
    new Promise<void>((resolve) => {
      iframe.onload = () => resolve()
      window.document.body.appendChild(iframe)
    })
  )

  try {
    const target = iframe.contentWindow
    if (!target) throw new PrintError('noPrintWindow')
    target.focus()
    target.print()
  } finally {
    setTimeout(() => iframe.remove(), 2000)
  }
}

if (import.meta.env.DEV && typeof window !== 'undefined') {
  ;(window as Window & { __markupPaginate?: typeof paginateHtml }).__markupPaginate =
    paginateHtml
}