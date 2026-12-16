// MARK#EZVE.COM
/**
 * Paper catalogue and page-box maths shared by the print dialog and the
 * paginator.
 *
 * Everything here is a pure function of numbers: the dialog needs the page box
 * to build its preview and the paginator needs exactly the same numbers, so
 * measuring and rendering can never disagree. Millimetres are the physical
 * truth (they go to `@page` and to WebView2), CSS pixels are the layout unit
 * (96 dpi, which is what Chromium uses for `mm` inside the page box).
 */

export type PaperId = 'a4' | 'a5' | 'b5' | 'letter' | 'legal' | 'a3'

/** A paper size in millimetres, portrait. */
export interface PaperSize {
  id: PaperId
  /** What the print dialog shows; internal ids stay lower-case. */
  label: string
  width: number
  height: number
}

/**
 * The fixed list offered in the print dialog. Deliberately short: uncommon and
 * custom sizes are not worth the extra UI, and every entry here is a size a
 * normal printer actually has in its tray.
 *
 * The order is "large to small" by series, not by area: A series first, then
 * B, then the US sizes. `DEFAULT_PAPER` is what the dialog preselects and is
 * deliberately not tied to the first entry, so reordering the list never
 * changes the default.
 */
const A4: PaperSize = { id: 'a4', label: 'A4', width: 210, height: 297 }

export const PAPERS: readonly PaperSize[] = [
  { id: 'a3', label: 'A3', width: 297, height: 420 },
  A4,
  { id: 'a5', label: 'A5', width: 148, height: 210 },
  { id: 'b5', label: 'B5', width: 176, height: 250 },
  { id: 'letter', label: 'Letter', width: 215.9, height: 279.4 },
  { id: 'legal', label: 'Legal', width: 215.9, height: 355.6 }
]

export const DEFAULT_PAPER: PaperId = A4.id

const MM_PER_INCH = 25.4
const CSS_PX_PER_INCH = 96
const PT_PER_INCH = 72

/** Millimetres → CSS pixels at the 96 dpi the page box assumes. */
export function mmToPx(mm: number): number {
  return (mm * CSS_PX_PER_INCH) / MM_PER_INCH
}

/** Points → CSS pixels, same 96 dpi: 1 pt = 96/72 px. */
export function ptToPx(pt: number): number {
  return (pt * CSS_PX_PER_INCH) / PT_PER_INCH
}

/** CSS pixels → points, used to echo the measured size back into the stylesheet. */
export function pxToPt(px: number): number {
  return (px * PT_PER_INCH) / CSS_PX_PER_INCH
}

export function pxToMm(px: number): number {
  return (px * MM_PER_INCH) / CSS_PX_PER_INCH
}

/** Falls back to A4 for an unknown id (an old or hand-edited settings file). */
export function findPaper(id: string): PaperSize {
  return PAPERS.find((paper) => paper.id === id) ?? A4
}

export function isPaperId(value: unknown): value is PaperId {
  return typeof value === 'string' && PAPERS.some((paper) => paper.id === value)
}

/** Page box in CSS pixels, already oriented. */
export function pagePixels(
  paper: PaperId,
  landscape: boolean
): { width: number; height: number } {
  const size = findPaper(paper)
  const width = mmToPx(size.width)
  const height = mmToPx(size.height)
  return landscape ? { width: height, height: width } : { width, height }
}

/** `@page` size, in millimetres and already oriented. */
export function pageMillimetres(
  paper: PaperId,
  landscape: boolean
): { width: number; height: number } {
  const size = findPaper(paper)
  return landscape
    ? { width: size.height, height: size.width }
    : { width: size.width, height: size.height }
}

/** Page margins in CSS pixels. */
export interface PrintMargins {
  top: number
  right: number
  bottom: number
  left: number
}

/**
 * Which sides actually draw a band.
 *
 * Derived with `bandIsEmpty` — the same test the stylesheet applies — so the
 * paginator and the printed page can never disagree about whether a band is
 * there, which matters because the text block shrinks to clear one.
 */
