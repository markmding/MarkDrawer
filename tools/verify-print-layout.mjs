// Verification for the print geometry and page-range maths.
//
// No test runner is added to the app: this script transforms the two pure
// modules with the esbuild copy that ships with Vite and asserts in Node, the
// same way tools/verify-text-ops.mjs does. Run it after touching
// src/lib/print/paper.ts or the paging part of src/lib/export/pdf.ts.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'
import { build } from 'esbuild'

/**
 * Loads a TS module (and its imports) through esbuild's bundler, because the
 * modules import each other and a data: URL cannot resolve relative specifiers.
 * `pdf.ts` guards its dev-only helper with `import.meta.env.DEV`, which does not
 * exist outside Vite, so the flag is replaced at build time.
 */
async function loadTs(relative) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relative, import.meta.url))],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    define: { 'import.meta.env.DEV': 'false' }
  })
  const code = result.outputFiles[0].text
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const paper = await loadTs('../src/lib/print/paper.ts')
const pdf = await loadTs('../src/lib/export/pdf.ts')

const close = (actual, expected, message, epsilon = 0.01) => {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `${message}: expected ${expected} ± ${epsilon}, got ${actual}`
  )
}

/**
 * The text of each `<footer>` band, in page order.
 *
 * Header and footer are three flex slots since 0.17.0, so the number is no longer
 * the footer's whole text node. Stripping the slot tags keeps the assertions about
 * page numbers readable instead of matching CSS-shaped markup.
 */
const footerTexts = (body) =>
  [...body.matchAll(/<footer class="print-band print-footer[^"]*">([\s\S]*?)<\/footer>/g)].map(
    (match) => match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  )

// --- millimetre ⇄ pixel conversion -----------------------------------------
close(paper.mmToPx(25.4), 96, 'one inch is 96 CSS px')
close(paper.pxToMm(96), 25.4, 'pxToMm inverts mmToPx')
assert.equal(paper.mmToPx(0), 0, 'zero stays zero')

// --- paper catalogue -------------------------------------------------------
assert.equal(paper.PAPERS.length, 6, 'the dialog offers six fixed sizes')
assert.deepEqual(
  paper.PAPERS.map((entry) => entry.id),
  ['a3', 'a4', 'a5', 'b5', 'letter', 'legal'],
  'the list runs large to small by series'
)
assert.equal(paper.DEFAULT_PAPER, 'a4', 'A4 stays the default regardless of position')
assert.equal(paper.findPaper('a4').width, 210)
assert.equal(paper.findPaper('legal').height, 355.6)
assert.equal(paper.findPaper('does-not-exist').id, 'a4', 'unknown ids fall back to A4')
assert.equal(paper.isPaperId('a5'), true)
assert.equal(paper.isPaperId('a7'), false)
assert.equal(paper.isPaperId(210), false)

// Portrait A4 in CSS pixels is the classic 794 × 1123 box.
{
  const box = paper.pagePixels('a4', false)
  close(box.width, 793.7, 'A4 width in px')
  close(box.height, 1122.52, 'A4 height in px')
}
// Landscape swaps the box, and the physical size never changes.
{
  const box = paper.pagePixels('a4', true)
  close(box.width, 1122.52, 'landscape A4 width')
  close(box.height, 793.7, 'landscape A4 height')
  const size = paper.pageMillimetres('a4', true)
  assert.deepEqual(size, { width: 297, height: 210 })
}
// Explicit sizes (Letter/Legal) must survive unchanged.
assert.deepEqual(paper.pageMillimetres('letter', false), { width: 215.9, height: 279.4 })
assert.deepEqual(paper.pageMillimetres('legal', false), { width: 215.9, height: 355.6 })
assert.deepEqual(paper.pageMillimetres('b5', false), { width: 176, height: 250 })

// --- margins ---------------------------------------------------------------
{
  const margins = paper.uniformMargins(18)
  for (const side of ['top', 'right', 'bottom', 'left']) {
    close(margins[side], 68.03, `uniform 18 mm margin on ${side}`)
  }
  assert.deepEqual(paper.uniformMargins(-5), paper.uniformMargins(0), 'negative margins clamp')
}