export interface PrintBandSides {
  header: boolean
  footer: boolean
  /** A rule under the header adds its own padding and border. */
  rule: boolean
}

/** Everything the paginator needs to lay a document out for printing. */
export interface PrintGeometry {
  paper: PaperId
  landscape: boolean
  /** Already resolved: theme margins, or the user's uniform margin. */
  margins: PrintMargins
  /**
   * Body size in points, or `null` to keep the palette's `--mk-print-font-size`.
   * Both the hidden measurement root and the printed page read this one value, so
   * the page count in the preview is the page count that prints.
   */
  fontSize?: number | null
  /**
   * The bands the page will carry. A band is drawn inside the margin, and when
   * the margin is thinner than the band needs, the text block gives way instead
   * of running under the page number — so this field changes both the page count
   * and the box (`bandInsets`). Omitted means "no bands": the content box is the
   * plain margin box, which is what a caller that prints none wants.
   */
  bandSides?: PrintBandSides
}

/** One margin for all four sides, which is what a preset button writes. */
export function uniformMargins(mm: number): PrintMargins {
  const px = mmToPx(Math.max(0, mm))
  return { top: px, right: px, bottom: px, left: px }
}

/**
 * The two values the dialog actually offers: 上下 and 左右.
 *
 * A single number was the old model and it could not express what people ask for
 * on paper — a wide side binding margin with a short head margin. Two numbers keep
 * the UI to two inputs while `PrintMargins` stays four-sided for the paginator and
 * the stylesheet, which already handle each side independently.
 */
export function rectangularMargins(verticalMm: number, horizontalMm: number): PrintMargins {
  const v = mmToPx(Math.max(0, verticalMm))
  const h = mmToPx(Math.max(0, horizontalMm))
  return { top: v, bottom: v, left: h, right: h }
}

/**
 * Default body margin in millimetres.
 *
 * Five millimetres is the tightest usable sheet edge: below it the page number
 * falls into the unprintable border of most printers (the dialog warns), and at it
 * the text still breathes. Users asked for this as the starting point rather than
 * the old 18 mm, which left nearly a third of an A5 page empty.
 */
export const MARGIN_DEFAULT_MM = 5

/** Resolve the four sides from the stored pair, honouring the theme choice. */
export function resolvePrintMargins(
  mode: 'theme' | 'custom',
  themeMargins: PrintMargins,
  verticalMm: number,
  horizontalMm: number
): PrintMargins {
  return mode === 'theme'
    ? { ...themeMargins }
    : rectangularMargins(clampMarginMm(verticalMm), clampMarginMm(horizontalMm))
}

/**
 * The pages a job prints, as a list.
 *
 * A pair of bounds cannot express "odd pages only" or "1-3, 7, 9", so the range
 * is a set of page numbers since 0.20.0 (ADR-067). The dialog, the preview and
 * `buildPrintHtml` all read one list, which is why a page can never be counted
 * twice or dropped between the summary and the sheet.
 */
export interface ParsedPageSpec {
  /** Sorted, de-duplicated, already inside the document. */
  pages: number[]
  /** False when no token produced a page that exists. */
  valid: boolean
}

/** Separators between tokens: comma (both widths), list comma, semicolon, space. */
const PAGE_SPEC_SEPARATOR = /[,，、;；\s]+/

/**
 * Parses a hand-typed page list such as `1-9`, `1,3,5` or `1-3，7、9`.
 *
 * Anything that is not a page number in this document is dropped rather than
 * rejected: typing `1-40` on a 9-page note should print 1-9, not refuse the
 * job. `valid` is false only when nothing at all survived, which is what the
 * dialog refuses to print.
 */
export function parsePageSpec(text: string, total: number): ParsedPageSpec {
  const last = Math.max(0, Math.round(Number(total) || 0))
  const picked = new Set<number>()
  // Normalising the dash first keeps `1 - 3` working even though spaces are
  // separators too.
  const normalised = String(text ?? '').replace(/\s*[-–—－]\s*/g, '-')
  for (const token of normalised.split(PAGE_SPEC_SEPARATOR)) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(token)
    if (!match) continue
    const from = Number(match[1])
    const to = match[2] === undefined ? from : Number(match[2])
    if (to < from) continue
    for (let page = Math.max(1, from); page <= to && page <= last; page += 1) {
      picked.add(page)
    }
  }
  const pages = [...picked].sort((left, right) => left - right)
  return { pages, valid: pages.length > 0 }
}

/** The odd or the even half of a document, for the two preset chips. */
export function parityPages(total: number, parity: 'odd' | 'even'): number[] {
  const last = Math.max(0, Math.round(Number(total) || 0))
  const pages: number[] = []
  for (let page = parity === 'odd' ? 1 : 2; page <= last; page += 2) pages.push(page)
  return pages
}

/**
 * Collapses a page list back into the syntax the input accepts, so the group
 * summary reads `1–3, 7, 9` instead of listing nine numbers.
 */
export function formatPageSpec(pages: readonly number[]): string {
  const list = [...new Set(pages)].sort((left, right) => left - right)
  const parts: string[] = []
  let index = 0
  while (index < list.length) {
    let end = index
    while (end + 1 < list.length && list[end + 1] === list[end] + 1) end += 1
    parts.push(end === index ? `${list[index]}` : `${list[index]}–${list[end]}`)
    index = end + 1
  }
  return parts.join(', ')
}

/**
 * Fit a palette's margins to a sheet that is not A4.
 *
 * A theme authors its four margins for A4 (18/20/16/16 mm and so on), and those
 * numbers used to travel unchanged to every paper size: on A5 (148 mm wide) two
 * 16 mm side margins took 22 % of the width where A4 spent 15 %, so the sheet
 * read as mostly margin. Scaling each side by the ratio of that edge to A4 keeps
 * the *proportion* the theme was drawn for — A5 sides become 11.3 mm, A3 sides
 * 22.6 mm — while A4 itself is an exact identity for margins inside the usable
 * range, so nothing that already looks right moves. Landscape is handled by the
 * oriented size, which is why A4 landscape widens its side margins instead of
 * shrinking the head margin.
 *
 * The usable clamp (`MARGIN_MIN_MM` = 3 to `MARGIN_MAX_MM` = 50) applies on
 * every sheet, A4 included: a theme side below 3 mm or over 50 mm is pulled
 * into that range even on A4. Only the all-zero unmeasured case bypasses it.
 *
 * Only the theme mode goes through this: a number the user typed is what they
 * asked to print, and rescaling it for another sheet would be a lie. Unmeasured
 * margins (all four zero before the stylesheet is read) stay zero so the first
 * page count is not computed from a made-up 3 mm frame.
 */
export function fitThemeMargins(
  margins: PrintMargins,
  paper: PaperId,
  landscape: boolean
): PrintMargins {
  if (!margins.top && !margins.right && !margins.bottom && !margins.left) return { ...margins }
  const sheet = pageMillimetres(paper, landscape)
  const scaleX = sheet.width / A4.width
  const scaleY = sheet.height / A4.height
  const fit = (px: number, scale: number): number =>
    mmToPx(Math.min(MARGIN_MAX_MM, Math.max(MARGIN_MIN_MM, pxToMm(px) * scale)))
  return {
    top: fit(margins.top, scaleY),
    bottom: fit(margins.bottom, scaleY),
    left: fit(margins.left, scaleX),
    right: fit(margins.right, scaleX)
  }
}

/** Quick margin choices shown as chips above the numeric pair. */
export type MarginPresetId = 'narrow' | 'standard'

/**
 * The two uniform margin presets.
 *
 * Only the millimetres and an id live here — the label comes from i18n
 * (`print.marginNarrow` / `print.marginStandard`) because user-facing copy never
 * lives in a pure module, and this file is bundled by
 * tools/verify-print-layout.mjs in Node. The chip shows the name only; the
 * millimetres travel in its hover title. The old 25 mm 「宽松」 chip was removed
 * when the chips stopped showing their values: three value-less chips plus
 * 自定义 read as a width ladder that no longer existed (ADR-060).
 */