// --- page-range parsing (0.20.0, ADR-067) ----------------------------------
// A pair of bounds cannot describe odd pages or `1-3, 7`, so the range is a
// list of page numbers. These are the rules the dialog and the sheet builder
// share; every other module reads the same functions.
{
  assert.deepEqual(paper.parsePageSpec('1-3, 7', 9), { pages: [1, 2, 3, 7], valid: true })
  // Full-width comma, list comma and spaces all separate tokens.
  assert.deepEqual(paper.parsePageSpec('1-3，7、9', 9).pages, [1, 2, 3, 7, 9])
  // A spaced dash still reads as a range even though spaces are separators.
  assert.deepEqual(paper.parsePageSpec('1 - 3 8', 9).pages, [1, 2, 3, 8])
  // Out of order input and duplicates collapse into one ascending list.
  assert.deepEqual(paper.parsePageSpec('3,1,3,2', 9).pages, [1, 2, 3])
  // Pages past the end are dropped, not an error: 1-40 on nine pages is 1-9,
  // while a range that starts past the last page leaves nothing at all.
  assert.deepEqual(paper.parsePageSpec('1-40', 9).pages, [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(paper.parsePageSpec('9-40', 9).pages, [9], 'the overlapping part still prints')
  assert.equal(paper.parsePageSpec('10-40', 9).valid, false)
  // An inverted token and junk are ignored; the rest still prints.
  assert.deepEqual(paper.parsePageSpec('5-2, abc, 7', 9).pages, [7])
  // Nothing usable is the only invalid state, including an unpaginated note.
  assert.equal(paper.parsePageSpec('', 9).valid, false)
  assert.equal(paper.parsePageSpec('1-9', 0).valid, false)
}
{
  assert.deepEqual(paper.parityPages(9, 'odd'), [1, 3, 5, 7, 9])
  assert.deepEqual(paper.parityPages(9, 'even'), [2, 4, 6, 8])
  assert.deepEqual(paper.parityPages(8, 'odd'), [1, 3, 5, 7])
  assert.deepEqual(paper.parityPages(1, 'even'), [], 'a one-page note has no even pages')
  assert.deepEqual(paper.parityPages(0, 'odd'), [])
}
{
  assert.equal(paper.formatPageSpec([1, 2, 3, 7, 9]), '1–3, 7, 9', 'runs collapse in the group summary')
  assert.equal(paper.formatPageSpec([4]), '4')
  assert.equal(paper.formatPageSpec([2, 1, 2]), '1–2')
  assert.equal(paper.formatPageSpec([]), '')
}

// --- page assembly ---------------------------------------------------------
const geometry = {
  paper: 'a4',
  landscape: false,
  margins: paper.uniformMargins(18)
}
const paginated = {
  total: 5,
  pages: ['<p>one</p>', '<p>two</p>', '<p>three</p>', '<p>four</p>', '<p>five</p>'],
  styles: '',
  oversized: []
}
const allPages = { mode: 'all' }

{
  const doc = pdf.buildPrintHtml(paginated, {
    pageStart: 1,
    range: allPages,
    geometry,
    printTheme: 'light'
  })
  assert.equal(doc.printed, 5)
  assert.match(doc.printCss, /@page \{ size: 210mm 297mm; margin: 0; \}/)
  assert.equal(doc.body.split('class="mark-drawer-doc print-page"').length - 1, 5)
  assert.match(doc.html, /data-print-theme="light"/)
  assert.deepEqual(footerTexts(doc.body), ['1', '2', '3', '4', '5'], 'default footer numbers every sheet')
}

// Starting number only changes the labels, never the page count.
{
  const doc = pdf.buildPrintHtml(paginated, {
    pageStart: 12,
    range: allPages,
    geometry,
    printTheme: 'light'
  })
  assert.equal(doc.printed, 5)
  assert.deepEqual(footerTexts(doc.body), ['12', '13', '14', '15', '16'], 'numbering starts at 12')
}

// A sub-range keeps the pages themselves and renumbers from pageStart.
{
  const doc = pdf.buildPrintHtml(paginated, {
    pageStart: 1,
    range: { mode: 'pages', pages: [2, 3] },
    geometry,
    printTheme: 'dark'
  })
  assert.equal(doc.printed, 2)
  assert.ok(doc.body.includes('<p>two</p>'))
  assert.ok(doc.body.includes('<p>three</p>'))
  assert.ok(!doc.body.includes('<p>one</p>'), 'pages outside the range are dropped')
  assert.match(doc.html, /data-print-theme="dark"/)
}

// A page list with holes needs no second code path: pages outside the document
// are dropped instead of producing empty sheets.
{
  const doc = pdf.buildPrintHtml(paginated, {
    pageStart: 1,
    range: { mode: 'pages', pages: [5, 9, 40] },
    geometry,
    printTheme: 'light'
  })
  assert.equal(doc.printed, 1)
  assert.ok(doc.body.includes('<p>five</p>'))
}

// Numbering is a choice since 0.20.0. Unchecked keeps each sheet's own document
// page number, which is the only truthful output for an odd-pages job.
{
  const odd = pdf.buildPrintHtml(paginated, {
    pageStart: 1,
    range: { mode: 'pages', pages: [1, 3, 5] },
    renumber: false,
    geometry,
    printTheme: 'light'
  })
  assert.deepEqual(footerTexts(odd.body), ['1', '3', '5'], 'unchecked keeps the real page numbers')
  assert.ok(odd.body.includes('<p>one</p>'))
  assert.ok(odd.body.includes('<p>three</p>'))
  assert.ok(odd.body.includes('<p>five</p>'))
  assert.ok(!odd.body.includes('<p>two</p>'), 'the skipped pages are not printed')
}
{
  const counted = pdf.buildPrintHtml(paginated, {
    pageStart: 1,
    range: { mode: 'pages', pages: [1, 3, 5] },
    renumber: true,
    geometry,
    printTheme: 'light'
  })
  assert.deepEqual(footerTexts(counted.body), ['1', '2', '3'], 'checked numbers the sheets 1…n')
}
{
  // The default is the 0.19.0 behaviour, so an old caller that only passes
  // `pageStart` still gets consecutive numbering from that number.
  const counted = pdf.buildPrintHtml(paginated, {
    pageStart: 12,
    range: { mode: 'pages', pages: [2, 3] },
    geometry,
    printTheme: 'light'
  })
  assert.deepEqual(footerTexts(counted.body), ['12', '13'])
}

// A selection that resolves to nothing is a user error, not an empty print job.
// The module throws a typed kind (it cannot import i18n); the dialog maps it to
// localized copy.
for (const pages of [[9, 40], []]) {
  assert.throws(
    () =>
      pdf.buildPrintHtml(paginated, {
        pageStart: 1,
        range: { mode: 'pages', pages },
        geometry,
        printTheme: 'light'
      }),
    (error) => error instanceof pdf.PrintError && error.kind === 'invalidRange'
  )
}
// Likewise an empty document.
assert.throws(
  () =>
    pdf.buildPrintHtml(
      { total: 0, pages: [], styles: '', oversized: [] },
      { pageStart: 1, range: allPages, geometry, printTheme: 'light' }
    ),
  (error) => error instanceof pdf.PrintError && error.kind === 'noContent'
)

// Landscape A5 must emit the swapped physical size.
{
  const doc = pdf.buildPrintHtml(paginated, {
    pageStart: 1,
    range: allPages,
    geometry: { paper: 'a5', landscape: true, margins: paper.uniformMargins(10) },
    printTheme: 'light'
  })
  assert.match(doc.printCss, /@page \{ size: 210mm 148mm; margin: 0; \}/)
  assert.match(doc.printCss, /width: 793\.7px; height: 559\.37px;/)
  // 10 mm margins are 37.8 px, and the footer follows the bottom margin.
  assert.match(doc.printCss, /padding: 37\.8px 37\.8px\s+37\.8px 37\.8px;/)
  assert.match(doc.printCss, /bottom: 15\.12px;/)
}

// The preview reuses the same pages, scaled for the screen.
{
  const doc = pdf.buildPrintHtml(paginated, {
    pageStart: 1,
    range: allPages,
    geometry,
    printTheme: 'light'
  })
  const preview = pdf.buildPreviewHtml(doc, 0.5)
  assert.match(preview, /zoom: 0\.5;/)
  assert.match(preview, /@page \{ size: 210mm 297mm; margin: 0; \}/, 'preview keeps the page size')
  assert.equal(
    preview.split('class="mark-drawer-doc print-page"').length - 1,
    5,
    'preview shows every selected page'
  )
}

// --- plain-text print body --------------------------------------------------
// A text file must reach the page as literal text: no Markdown interpretation,
// and exactly one `<pre><code>` block because `splitPre` (the line-based
// splitter) needs a `code` child to paginate an over-tall block.
{
  const body = pdf.buildPlainPrintBody('# 标题\n- 项目\n')
  assert.equal(
    body,
    '<pre class="mk-plain"><code># 标题\n- 项目\n</code></pre>',
    'text is wrapped verbatim in pre>code'
  )
  assert.ok(!body.includes('<h1') && !body.includes('<ul'), 'no Markdown rendering')
}
{
  const escaped = pdf.buildPlainPrintBody('<img src=x onerror=alert(1)> & "q"')
  // What must not survive is *markup*: the attribute-looking text inside the
  // escaped node is inert content, so only the tag delimiters are checked.
  assert.ok(!escaped.includes('<img'), 'no raw img element')
  assert.equal(escaped.match(/<code>/g).length, 1, 'exactly one code element')
  assert.ok(escaped.includes('&lt;img src=x onerror=alert(1)&gt;'), 'content escaped as text')
  assert.ok(escaped.includes('&amp;'))
}
{
  const empty = pdf.buildPlainPrintBody('')
  assert.equal(empty, '<pre class="mk-plain"><code></code></pre>', 'an empty file still prints a page')
}
{
  // Escaping must be reversible for the characters that matter to a document.
  const source = 'a & b < c > d\n第二行 𠀀 😀\n'
  const escaped = pdf.buildPlainPrintBody(source)
  const restored = escaped
    .replace(/^<pre class="mk-plain"><code>/, '')
    .replace(/<\/code><\/pre>$/, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
  assert.equal(restored, source, 'escaping does not lose or reorder content')
}

// --- 0.15.0 print-page contract (ADR-058) -----------------------------------
// The first page number is the number on the first SHEET of the job, not on page
// one of the document: printing 5–8 with a start of 5 prints 5,6,7,8, and with a
// start of 1 it prints 1,2,3,4.
{
  const seven = { total: 8, pages: Array.from({ length: 8 }, (_, i) => `<p>p${i + 1}</p>`), styles: '', oversized: [] }
  const subsetFromFive = pdf.buildPrintHtml(seven, {
    pageStart: 5,
    range: { mode: 'pages', pages: [5, 6, 7, 8] },
    geometry,
    printTheme: 'light'
  })
  assert.equal(subsetFromFive.printed, 4)
  assert.deepEqual(
    footerTexts(subsetFromFive.body),
    ['5', '6', '7', '8'],
    'a subset keeps its real page numbers'
  )
  const subsetFromOne = pdf.buildPrintHtml(seven, {
    pageStart: 1,
    range: { mode: 'pages', pages: [5, 6, 7, 8] },
    geometry,
    printTheme: 'light'
  })
  assert.deepEqual(
    footerTexts(subsetFromOne.body),
    ['1', '2', '3', '4'],
    'the number is per sheet, not shifted by the document offset'
  )
  const whole = pdf.buildPrintHtml(seven, {
    pageStart: 3,
    range: { mode: 'all' },
    geometry,
    printTheme: 'light'
  })
  assert.deepEqual(footerTexts(whole.body).slice(0, 3), ['3', '4', '5'], 'printing everything starts at the chosen number')
}

// The margin catalogue is the single source for the dialog chips and the clamp.
assert.deepEqual(
  paper.MARGIN_PRESETS.map((preset) => [preset.id, preset.mm]),
  [['narrow', 10], ['standard', 15]],
  'margin presets are narrow/standard; 宽松 was dropped in 0.17.0'
)
assert.equal(paper.MARGIN_PRESET_LABEL_KEYS.narrow, 'print.marginNarrow')
assert.equal(paper.MARGIN_PRESET_LABEL_KEYS.standard, 'print.marginStandard')
assert.equal('wide' in paper.MARGIN_PRESET_LABEL_KEYS, false, 'no label survives the removed chip')
assert.equal(paper.MARGIN_MIN_MM, 3, 'below 3 mm nothing prints on a real sheet')
assert.equal(paper.MARGIN_SAFE_MM, 5, 'the dialog warns under 5 mm')
assert.equal(paper.clampMarginMm(0), paper.MARGIN_MIN_MM, '0 mm is clamped up')
assert.equal(paper.clampMarginMm(-12), paper.MARGIN_MIN_MM)
assert.equal(paper.clampMarginMm(999), paper.MARGIN_MAX_MM)
assert.equal(paper.clampMarginMm(12.4), 12, 'typed values are whole millimetres')
assert.equal(paper.clampMarginMm(Number.NaN), paper.MARGIN_FALLBACK_MM, 'garbage falls back to 15 mm')
assert.equal(paper.MARGIN_FALLBACK_MM, 15, 'the fallback is independent of the chip list')

// Points are what the user picks; pixels are what lays out. The conversion must be
// the same one the stylesheet emits, or measurement and printing disagree.
assert.equal(paper.MARGIN_PRESETS.length, 2)
close(paper.ptToPx(72), 96, 'one pica is 96 css px')
close(paper.ptToPx(10.5), 14, '10.5 pt is the palette default body size')
close(paper.pxToPt(paper.ptToPx(12)), 12, 'pt -> px -> pt round-trips')
assert.equal(paper.isPrintFontSize(9), true)
assert.equal(paper.isPrintFontSize(10.5), false, '10.5 pt is no longer on the ladder')
assert.equal(paper.isPrintFontSize(5), false, 'sizes below the ladder are rejected')
assert.equal(paper.isPrintFontSize('12'), false)
assert.equal(paper.isPrintFontSize(Number.NaN), false)

// A chosen print size must reach the stylesheet in points, unchanged.
{
  const pages = { total: 2, pages: ['<p>a</p>', '<p>b</p>'], styles: '', oversized: [] }
  const withSize = pdf.buildPrintHtml(pages, {
    pageStart: 1,
    range: { mode: 'all' },
    geometry: { ...geometry, fontSize: 12 },
    printTheme: 'light'
  })
  assert.match(withSize.printCss, /\.print-page \{ font-size: 12pt; \}/, 'the override is emitted')
  const themeSize = pdf.buildPrintHtml(pages, {
    pageStart: 1,
    range: { mode: 'all' },
    geometry,
    printTheme: 'light'
  })
  assert.equal(themeSize.printCss.includes('font-size: 12pt'), false, 'no override when following the theme')
}

// --- 0.16.0 two-sided margins and the wider size ladder ----------------------
// The dialog offers 上下 / 左右 as two inputs; the resolver keeps the four-sided
// shape the paginator already used.
{
  const margins = paper.rectangularMargins(5, 20)
  close(margins.top, paper.mmToPx(5), 'top follows the vertical value')
  close(margins.bottom, paper.mmToPx(5), 'bottom follows the vertical value')
  close(margins.left, paper.mmToPx(20), 'left follows the horizontal value')
  close(margins.right, paper.mmToPx(20), 'right follows the horizontal value')
  const symmetric = paper.rectangularMargins(15, 15)
  close(symmetric.top, symmetric.left, 'a symmetric pair equals a uniform margin')
  close(symmetric.top, paper.uniformMargins(15).top, 'and matches uniformMargins exactly')
}
{
  // Theme mode passes the measured theme margins through untouched, so a theme with
  // asymmetric margins still prints as designed while the dialog shows its numbers.
  const theme = { top: 40, right: 50, bottom: 60, left: 70 }
  const fromTheme = paper.resolvePrintMargins('theme', theme, 5, 5)
  assert.deepEqual(fromTheme, theme, 'theme mode ignores the typed pair')
  const fromCustom = paper.resolvePrintMargins('custom', theme, 5, 8)
  close(fromCustom.top, paper.mmToPx(5), 'custom mode uses the vertical value')
  close(fromCustom.left, paper.mmToPx(8), 'custom mode uses the horizontal value')
  assert.notDeepEqual(fromTheme, fromCustom)
}

// --- 0.18.0 a palette's margins follow the sheet ----------------------------
// A theme draws its four margins for A4. Carried unchanged to A5 (148 mm wide),
// two 16 mm sides took a fifth of the width where A4 spends 15 %, so the sheet
// read as mostly margin. Fitting scales each side by the ratio of that edge to
// A4, which is an exact identity on A4 itself.
{
  const theme = {
    top: paper.mmToPx(18),
    right: paper.mmToPx(16),
    bottom: paper.mmToPx(20),
    left: paper.mmToPx(16)
  }
  const onA4 = paper.fitThemeMargins(theme, 'a4', false)
  close(paper.pxToMm(onA4.top), 18, 'A4 keeps the theme vertical margin', 0.001)
  close(paper.pxToMm(onA4.bottom), 20, 'A4 keeps the theme bottom margin', 0.001)
  close(paper.pxToMm(onA4.left), 16, 'A4 keeps the theme side margin', 0.001)

  // 148/210 = 0.7048 and 210/297 = 0.7071.
  const onA5 = paper.fitThemeMargins(theme, 'a5', false)
  close(paper.pxToMm(onA5.left), 11.28, 'A5 sides scale with the sheet width', 0.02)
  close(paper.pxToMm(onA5.top), 12.73, 'A5 top scales with the sheet height', 0.02)
  close(paper.pxToMm(onA5.bottom), 14.14, 'A5 bottom scales too', 0.02)

  const onA3 = paper.fitThemeMargins(theme, 'a3', false)
  close(paper.pxToMm(onA3.left), 22.63, 'A3 widens the sides by the same ratio', 0.02)

  // Below the usable minimum the clamp wins: a 1 mm theme margin on A5 must not
  // become 0.7 mm.
  const hairline = {
    top: paper.mmToPx(1),
    right: paper.mmToPx(1),
    bottom: paper.mmToPx(1),
    left: paper.mmToPx(1)
  }
  const clamped = paper.fitThemeMargins(hairline, 'a5', false)
  close(paper.pxToMm(clamped.left), paper.MARGIN_MIN_MM, 'fitting never goes under the minimum', 0.001)
  close(paper.pxToMm(clamped.bottom), paper.MARGIN_MIN_MM, 'the clamp covers every side', 0.001)

  // Landscape is the oriented sheet, so an A4 side margin grows with the long edge.
  const rotated = paper.fitThemeMargins(theme, 'a4', true)
  close(paper.pxToMm(rotated.left), (16 * 297) / 210, 'landscape scales the sides by the long edge', 0.02)
  close(paper.pxToMm(rotated.top), (18 * 210) / 297, 'and shrinks the head margin', 0.02)

  // A4 is an exact identity only inside the usable 3–50 mm clamp: a theme side
  // outside it is pulled into range on A4 too (ADR-064).
  const oversize = {
    top: paper.mmToPx(1),
    right: paper.mmToPx(60),
    bottom: paper.mmToPx(2),
    left: paper.mmToPx(51)
  }
  const onA4Clamped = paper.fitThemeMargins(oversize, 'a4', false)
  close(paper.pxToMm(onA4Clamped.top), paper.MARGIN_MIN_MM, 'A4 clamps a 1 mm side', 0.001)
  close(paper.pxToMm(onA4Clamped.bottom), paper.MARGIN_MIN_MM, 'A4 clamps a 2 mm side', 0.001)
  close(paper.pxToMm(onA4Clamped.right), paper.MARGIN_MAX_MM, 'A4 clamps a 60 mm side', 0.001)
  close(paper.pxToMm(onA4Clamped.left), paper.MARGIN_MAX_MM, 'A4 clamps a 51 mm side', 0.001)

  // Unmeasured margins (all zero before the stylesheet is read) stay zero: the
  // first page count must not be computed from a made-up 3 mm frame.
  const blank = { top: 0, right: 0, bottom: 0, left: 0 }
  assert.deepEqual(paper.fitThemeMargins(blank, 'a5', false), blank, 'an unmeasured theme is not fitted')

  // A typed margin is what the user asked to print, so it is never rescaled.
  const custom = paper.resolvePrintMargins('custom', theme, 5, 5)
  close(paper.pxToMm(custom.left), 5, 'custom margins are printed as typed')
}

assert.equal(paper.MARGIN_DEFAULT_MM, 5, 'the dialog starts at a tight 5 mm')
assert.equal(paper.NUMBER_SAFE_MM, 10, 'page numbers need 10 mm of bottom margin')
close(paper.PX_PER_MM, 96 / 25.4, 'px per mm matches the 96 dpi page box')
// At the 5 mm default the footer would sit 2 mm from the sheet edge, which is why
// the dialog warns: `0.4 × bottom` is the formula in `buildPrintHtml`.
close(paper.mmToPx(5) * 0.4 / paper.PX_PER_MM, 2, 'a 5 mm margin puts the number 2 mm out')
assert.deepEqual([...paper.PRINT_FONT_SIZES_PT], [9, 12, 16, 24], 'size ladder is 9/12/16/24 pt')
assert.equal(paper.isPrintFontSize(16), true)
assert.equal(paper.isPrintFontSize(24), true)
assert.equal(paper.isPrintFontSize(40), false, 'a value off the ladder is rejected')
assert.equal(paper.isPrintFontSize(13), false, 'membership, not a range')

// The chosen size must reach the stylesheet verbatim at every rung, including 24 pt.
for (const pt of paper.PRINT_FONT_SIZES_PT) {
  const doc = pdf.buildPrintHtml({ total: 1, pages: ['<p>a</p>'], styles: '', oversized: [] }, {
    pageStart: 1,
    range: { mode: 'all' },
    geometry: { ...geometry, fontSize: pt },
    printTheme: 'light'
  })
  assert.ok(
    doc.printCss.includes(`.print-page { font-size: ${pt}pt; }`),
    `${pt} pt is emitted for both measurement and output`
  )
}

// --- 0.17.0 header/footer bands (ADR-060) -----------------------------------
// The defaults must reproduce the 0.16.0 sheet exactly: nothing above the text,
// the number centred below it.
{
  const bands = paper.defaultBands()
  assert.deepEqual(bands.header, { left: '', center: '', right: '' }, 'no header by default')
  assert.deepEqual(bands.footer, { left: '', center: '{page}', right: '' }, 'the page number stays centred')
  assert.equal(bands.rule, false, 'no separator rule by default')
  assert.equal(paper.bandIsEmpty(bands.header), true)
  assert.equal(paper.bandIsEmpty(bands.footer), false, 'a page number is content')
  // Every call allocates, so editing one band set can never mutate another.
  assert.notEqual(paper.defaultBands().footer, paper.defaultBands().footer)
}

// Tokens: page numbers are filled per sheet, title and date come from the caller.
assert.equal(
  paper.fillBandText('{page}/{pages} · {title} · {date}', {
    page: '5',
    pages: '8',
    title: '笔记',
    date: '2026/12/14'
  }),
  '5/8 · 笔记 · 2026/12/14',
  'all four tokens substitute'
)
assert.equal(paper.fillBandText('{n} {page}', { page: '2', pages: '2', title: '', date: '' }), '{n} 2', 'unknown braces survive')

// Normalisation is what protects the settings file from hand edits.
{
  assert.deepEqual(paper.normalizeBands(undefined), paper.defaultBands(), 'an upgrade starts from the old output')
  assert.deepEqual(
    paper.normalizeBands({ header: { center: '  A  ' }, footer: { right: 'B' }, rule: 1 }),
    { header: { left: '', center: 'A', right: '' }, footer: { left: '', center: '', right: 'B' }, rule: false },
    'text is trimmed and a non-boolean rule is off'
  )
  assert.equal(
    paper.normalizeBands(undefined, 'empty').footer.center,
    '',
    'a preset without bands is empty, never the default page number'
  )
  const long = paper.normalizeBands({ header: { left: 'x'.repeat(500) } })
  assert.equal(long.header.left.length, paper.BAND_MAX_LENGTH, 'over-long text is capped')
}

// The template library: ids and names are required, duplicates and extras dropped.
{
  const presets = paper.normalizeBandPresets([
    { id: 'a', name: '工作', bands: { footer: { center: '{page}' } } },
    { id: 'a', name: '重复', bands: {} },
    { id: '', name: '没有 id', bands: {} },
    { id: 'b', name: '   ', bands: {} },
    { id: 'c', name: 'x'.repeat(80), bands: { rule: true } }
  ])
  assert.deepEqual(presets.map((preset) => preset.id), ['a', 'c'], 'missing ids and names are dropped')
  assert.equal(presets[0].bands.footer.center, '{page}')
  assert.equal(presets[1].bands.rule, true)
  assert.equal(presets[1].name.length, paper.BAND_PRESET_NAME_MAX, 'names are capped')
  assert.deepEqual(paper.normalizeBandPresets('nope'), [], 'garbage becomes an empty library')
  assert.equal(paper.BAND_LIBRARY_LIMIT, 20)
  assert.equal(paper.BAND_SAFE_MM, 10, 'below 10 mm a band no longer fits inside the margin')
  assert.equal(paper.BAND_SAFE_MM, paper.NUMBER_SAFE_MM, 'a band is placed like a page number, so the limits coincide')
}

// The bands reach the sheet: a custom header, a two-token footer, the rule.
{
  const doc = pdf.buildPrintHtml(
    { total: 3, pages: ['<p>a</p>', '<p>b</p>', '<p>c</p>'], styles: '', oversized: [] },
    {
      pageStart: 2,
      range: { mode: 'all' },
      geometry,
      printTheme: 'light',
      bands: {
        header: { left: '{title}', center: '', right: '{date}' },
        footer: { left: '', center: '{page} / {pages}', right: '' },
        rule: true
      },
      bandContext: { title: '标题', date: '2026/12/14' }
    }
  )
  assert.match(doc.body, /<header class="print-band print-header has-rule">/, 'the rule rides on the header')
  assert.ok(doc.body.includes('<span class="print-band-slot left">标题</span>'))
  assert.ok(doc.body.includes('<span class="print-band-slot right">2026\/12\/14</span>'))
  assert.deepEqual(footerTexts(doc.body), ['2 / 4', '3 / 4', '4 / 4'], '{pages} is the last sheet of the job')
  // At 18 mm the band fits inside the margin, so the body is untouched.
  assert.equal(doc.printed, 3, 'bands never reflow the body at a safe margin')
  assert.match(doc.printCss, /\.print-header \{ top: [\d.]+px; \}/)
  assert.match(doc.printCss, /\.print-footer \{ bottom: [\d.]+px; \}/)
  assert.match(doc.printCss, /border-bottom: 0\.4pt solid/, 'the rule is emitted with the header')
}

// --- 0.17.2 the text block gives way to a band that does not fit (ADR-062) ---
// Two defects used to stack at the 5 mm default: the paginator measured in a
// padding-less box (first/last margins collapsed out of it) and the content box
// still ended at the margin itself, so the last line printed under the page
// number. The box is now measured like the page and retreats by what the band
// needs. These numbers are the ones `measurePrintLayout` and `buildPrintHtml`
// both read, so the preview cannot disagree with the sheet.
{
  const five = paper.uniformMargins(5)
  const footerOnly = paper.bandSidesOf({
    header: paper.emptyBand(),
    footer: { left: '', center: '{page}', right: '' },
    rule: false
  })
  assert.deepEqual(footerOnly, { header: false, footer: true, rule: false }, 'sides follow the text')
  const insets = paper.bandInsets(five, footerOnly)
  // 0.4 × 5 mm (= 2 mm) + the 4.69 mm line + a 1 mm gap, minus the margin itself.
  close(paper.pxToMm(insets.bottom), 2.69, 'a 5 mm footer costs the body 2.69 mm')
  close(insets.top, 0, 'no header, no retreat at the top')
  assert.equal(paper.bandInsets(five).bottom, 0, 'omitting the bands claims nothing')

  // At the safe margin and above, the band fits inside the margin: nothing moves,
  // which is exactly what keeps the old invariant true from there on.
  const ten = paper.uniformMargins(paper.BAND_SAFE_MM)
  assert.equal(paper.bandInsets(ten, footerOnly).bottom, 0, 'a 10 mm footer needs no retreat')
  const ruled = paper.bandSidesOf({
    header: { left: '{title}', center: '', right: '' },
    footer: paper.emptyBand(),
    rule: true
  })
  close(paper.pxToMm(paper.bandInsets(ten, ruled).top), 0.83, 'the rule still asks for 0.83 mm at 10 mm', 0.02)
}

// The stylesheet pads the page by the same amount, and the band does not move.
{
  const doc = pdf.buildPrintHtml(
    { total: 1, pages: ['<p>a</p>'], styles: '', oversized: [] },
    {
      pageStart: 1,
      range: { mode: 'all' },
      geometry: {
        paper: 'a4',
        landscape: false,
        margins: paper.uniformMargins(5),
        bandSides: { header: false, footer: true, rule: false }
      },
      printTheme: 'light',
      bands: { header: paper.emptyBand(), footer: { left: '', center: '{page}', right: '' }, rule: false }
    }
  )
  // 5 mm is 18.9 px; the give-way is 10.17 px, so the box is 29.07 px from the edge.
  assert.match(
    doc.printCss,
    /padding: 18\.9px 18\.9px\s+29\.07px 18\.9px;/,
    'the body stops above the footer'
  )
  assert.match(doc.printCss, /\.print-footer \{ bottom: 7\.56px; \}/, 'the band itself keeps its place')
}

// A thick margin keeps the 0.16.0 box even with a footer, so an existing job
// prints the same number of sheets as before.
{
  const doc = pdf.buildPrintHtml(
    { total: 1, pages: ['<p>a</p>'], styles: '', oversized: [] },
    {
      pageStart: 1,
      range: { mode: 'all' },
      geometry: {
        paper: 'a4',
        landscape: false,
        margins: paper.uniformMargins(20),
        bandSides: { header: false, footer: true, rule: false }
      },
      printTheme: 'light',
      bands: { header: paper.emptyBand(), footer: { left: '', center: '{page}', right: '' }, rule: false }
    }
  )
  assert.match(doc.printCss, /padding: 75\.59px 75\.59px\s+75\.59px 75\.59px;/, 'a 20 mm margin is untouched')
}

// An empty band draws no element at all, so no stray line and no empty footer.
{
  const doc = pdf.buildPrintHtml(
    { total: 1, pages: ['<p>a</p>'], styles: '', oversized: [] },
    {
      pageStart: 1,
      range: { mode: 'all' },
      geometry,
      printTheme: 'light',
      bands: { header: paper.emptyBand(), footer: paper.emptyBand(), rule: true }
    }
  )
  assert.equal(doc.body.includes('<footer'), false, 'clearing the footer removes the page number')
  assert.equal(doc.body.includes('<header'), false)
}

// Band text is user input, so it must never become markup.
{
  const doc = pdf.buildPrintHtml(
    { total: 1, pages: ['<p>a</p>'], styles: '', oversized: [] },
    {
      pageStart: 1,
      range: { mode: 'all' },
      geometry,
      printTheme: 'light',
      bands: {
        header: { left: '<img src=x onerror=alert(1)>', center: '', right: '' },
        footer: paper.emptyBand(),
        rule: false
      }
    }
  )
  assert.equal(doc.body.includes('<img'), false, 'band text is escaped')
  assert.ok(doc.body.includes('&lt;img src=x onerror=alert(1)&gt;'))
}

// Omitting `bands` keeps the 0.16.0 output for every existing caller.
{
  const doc = pdf.buildPrintHtml(
    { total: 2, pages: ['<p>a</p>', '<p>b</p>'], styles: '', oversized: [] },
    { pageStart: 1, range: { mode: 'all' }, geometry, printTheme: 'light' }
  )
  assert.deepEqual(footerTexts(doc.body), ['1', '2'])
  assert.equal(doc.body.includes('<header'), false)
}

console.log('verify-print-layout: all assertions passed')