export const MARGIN_PRESETS: readonly { id: MarginPresetId; mm: number }[] = [
  { id: 'narrow', mm: 10 },
  { id: 'standard', mm: 15 }
]

/** The i18n key that names each preset (kept here so the two stay in step). */
export const MARGIN_PRESET_LABEL_KEYS: Record<MarginPresetId, string> = {
  narrow: 'print.marginNarrow',
  standard: 'print.marginStandard'
}

/** What an unusable margin value falls back to; independent of the chip list. */
export const MARGIN_FALLBACK_MM = 15

/**
 * A uniform margin below this is a mistake rather than a choice: no consumer
 * printer prints into the last ~5 mm of the sheet, so the footer and the edge of
 * the text would simply be cut off. `uniformMargins` still refuses 0 mm, and the
 * dialog warns between the two.
 */
export const MARGIN_MIN_MM = 3
export const MARGIN_SAFE_MM = 5
export const MARGIN_MAX_MM = 50

/**
 * CSS pixels in one millimetre at the 96 dpi the page box assumes. The dialog
 * needs it to compare a resolved `PrintMargins` (pixels) against millimetres.
 */
export const PX_PER_MM = CSS_PX_PER_INCH / MM_PER_INCH

/**
 * A bottom margin thinner than this puts the printed page number where consumer
 * printers cannot reach: the footer sits at 40 % of the bottom margin from the
 * sheet edge, so 5 mm lands ~2 mm out — inside the usual 4–5 mm unprintable
 * border, and the number silently disappears from the paper while still showing
 * in the preview.
 */
export const NUMBER_SAFE_MM = 10

/** Clamps a typed margin into the usable range; NaN and negatives fall back. */
export function clampMarginMm(mm: number): number {
  if (!Number.isFinite(mm)) return MARGIN_FALLBACK_MM
  return Math.min(MARGIN_MAX_MM, Math.max(MARGIN_MIN_MM, Math.round(mm)))
}

/**
 * Print body sizes offered in the dialog. `theme` (modelled as `null` everywhere
 * downstream) keeps the palette's own `--mk-print-font-size`.
 *
 * The values are the sizes a note is normally read at, expressed in points
 * because that is the unit print typography is quoted in; the paginator converts
 * them with `ptToPx` so measurement and output cannot disagree. 16 and 24 pt are
 * large-print / wall-chart requests: they also cut the page count's usefulness in
 * half per step, which is exactly what the 总页数 row is there to show.
 *
 * 10.5 pt was dropped in 0.17.0 (ADR-060): next to 9 and 12 it was two chips
 * apart in size and one chip apart in name clutter, and it is the value most
 * palettes already print at, so 「主题」 covers it. A stored 10.5 is not in this
 * list any more, which is why `isPrintFontSize` checks membership rather than a
 * range — see `normalizePrint`.
 */
export const PRINT_FONT_SIZES_PT: readonly number[] = [9, 12, 16, 24]

/**
 * Whether a stored print font size is one the dialog can show.
 *
 * Membership, not a range: a value outside the ladder (10.5 from 0.16.x, or a
 * hand-edited 13) would otherwise load with no chip lit and no way to tell what
 * is in effect. Such a value falls back to 「主题」 when the settings are read.
 */
export function isPrintFontSize(value: unknown): value is number {
  return typeof value === 'number' && PRINT_FONT_SIZES_PT.includes(value)
}

// --- Header and footer bands -------------------------------------------------
//
// A band is one line above or below the text block, split into three slots so a
// note can carry a title on the left, the drawer path in the middle and a page
// number on the right. They are drawn *inside the page margins* (like the page
// number always was), and the margin has to hold them: at `BAND_SAFE_MM` and
// above `0.6 × margin` clears the line, so enabling a band leaves the page count
// alone. Below that nothing fits — 5 mm of bottom margin leaves 3 mm for a 4.7 mm
// line — so the text block retreats by what the band needs (`bandInsets`) rather
// than letting the number print on top of the last paragraph (0.17.2, ADR-062).

/** One band's three independently aligned slots; empty slots are not drawn. */
export interface PrintBand {
  left: string
  center: string
  right: string
}

/** Both bands plus the separator rule under the header. */
export interface PrintBands {
  header: PrintBand
  footer: PrintBand
  /** Draw a hairline under a non-empty header. Off by default. */
  rule: boolean
}

/** Values substituted into `{page}` and friends; dates and titles come from the caller. */
export interface BandVars {
  page: string
  pages: string
  title: string
  date: string
}

/** One band slot's maximum length; keeps a stored file and the row readable. */
export const BAND_MAX_LENGTH = 120

/** Saved band sets; the dialog refuses to add beyond this. */
export const BAND_LIBRARY_LIMIT = 20

/** Longest accepted template name. */
export const BAND_PRESET_NAME_MAX = 40

/**
 * A band needs at least this much vertical margin.
 *
 * Two limits coincide here. The band sits at 0.4 × margin from the sheet edge,
 * and a 9.5 pt line is ~4.7 mm tall, so `0.6 × margin` has to clear that —
 * ≈9.5 mm — which is also the point where a band stops landing inside the
 * unprintable border that `NUMBER_SAFE_MM` guards. Keeping the two constants
 * equal (`BAND_SAFE_MM === NUMBER_SAFE_MM`) is what lets the dialog show a single
 * advisory line: at the 5 mm default a header AND the page number are both at
 * risk, and two stacked warnings read as noise.
 *
 * Below this value the text block retreats instead (`bandInsets`), so a band can
 * no longer be turned on without changing the page count. A ruled header is the
 * one case that still costs ~0.8 mm at exactly this margin, because the hairline
 * plus its padding is taller than a plain line.
 */
export const BAND_SAFE_MM = NUMBER_SAFE_MM

/** A band line: 9.5 pt at 1.4, the same numbers the stylesheet emits. */
export const BAND_FONT_PT = 9.5
export const BAND_LINE_HEIGHT = 1.4

/** Bands never sit closer than this to the sheet edge (2 CSS px, unchanged). */
export const BAND_EDGE_MIN_PX = 2

/** A band's distance from the sheet edge, as a fraction of the margin. */
export const BAND_OFFSET_RATIO = 0.4

/** Clear space between a band and the text block, so they cannot touch. */
export const BAND_GAP_MM = 1

/** The header rule: 1 mm of padding plus the 0.4 pt hairline. */
export const BAND_RULE_MM = 1 + pxToMm(ptToPx(0.4))

/** An empty band, freshly allocated so callers can never share one object. */
export function emptyBand(): PrintBand {
  return { left: '', center: '', right: '' }
}

/**
 * Header/footer bands to start from.
 *
 * A fresh install prints exactly what 0.16.0 printed: nothing above the text and
 * the sheet number centred below it. Clearing the footer is how a user asks for
 * no page numbers, which the old hard-coded footer could not express.
 */
export function defaultBands(): PrintBands {
  return { header: emptyBand(), footer: { left: '', center: '{page}', right: '' }, rule: false }
}

/** The default set as a shared constant; treat it as read-only. */
export const DEFAULT_BANDS: PrintBands = defaultBands()

/** A named band set the user saved for reuse. */
export interface PrintBandPreset {
  id: string
  name: string
  bands: PrintBands
}

function bandText(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, BAND_MAX_LENGTH) : ''
}

/** Validates one band from an untrusted settings file. */
export function normalizeBand(raw: unknown): PrintBand {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<PrintBand>
  return {
    left: bandText(source.left),
    center: bandText(source.center),
    right: bandText(source.right)
  }
}

/**
 * Validates a band set. `fallback` only decides what an entirely missing object
 * means: a settings file written before 0.17.0 has no `bands` key and must start
 * from the default footer, while a preset without bands is simply empty.
 */
export function normalizeBands(raw: unknown, fallback: 'default' | 'empty' = 'default'): PrintBands {
  if (typeof raw !== 'object' || raw === null) {
    return fallback === 'empty'
      ? { header: emptyBand(), footer: emptyBand(), rule: false }
      : defaultBands()
  }
  const source = raw as Partial<PrintBands>
  return {
    header: normalizeBand(source.header),
    footer: normalizeBand(source.footer),
    rule: source.rule === true
  }
}

/** Deep copy of a band set; the dialog edits its own copy and saves it once. */
export function cloneBands(bands: PrintBands): PrintBands {
  return { header: { ...bands.header }, footer: { ...bands.footer }, rule: bands.rule }
}

/** Validates the saved template library from an untrusted settings file. */
export function normalizeBandPresets(raw: unknown): PrintBandPreset[] {
  if (!Array.isArray(raw)) return []
  const out: PrintBandPreset[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const source = entry as Partial<PrintBandPreset>
    const id = typeof source.id === 'string' ? source.id.trim().slice(0, 64) : ''
    const name =
      typeof source.name === 'string' ? source.name.trim().slice(0, BAND_PRESET_NAME_MAX) : ''
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    // A preset always carries its own bands; a missing object means an empty set,
    // never the default page-number footer.
    out.push({ id, name, bands: normalizeBands(source.bands, 'empty') })
    if (out.length >= BAND_LIBRARY_LIMIT) break
  }
  return out
}

/** True when a band would draw nothing. */
export function bandIsEmpty(band: PrintBand): boolean {
  return !band.left && !band.center && !band.right
}

/** The sides a band set actually draws; the page and the paginator share it. */
export function bandSidesOf(bands: PrintBands): PrintBandSides {
  return {
    header: !bandIsEmpty(bands.header),
    footer: !bandIsEmpty(bands.footer),
    rule: bands.rule
  }
}

/** Vertical space a band takes out of the text block, in CSS pixels. */
export interface BandInsets {
  top: number
  bottom: number
}

/**
 * How far the text block retreats on each side to clear a band.
 *
 * A band is drawn *inside* the margin at `0.4 × margin` from the sheet edge, so
 * its own height plus a gap has to fit in what is left of that margin. A thin
 * margin cannot hold it — `0.4 × 5 mm` leaves 3 mm for a 4.7 mm line — and the
 * page number used to end up printed on top of the last paragraph (measured
 * 2.8 mm of overlap at the 5 mm default, 0.17.2). The text gives way instead,
 * which costs up to about a line per sheet; at `BAND_SAFE_MM` and above the band
 * already fits inside the margin and this returns 0, so enabling one leaves the
 * page count alone there (ADR-062).
 */
export function bandInsets(margins: PrintMargins, sides?: PrintBandSides): BandInsets {
  if (!sides) return { top: 0, bottom: 0 }
  const line = ptToPx(BAND_FONT_PT * BAND_LINE_HEIGHT)
  const gap = mmToPx(BAND_GAP_MM)
  const inset = (margin: number, height: number): number => {
    if (height <= 0) return 0
    const edge = Math.max(BAND_EDGE_MIN_PX, margin * BAND_OFFSET_RATIO)
    return Math.max(0, edge + height + gap - margin)
  }
  return {
    top: inset(margins.top, sides.header ? line + (sides.rule ? mmToPx(BAND_RULE_MM) : 0) : 0),
    bottom: inset(margins.bottom, sides.footer ? line : 0)
  }
}

/**
 * Substitutes tokens in one slot.
 *
 * Unknown braces are left alone: a user writing `{n}` gets `{n}`, never an empty
 * hole where they expected text. The caller escapes the result for HTML — this
 * function stays free of markup so the verify script can assert it in Node.
 */
export function fillBandText(text: string, vars: BandVars): string {
  return text.replace(/\{(page|pages|title|date)\}/g, (_match, token: keyof BandVars) => vars[token])
}
