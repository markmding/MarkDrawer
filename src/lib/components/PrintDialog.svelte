<script lang="ts">
  // MARK#EZVE.COM
  import { tick, untrack } from 'svelte'
  import {
    listPrinters,
    printDocument,
    printToPdf,
    type PrintersPayload,
    type PrintSettingsPayload
  } from '../api/print'
  import { isTauri, pickExportFile } from '../api/tauri'
  import { buildHtmlExport, buildPlainTextExport } from '../export/html'
  import {
    buildPreviewHtml,
    buildPrintHtml,
    measurePrintMargins,
    mountPrintRoot,
    paginateHtml,
    printViaIframe,
    PrintError,
    unmountPrintRoot,
    waitForPrintAssets,
    type PageRange,
    type PaginatedDocument,
    type PrintDocument
  } from '../export/pdf'
  import { parseBackendError, reasonText } from '../errors'
  import { errorMessage, t, type MessageKey } from '../i18n'
  import {
    settings,
    type PrintColor,
    type PrintDuplex,
    type PrintFontSize,
    type PrintTheme
  } from '../stores/settings.svelte'
  import { themes } from '../stores/themes.svelte'
  import type { Tab } from '../stores/tabs.svelte'
  import { modalFocus, holdDialogFocus } from '../ui/modal-focus'
  import {
    BAND_LIBRARY_LIMIT,
    BAND_PRESET_NAME_MAX,
    BAND_SAFE_MM,
    MARGIN_DEFAULT_MM,
    MARGIN_PRESETS,
    MARGIN_PRESET_LABEL_KEYS,
    MARGIN_SAFE_MM,
    PAPERS,
    PRINT_FONT_SIZES_PT,
    PX_PER_MM,
    bandIsEmpty,
    clampMarginMm,
    cloneBands,
    defaultBands,
    emptyBand,
    fitThemeMargins,
    formatPageSpec,
    pageMillimetres,
    pagePixels,
    parityPages,
    parsePageSpec,
    resolvePrintMargins,
    type PaperId,
    type PrintBand,
    type PrintBands,
    type PrintGeometry,
    type PrintMargins
  } from '../print/paper'
  import { currentLocale } from '../i18n'
  import { ask, askText } from '../ui/ask.svelte'
  import { notify } from '../ui/notify'

  let {
    open,
    tab,
    onclose
  }: { open: boolean; tab: Tab | undefined; onclose: () => void } = $props()

  let printer = $state('')
  let paper = $state<PaperId>('a4')
  let landscape = $state(false)
  let marginMode = $state<'theme' | 'custom'>('custom')
  let marginVerticalMm = $state(MARGIN_DEFAULT_MM)
  let marginHorizontalMm = $state(MARGIN_DEFAULT_MM)
  let copies = $state(1)
  let duplex = $state<PrintDuplex>('default')
  let color = $state<PrintColor>('default')
  let background = $state(false)
  let printTheme = $state<PrintTheme>('light')
  let printFontSize = $state<PrintFontSize>('theme')
  let pageStart = $state(1)
  /**
   * Off by default: the sheets keep the document's own page numbers, so a
   * subset prints 5, 6, 7 and odd pages print 1, 3, 5. Turning it on numbers
   * the job 1…n from `pageStart`, which is what "continue this document on the
   * back of another one" needs (ADR-067).
   */
  let renumber = $state(false)
  let rangeMode = $state<'all' | 'odd' | 'even' | 'custom'>('all')
  /** Text of the 「自定义」 box; parsed on every read, never rewritten. */
  let rangeText = $state('')
  let rangeInput = $state<HTMLInputElement>()
  /** Working copy of the header/footer bands; persisted with the other choices. */
  let bands = $state<PrintBands>(defaultBands())
  /** Which saved template the current bands came from; '' after any edit. */
  let savedPresetId = $state('')
  /** The template library is edited in place, never through `remember()`. */
  const savedPresets = $derived(settings.value.print.bandPresets)
  // Collapsed groups start closed on every open; their summary line keeps the
  // current values visible, so nothing is silently hidden (ADR-060).
  let openBands = $state(false)
  let openRange = $state(false)
  let openCopies = $state(false)
  let openLook = $state(false)
  /** The template manager is a panel over the dialog, never a second route. */
  let managerOpen = $state(false)
  /** Focus target for the 「自定义」 chip, which points at the editable pair. */
  let verticalInput: HTMLInputElement | undefined = $state()

  let printers = $state<PrintersPayload | null>(null)
  let loadingPrinters = $state(false)
  let themeMargins = $state<PrintMargins>({ top: 0, right: 0, bottom: 0, left: 0 })

  /** Built from the current buffer; the theme decides which palette half. */
  let exported = $state<{ html: string; missing: string[] } | null>(null)
  let building = $state(false)
  let paginated = $state<PaginatedDocument | null>(null)
  let paginating = $state(false)
  /** Invalidates in-flight pagination when geometry, tab or «重新计算» changes. */
  let paginationToken = 0
  /** Invalidates an older printer enumeration after a quick close/reopen. */
  let printerRequest = 0
  let previewWidth = $state(720)
  let busy = $state(false)
  /**
   * Which action owns the busy text, or `null` at rest. The label used to be a
   * shared string that always replaced the 「打印」 button's own name — starting a
   * PDF export relabelled *Print* and made the three buttons wider than the
   * 296 px column, which wrapped their text and pushed the options column
   * shorter. Now only the button that is actually running changes its text.
   */
  let busyAction = $state<'print' | 'pdf' | null>(null)
  /** The dialog panel: focus parks here while a job disables the pressed button. */
  let panelEl = $state<HTMLElement | null>(null)

  const pageBusy = $derived(building || paginating)
  /** Plain-text files print verbatim (no Markdown rendering, no attachments). */
  const isText = $derived(tab?.kind === 'text')
  const effectiveTheme = $derived<'light' | 'dark'>(
    printTheme === 'auto' ? settings.resolvedTheme : printTheme
  )
  /**
   * A dark print palette is invisible on paper that never gets a background,
   * so in that case the checkbox is not a choice: it shows as on and disabled.
   * `background` stays the user's own choice, so switching the theme back to
   * light restores what they picked instead of leaving the page painted.
   */
  const backgroundOn = $derived(background || effectiveTheme === 'dark')
  /**
   * The palette's margins, fitted to the sheet that is about to be printed.
   *
   * A theme authors its four margins for A4; carried unchanged to A5 they ate a
   * fifth of the width, which read as "the theme's margins are broken on every
   * paper that is not A4" (0.18.0). Fitting keeps the proportion, and A4 is an
   * exact identity, so the paper this theme was drawn for does not move.
   */
  const themeFitted = $derived(fitThemeMargins(themeMargins, paper, landscape))
  const margins = $derived<PrintMargins>(
    resolvePrintMargins(marginMode, themeFitted, marginVerticalMm, marginHorizontalMm)
  )
  /**
   * Which sides draw a band, as one string.
   *
   * A primitive on purpose: `geometry` drives the pagination effect, so reading
   * the band text directly would repaginate — and flash 「计算中」 in the page-count
   * card — on every keystroke of a header title. Only a band appearing or
   * disappearing, or the rule being switched, can move the text block.
   */
  const bandKey = $derived(
    `${bandIsEmpty(bands.header) ? 0 : 1}${bandIsEmpty(bands.footer) ? 0 : 1}${bands.rule ? 1 : 0}`
  )
  const geometry = $derived<PrintGeometry>({
    paper,
    landscape,
    margins,
    fontSize: printFontSize === 'theme' ? null : printFontSize,
    bandSides: {
      header: bandKey[0] === '1',
      footer: bandKey[1] === '1',
      rule: bandKey[2] === '1'
    }
  })
  const pageCount = $derived(paginated?.total ?? 0)
  /**
   * The pages this job prints, as one list.
   *
   * Summary, sheet count, preview, first-sheet number and the print payload all
   * read this value; a pair of bounds could not describe odd pages or a typed
   * `1-3, 7` (ADR-067). An empty list on a real document is a user error, not an
   * empty job.
   */
  const selectedPages = $derived.by<number[]>(() => {
    if (rangeMode === 'all') return []
    if (rangeMode === 'custom') return parsePageSpec(rangeText, pageCount).pages
    return parityPages(pageCount, rangeMode)
  })
  /** The typed spec produced nothing that exists in this document. */
  const rangeEmpty = $derived(rangeMode !== 'all' && pageCount > 0 && selectedPages.length === 0)
  /**
   * The number printed on the first sheet. Unchecked renumbering means the
   * first selected page keeps its own number (`1` for odd pages, `5` for a
   * `5-8` job), so the box is disabled and shows that value.
   */
  const effectivePageStart = $derived(
    renumber ? Math.max(1, Math.round(Number(pageStart) || 1)) : (selectedPages[0] ?? 1)
  )
  /** Sheets this job will produce, using the same list as the print. */
  const sheetsToPrint = $derived.by(() => {
    if (!pageCount || rangeEmpty) return 0
    return rangeMode === 'all' ? pageCount : selectedPages.length
  })
  /**
   * Which margin chip is lit. A preset only claims the button when both sides
   * match it, so a hand-tuned 上下/左右 pair correctly reads as 自定义.
   */
  const activeMarginPreset = $derived(
    marginMode === 'theme'
      ? 'theme'
      : (MARGIN_PRESETS.find(
          (preset) => preset.mm === marginVerticalMm && preset.mm === marginHorizontalMm
        )?.id ?? 'custom')
  )
  const pageSize = $derived(pageMillimetres(paper, landscape))
  const defaultPrinter = $derived(printers?.default ?? '')
  const canPrint = $derived(isTauri && (printers?.supported ?? false))

  /**
   * Tooltip text for the page-count card's ⚠ slot, or `''` when nothing is wrong.
   *
   * These used to be rendered lines inside the card. Every keystroke in the margin
   * pair re-ran the derived values, so the card grew and shrank while the user
   * typed. A fixed-width slot that only changes its `title` never reflows, and the
   * card keeps one height from the first preview to the last.
   *
   * Each band is judged against **its own** margin: since 0.16.0 the top and
   * bottom margins are independent, so checking the top margin while a footer
   * holds the page number would stay silent for `top 20 / bottom 5` — exactly the
   * setting where the number disappears on paper. At most one sentence about the
   * bands is shown, because at the 5 mm default both sides are always thin.
   */
  const bandNotice = $derived.by(() => {
    const topMm = Math.round(margins.top / PX_PER_MM)
    const bottomMm = Math.round(margins.bottom / PX_PER_MM)
    const headerThin = !bandIsEmpty(bands.header) && topMm < BAND_SAFE_MM
    const footerThin = !bandIsEmpty(bands.footer) && bottomMm < BAND_SAFE_MM
    if (!headerThin && !footerThin) return ''
    const side = headerThin && footerThin
      ? t('print.bandSideBoth')
      : headerThin
        ? t('print.bandSideHeader')
        : t('print.bandSideFooter')
    const mm = headerThin && footerThin ? Math.min(topMm, bottomMm) : headerThin ? topMm : bottomMm
    return t('print.bandAtRisk', { side, mm, safe: BAND_SAFE_MM })
  })

  /** Blocks taller than a sheet, kept for the same ⚠ tooltip instead of a line. */
  const oversizedNotice = $derived.by(() => {
    const blocks = paginated?.oversized ?? []
    if (!blocks.length) return ''
    return t('print.oversized', {
      count: blocks.length,
      list: blocks.join(t('common.listSeparator'))
    })
  })
  /** What hovering the page-count ⚠ shows; empty means the slot stays inert. */
  const sheetWarnings = $derived([bandNotice, oversizedNotice].filter(Boolean).join('\n'))

  /**
   * Drives the warning rim on the custom margin pair. The sentence itself lives in
   * the inputs' `title`, so typing a number cannot insert or remove a text line.
   */
  const marginWarning = $derived(
    marginMode === 'custom' &&
      (marginVerticalMm < MARGIN_SAFE_MM || marginHorizontalMm < MARGIN_SAFE_MM)
      ? t('print.marginTooNarrow')
      : ''
  )
  /** `{title}` and `{date}` values; the page numbers are filled per sheet. */
  const bandContext = $derived({
    title: tab?.title ?? '',
    date: new Date().toLocaleDateString(currentLocale() === 'en' ? 'en-GB' : 'zh-CN')
  })

  const zoom = $derived.by(() => {
    const box = pagePixels(paper, landscape)
    return Math.max(0.15, Math.min(1, (previewWidth - 36) / box.width))
  })

  const previewHtml = $derived.by(() => {
    if (!paginated || !open) return ''
    // A spec that selects nothing would throw in `buildPrintHtml`; the preview
    // renders the inline invalid-range copy instead.
    if (rangeEmpty) return ''
    try {
      // One builder for the preview and for the print: when these were two
      // call sites the preview silently kept consecutive numbering, so an
      // odd-pages job previewed as 1, 2, 3 while the paper said 1, 3, 5.
      return buildPreviewHtml(documentFor(paginated), zoom)
    } catch {
      return ''
    }
  })

  /**
   * Seeds every control from the remembered choices whenever we open.
   *
   * The reads are untracked on purpose: `remember()` writes the same settings
   * back, and a tracked read would re-seed (resetting the page range and
   * throwing away the preview) every time the dialog persisted a change.
   */
  $effect(() => {
    if (!open) return
    void tab?.id
    untrack(() => {
      const saved = settings.value.print
      printer = saved.printer
      paper = saved.paper
      landscape = saved.landscape
      marginMode = saved.marginMode
      marginVerticalMm = saved.marginVerticalMm
      marginHorizontalMm = saved.marginHorizontalMm
      copies = saved.copies
      duplex = saved.duplex
      color = saved.color
      background = saved.background
      printTheme = saved.theme
      printFontSize = saved.fontSize
      bands = cloneBands(saved.bands)
      savedPresetId = ''
      openBands = false
      openRange = false
      openCopies = false
      openLook = false
      // The first page number and the page range are per document (ADR-058,
      // ADR-067): a job always starts aligned with what is being printed, never
      // from a remembered global value.
      pageStart = 1
      renumber = false
      rangeMode = 'all'
      rangeText = ''
      managerOpen = false
      exported = null
      paginated = null
      building = false
      paginating = false
      paginationToken += 1
      themeMargins = measurePrintMargins()
      void loadPrinters()
    })
  })

  async function loadPrinters(): Promise<void> {
    if (!isTauri) {
      printers = { printers: [], default: null, supported: false }
      return
    }
    const token = ++printerRequest
    loadingPrinters = true
    try {
      const result = await listPrinters()
      if (!open || token !== printerRequest) return
      printers = result
      // A remembered printer that is gone (uninstalled, other network) must not
      // leave the select on a value that is not in its option list.
      if (printer && !result.printers.some((entry) => entry.name === printer)) {
        printer = ''
      }
    } catch {
      if (open && token === printerRequest) {
        printers = { printers: [], default: null, supported: false }
      }
    } finally {
      if (open && token === printerRequest) loadingPrinters = false
    }
  }

  $effect(() => {
    if (!open || !tab) return
    const content = tab.content
    const kind = tab.kind
    const title = tab.title
    const root = tab.root
    const mode = effectiveTheme
    // Settings and palette are snapshots for this dialog; tracking them would
    // rebuild the whole preview whenever any unrelated preference is written.
    const { renderDiagrams, customCss } = untrack(() => ({
      renderDiagrams: settings.value.renderMermaid,
      customCss: themes.customCss
    }))
    let cancelled = false
    building = true

    const timer = setTimeout(() => {
      // A plain-text file is printed verbatim; running it through the Markdown
      // renderer would turn `# 标题` into a heading and rewrite the document.
      const build =
        kind === 'text'
          ? Promise.resolve(
              buildPlainTextExport({ text: content, title, theme: mode, customCss })
            )
          : buildHtmlExport({
              root,
              markdown: content,
              title,
              mode: 'single',
              theme: mode,
              renderDiagrams,
              customCss
            })
      void build
        .then((result) => {
          if (cancelled) return
          exported = result
          building = false
          if (result.missing.length) {
            // A notice dialog instead of a line in the options column: the column
            // must keep its height, and this can arrive while it is being read.
            void notify(
              t('print.missing', {
                count: result.missing.length,
                list: result.missing.join(t('common.listSeparator'))
              })
            )
          }
        })
        .catch((error) => {
          if (cancelled) return
          exported = null
          building = false
          void notify(errorText(error, 'print.failed'))
        })
    }, 250)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  })

  $effect(() => {
    if (!open || !exported) return
    const html = exported.html
    const target = geometry
    const token = ++paginationToken
    paginating = true

    const timer = setTimeout(() => {
      void paginateHtml(html, target)
        .then((result) => {
          if (token !== paginationToken) return
          paginated = result
        })
        .catch(() => {
          if (token !== paginationToken) return
          paginated = null
        })
        .finally(() => {
          if (token === paginationToken) paginating = false
        })
    }, 120)

    return () => {
      // Any newer run (or a close) invalidates this one; bumping here keeps a
      // pending response from landing after the effect has been torn down.
      if (token === paginationToken) paginationToken += 1
      clearTimeout(timer)
    }
  })

  /** Pages of the note, paginated for the current paper. */
  async function pages(): Promise<PaginatedDocument> {
    if (paginated) return paginated
    if (!exported) throw new Error(t('print.noContent'))
    const result = await paginateHtml(exported.html, geometry)
    paginated = result
    return result
  }

  function selectedRange(): PageRange {
    if (rangeMode === 'all') return { mode: 'all' }
    return { mode: 'pages', pages: selectedPages }
  }

  function payload(): PrintSettingsPayload {
    return {
      printer,
      paperWidthMm: pageSize.width,
      paperHeightMm: pageSize.height,
      landscape,
      copies,
      duplex,
      color,
      // The dark palette is unreadable without its background (see above).
      background: backgroundOn
    }
  }

  function documentFor(source: PaginatedDocument): PrintDocument {
    return buildPrintHtml(source, {
      pageStart: effectivePageStart,
      range: selectedRange(),
      // Unchecked keeps each sheet's own page number, which is the only
      // truthful output for odd/even selections (ADR-067).
      renumber,
      geometry,
      printTheme: effectiveTheme,
      bands,
      bandContext
    })
  }

  /** Applies the WebView2 print rules to the window and waits for its assets. */
  async function withPrintRoot(
    doc: PrintDocument,
    work: () => Promise<void>
  ): Promise<void> {
    const root = mountPrintRoot(doc)
    try {
      await waitForPrintAssets(root)
      await work()
    } finally {
      unmountPrintRoot()
    }
  }

  function remember(): void {
    settings.setPrint({
      printer,
      paper,
      landscape,
      marginMode,
      marginVerticalMm,
      marginHorizontalMm,
      copies,
      duplex,
      color,
      // Only the user's own choice: a background forced on by the dark palette
      // must not paint the page on the next light-theme print.
      background,
      theme: printTheme,
      fontSize: printFontSize,
      // The library is not written here: this is the job's own bands, and saving
      // a job must never overwrite a template the user saved earlier.
      bands: cloneBands(bands)
    })
    // The first page number is deliberately not persisted (ADR-058): it belongs to
    // the document being printed, and a remembered value silently shifted the
    // numbers of every later job.
  }

  function close(): void {
    // Dismissing mid-operation would hide the result message (and the print root
    // stays mounted until the job settles), so the dialog closes only at rest.
    if (busy) return
    remember()
    onclose()
  }

  function refuseInvalidRange(): boolean {
    if (!rangeEmpty) return false
    void notify(t('print.rangeInvalid'))
    return true
  }

  /** The basis the current page count was computed from, in the UI language. */
  function geometrySummary(): string {
    // The unit travels with the value (like the font label): a theme's margins are
    // not a number, and `边距 主题 mm` reads as a typo.
    const marginLabel =
      marginMode === 'theme'
        ? t('print.marginsTheme')
        : `${Math.round(marginVerticalMm)}/${Math.round(marginHorizontalMm)} mm`
    const fontLabel =
      printFontSize === 'theme' ? t('print.fontSizeTheme') : `${printFontSize} pt`
    return t('print.pageCountBasis', {
      paper: findPaperLabel(paper),
      orientation: landscape ? t('print.landscape') : t('print.portrait'),
      margin: marginLabel,
      font: fontLabel
    })
  }

  /** Sheet size for the paper select's hover; the visible line was dropped. */
  function paperTip(): string {
    return t('print.paperSize', {
      width: Math.round(pageSize.width * 10) / 10,
      height: Math.round(pageSize.height * 10) / 10
    })
  }

  /**
   * The page-count card's hover: the basis the count was computed from plus the
   * physical sheet. It used to be a visible line under the number; the card now
   * shows only the number and carries the rest in its tooltip (0.18.0).
   */
  function countTip(): string {
    return `${geometrySummary()} · ${findPaperLabel(paper)} ${Math.round(pageSize.width)}×${Math.round(pageSize.height)} mm`
  }

  function findPaperLabel(id: PaperId): string {
    return PAPERS.find((entry) => entry.id === id)?.label ?? id
  }

  /** Forces a fresh measurement: late-loaded fonts or images may change it. */
  async function repaginate(): Promise<void> {
    if (!exported) return
    const html = exported.html
    const target = geometry
    const token = ++paginationToken
    paginating = true
    paginated = null
    try {
      const result = await paginateHtml(html, target)
      if (token === paginationToken) paginated = result
    } catch {
      if (token === paginationToken) paginated = null
    } finally {
      if (token === paginationToken) paginating = false
    }
  }

  /**
   * Switches which pages print.
   *
   * 「自定义」 seeds the box with the whole document when it is still empty — an
   * empty box would read as an error the moment it appears — and puts the caret
   * in it. A box that already holds something is never rewritten, so switching
   * chips back and forth keeps what the user typed.
   */
  async function pickRange(mode: 'all' | 'odd' | 'even' | 'custom'): Promise<void> {
    rangeMode = mode
    if (mode !== 'custom') return
    if (!rangeText.trim() && pageCount > 0) rangeText = `1-${pageCount}`
    await tick()
    rangeInput?.focus()
    rangeInput?.select()
  }

  /** A preset button writes both sides; choosing it also leaves the theme mode. */
  function pickMargin(mode: 'theme' | 'custom', mm?: number): void {
    if (mode === 'theme') {
      marginMode = 'theme'
      return
    }
    marginMode = 'custom'
    if (mm !== undefined) {
      marginVerticalMm = mm
      marginHorizontalMm = mm
    }
  }

  function commitMarginInputs(): void {
    marginMode = 'custom'
    marginVerticalMm = clampMarginMm(marginVerticalMm)
    marginHorizontalMm = clampMarginMm(marginHorizontalMm)
  }

  /**
   * 「自定义」 is the chip that points at the two inputs, so choosing it also puts
   * the caret in the first one. The highlight itself is derived from the active
   * chip, not from this call, so the pair never looks editable when it is not.
   */
  async function focusCustomMargins(): Promise<void> {
    pickMargin('custom')
    await tick()
    verticalInput?.focus()
    verticalInput?.select()
  }

  /** Hover text for the theme chip: its four margins on this sheet, in mm. */
  function themeTip(): string {
    if (!themeFitted.top) return t('print.marginsTheme')
    const mm = (px: number) => Math.round(px / PX_PER_MM)
    return t('print.marginThemeTip', {
      top: mm(themeFitted.top),
      bottom: mm(themeFitted.bottom),
      left: mm(themeFitted.left),
      right: mm(themeFitted.right)
    })
  }

  /** Any edit stops the selection from claiming a template it no longer matches. */
  function touchBands(): void {
    savedPresetId = ''
  }

  /** The three one-click fills; the rule comes with the two titled ones. */
  function applyBuiltInBands(kind: 'none' | 'title' | 'full'): void {
    if (kind === 'none') {
      bands = { header: emptyBand(), footer: emptyBand(), rule: false }
    } else if (kind === 'title') {
      bands = {
        header: { left: '', center: '{title}', right: '' },
        footer: { left: '', center: '{page}', right: '' },
        rule: true
      }
    } else {
      bands = {
        header: { left: '{title}', center: '', right: '{date}' },
        footer: { left: '', center: t('print.bandPageFormat'), right: '' },
        rule: true
      }
    }
    savedPresetId = ''
  }

  function applySavedBands(id: string): void {
    const preset = savedPresets.find((entry) => entry.id === id)
    if (!preset) {
      savedPresetId = ''
      return
    }
    bands = cloneBands(preset.bands)
    savedPresetId = preset.id
  }

  /** Opens the manager panel; `modalFocus` on it supplies focus and the Tab ring. */
  function openBandManager(): void {
    managerOpen = true
  }

  /** The smallest free 「模板 N」 name, so the prompt opens on something useful. */
  function defaultBandName(): string {
    let index = savedPresets.length + 1
    let candidate = t('print.bandNameDefault', { count: index })
    while (savedPresets.some((preset) => preset.name === candidate)) {
      index += 1
      candidate = t('print.bandNameDefault', { count: index })
    }
    return candidate
  }

  async function saveBandPreset(): Promise<void> {
    if (savedPresets.length >= BAND_LIBRARY_LIMIT) {
      void notify(t('print.bandLibraryFull', { max: BAND_LIBRARY_LIMIT }))
      return
    }
    const name = await askText({
      title: t('print.bandSaveTitle'),
      message: t('print.bandSaveMessage'),
      value: defaultBandName(),
      confirmLabel: t('print.bandSaveConfirm'),
      cancelLabel: t('common.cancel'),
      validate: (value) => {
        const trimmed = value.trim()
        if (!trimmed) return t('print.bandNameEmpty')
        if (savedPresets.some((preset) => preset.name === trimmed)) {
          return t('print.bandNameDuplicate')
        }
        return null
      }
    })
    if (name === null) return
    const preset = {
      id: `band-${Date.now().toString(36)}`,
      name: name.trim(),
      bands: cloneBands(bands)
    }
    // Written straight to settings: saving a template must not depend on the user
    // also closing (and thus remembering) the rest of the job. Success is silent —
    // the name appears in the dropdown and the manager list, and the options column
    // is not allowed to carry a message box.
    settings.setPrint({ bandPresets: [preset, ...savedPresets] })
    savedPresetId = preset.id
  }

  async function deleteBandPreset(id: string): Promise<void> {
    const target = savedPresets.find((preset) => preset.id === id)
    if (!target) return
    const answer = await ask({
      title: t('print.bandDeleteTitle'),
      message: t('print.bandDeleteMessage', { name: target.name }),
      buttons: [
        { id: 'delete', label: t('print.bandDeleteConfirm'), kind: 'danger' },
        { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
      ],
      cancelId: 'cancel',
      // Enter deletes here, by explicit request: this dialog is opened from
      // 「删除」 on one row, so it is a confirmation, not a first click. Focus
      // opens on the danger button (Enter = 确定, Esc = 取消) while every other
      // destructive prompt keeps ADR-044's cancel-first behaviour.
      focusId: 'delete'
    })
    if (answer !== 'delete') return
    settings.setPrint({
      bandPresets: savedPresets.filter((preset) => preset.id !== target.id)
    })
    if (savedPresetId === target.id) savedPresetId = ''
  }

  /** Renames one template; its row keeps its place and its bands are untouched. */
  async function renameBandPreset(id: string): Promise<void> {
    const target = savedPresets.find((preset) => preset.id === id)
    if (!target) return
    const name = await askText({
      title: t('print.bandRenameTitle'),
      message: t('print.bandRenameMessage'),
      value: target.name,
      confirmLabel: t('print.bandSaveConfirm'),
      cancelLabel: t('common.cancel'),
      validate: (value) => {
        const trimmed = value.trim()
        if (!trimmed) return t('print.bandNameEmpty')
        // Compare against the OTHER rows: keeping its old name is not a clash.
        if (savedPresets.some((preset) => preset.id !== id && preset.name === trimmed)) {
          return t('print.bandNameDuplicate')
        }
        return null
      }
    })
    if (name === null) return
    settings.setPrint({
      bandPresets: savedPresets.map((preset) =>
        preset.id === id ? { ...preset, name: name.trim() } : preset
      )
    })
  }

  /** 「复刻」 copies the bands under the next free 「<name> 副本」. */
  function duplicateBandPreset(id: string): void {
    if (savedPresets.length >= BAND_LIBRARY_LIMIT) {
      void notify(t('print.bandLibraryFull', { max: BAND_LIBRARY_LIMIT }))
      return
    }
    const target = savedPresets.find((preset) => preset.id === id)
    if (!target) return
    const copy = {
      id: `band-${Date.now().toString(36)}`,
      name: copyName(target.name),
      bands: cloneBands(target.bands)
    }
    // Next to its source, not at the top: a copy is a variant of the row that was
    // duplicated, and inserting it there keeps the dropdown position predictable.
    const at = savedPresets.findIndex((preset) => preset.id === id)
    const next = [...savedPresets]
    next.splice(at + 1, 0, copy)
    settings.setPrint({ bandPresets: next })
    savedPresetId = copy.id
  }

  /**
   * First free 「<name> 副本」 / 「<name> 副本 2」 … The base is clipped so the
   * suffix always survives the 40-character cap; without that, a name at the
   * limit would produce the same candidate for every index and never terminate.
   */
  function copyName(base: string): string {
    const suffix = t('print.bandCopySuffix')
    for (let index = 1; ; index += 1) {
      const tail = index === 1 ? ` ${suffix}` : ` ${suffix} ${index}`
      const head = base.slice(0, Math.max(1, BAND_PRESET_NAME_MAX - tail.length))
      const candidate = `${head}${tail}`
      if (!savedPresets.some((preset) => preset.name === candidate)) return candidate
    }
  }

  /** Token → the word a summary line shows instead. */
  const BAND_TOKEN_KEYS: Record<string, MessageKey> = {
    page: 'print.bandTokenPage',
    pages: 'print.bandTokenPages',
    title: 'print.bandTokenTitle',
    date: 'print.bandTokenDate'
  }

  /**
   * A band's slots as one readable line.
   *
   * `{page}` reads as 页码 since 0.17.2: the raw token (「页脚 {page}」) in the
   * collapsed group looked like a rendering fault, and the token itself is already
   * explained by the field label's tooltip (`print.bandTokens`). Anything that is
   * not a known token stays verbatim, so a user's own `{n}` is still visible.
   */
  function bandLine(band: PrintBand): string {
    return [band.left, band.center, band.right]
      .filter(Boolean)
      .map((slot) =>
        slot.replace(/\{(page|pages|title|date)\}/g, (whole, token: string) =>
          token in BAND_TOKEN_KEYS ? t(BAND_TOKEN_KEYS[token]) : whole
        )
      )
      .join(t('common.listSeparator'))
  }

  /** The same line for any band set, so the manager can describe a template. */
  function bandSummaryOf(target: PrintBands): string {
    const parts: string[] = []
    const header = bandLine(target.header)
    const footer = bandLine(target.footer)
    if (header) parts.push(`${t('print.header')} · ${header}`)
    if (footer) parts.push(`${t('print.footer')} · ${footer}`)
    return parts.length ? parts.join(' · ') : t('print.bandSummaryNone')
  }

  function bandSummary(): string {
    return bandSummaryOf(bands)
  }

  function rangeSummary(): string {
    if (rangeMode === 'all') {
      // The total sheet count lives here now that the sentence under the range
      // field is a tooltip: it is worth seeing without a hover, and the group
      // summary had room for it (0.18.0).
      return pageCount > 0
        ? `${t('print.rangeAll')} · ${t('print.rangePages', { count: pageCount })}`
        : t('print.rangeAll')
    }
    if (rangeEmpty) return t('print.rangeInvalidShort')
    return `${formatPageSpec(selectedPages)} · ${t('print.rangePages', { count: selectedPages.length })}`
  }

  function duplexLabel(): string {
    if (duplex === 'none') return t('print.duplexNone')
    if (duplex === 'long') return t('print.duplexLong')
    if (duplex === 'short') return t('print.duplexShort')
    return t('print.printerDefaultTag')
  }

  function copiesSummary(): string {
    return `${t('print.summaryCopies', { count: copies })} · ${duplexLabel()}`
  }

  function lookSummary(): string {
    const theme =
      printTheme === 'dark'
        ? t('print.summaryThemeDark')
        : printTheme === 'auto'
          ? t('print.summaryThemeAuto')
          : t('print.summaryThemeLight')
    const colour =
      color === 'color'
        ? t('print.summaryColorColor')
        : color === 'grayscale'
          ? t('print.summaryColorGray')
          : t('print.summaryColorDefault')
    return `${theme} · ${colour}${backgroundOn ? ` · ${t('print.summaryBackgroundOn')}` : ''}`
  }

  /**
   * Turns a print/save failure into localized copy. A page-assembly failure has
   * its own text (`PrintError`); a backend failure already names what failed, so
   * it is passed through `errorMessage`; anything else keeps the caller's
   * framing.
   */
  function errorText(error: unknown, fallback: MessageKey): string {
    if (error instanceof PrintError) {
      if (error.kind === 'noContent') return t('print.noContent')
      if (error.kind === 'invalidRange') return t('print.rangeInvalid')
      return t('print.noPrintWindow')
    }
    if (parseBackendError(error)) return errorMessage(error)
    return t(fallback, { error: reasonText(error) })
  }

  async function runPrint(): Promise<void> {
    if (!tab || busy) return
    if (refuseInvalidRange()) return
    busy = true
    holdDialogFocus(panelEl)
    busyAction = 'print'
    try {
      const doc = documentFor(await pages())
      // Persist the chosen printer/paper/margins for both the desktop path and
      // the browser-demo iframe fallback; closing the dialog also remembers, but
      // the fallback used to return before this point.
      remember()
      if (!canPrint) {
        await printViaIframe(doc)
        void notify(t('print.browserFallback'))
        return
      }
      let outcome: { status: string; message: string | null } = { status: 'failed', message: null }
      await withPrintRoot(doc, async () => {
        outcome = await printDocument(payload())
      })
      // Results go through the shared notice dialog: a line inside the options
      // column changed its height on every job and pushed the controls around.
      if (outcome.status === 'succeeded') {
        void notify(
          t('print.done', {
            pages: doc.printed,
            printer: printer || defaultPrinter || t('print.printerSystem')
          })
        )
      } else if (outcome.status === 'printerUnavailable') {
        void notify(t('print.printerUnavailable'))
      } else {
        void notify(t('print.failed', { error: outcome.message ?? outcome.status }))
      }
    } catch (error) {
      void notify(errorText(error, 'print.failed'))
    } finally {
      busy = false
      busyAction = null
    }
  }

  async function savePdf(): Promise<void> {
    if (!tab || busy) return
    if (!isTauri) {
      void notify(t('print.pdfNeedsDesktop'))
      return
    }
    if (refuseInvalidRange()) return
    busy = true
    holdDialogFocus(panelEl)
    try {
      const doc = documentFor(await pages())
      const target = await pickExportFile(`${tab.title}.pdf`, [
        { name: 'PDF', extensions: ['pdf'] }
      ])
      if (!target) return
      remember()
      // Picking a file is not generating one: the button only claims 「生成中」
      // once there is a target to write.
      busyAction = 'pdf'
      await withPrintRoot(doc, () => printToPdf(target, payload()))
      void notify(t('print.pdfSaved', { path: target }))
    } catch (error) {
      // A page-assembly failure has its own localized text; anything else keeps
      // the PDF-specific framing.
      void notify(errorText(error, 'print.pdfFailed'))
    } finally {
      busy = false
      busyAction = null
    }
  }
</script>

{#if open && tab}
  <div
    class="modal-backdrop"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget) close()
    }}
  >
    <div
      class="modal print-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('print.title', { title: tab.title })}
      tabindex="-1"
      bind:this={panelEl}
      use:modalFocus={{ onEscape: close }}
    >
      <div class="modal-head">
        <h2>{t('print.title', { title: tab.title })}</h2>
        <button
          class="icon-btn"
          title={t('common.close')}
          onclick={close}
          disabled={busy}
        >×</button>
      </div>

      <div class="modal-body print-body">
        <!--
          The job's actions open the options column. They used to sit in a
          full-width `.modal-foot` under the body: the buttons were already on
          the left, but the empty right half of that strip still cost the
          preview its height. Now the preview spans both rows and reaches the
          dialog's bottom edge.
        -->
        <div class="print-actions">
          <button class="button" onclick={close} disabled={busy}>{t('common.cancel')}</button>
          <button
            class="button"
            onclick={() => void savePdf()}
            disabled={busy || pageBusy || !isTauri}
            aria-busy={busyAction === 'pdf' || undefined}
          >
            {busyAction === 'pdf' ? t('print.savingPdf') : t('print.savePdf')}
          </button>
          <button
            class="button primary"
            onclick={() => void runPrint()}
            disabled={busy || pageBusy}
            title={t('print.bufferHint')}
            aria-busy={busyAction === 'print' || undefined}
          >
            {busyAction === 'print' ? t('print.printing') : t('print.print')}
          </button>
        </div>

        <div class="print-options">
          <div class="field">
            <label for="print-printer">{t('print.printer')}</label>
            {#if canPrint}
              <select
                id="print-printer"
                bind:value={printer}
                disabled={busy || loadingPrinters}
                title={defaultPrinter || undefined}
              >
                <option value="">
                  {defaultPrinter
                    ? t('print.printerSystemNamed', { name: defaultPrinter })
                    : t('print.printerSystem')}
                </option>
                {#each printers?.printers ?? [] as entry (entry.name)}
                  <option value={entry.name}>
                    {entry.name}
                    {entry.isDefault ? ` · ${t('print.printerDefaultTag')}` : ''}
                  </option>
                {/each}
              </select>
              {#if loadingPrinters}
                <span class="hint">{t('print.loadingPrinters')}</span>
              {:else if (printers?.printers.length ?? 0) === 0}
                <span class="hint">{t('print.printerNone')}</span>
              {/if}
            {:else}
              <span class="hint">{t('print.browserHint')}</span>
            {/if}
          </div>

          {#if isText}
            <div class="alert info">{t('print.plainNote')}</div>
          {/if}

          <div class="field">
            <label for="print-paper">{t('print.paper')}</label>
            <div class="print-paper-row">
              <select id="print-paper" bind:value={paper} disabled={busy} title={paperTip()}>
                {#each PAPERS as entry (entry.id)}
                  <option value={entry.id}>{entry.label}</option>
                {/each}
              </select>
              <div class="segmented">
                <button
                  class:active={!landscape}
                  disabled={busy}
                  onclick={() => (landscape = false)}
                >{t('print.portrait')}</button>
                <button
                  class:active={landscape}
                  disabled={busy}
                  onclick={() => (landscape = true)}
                >{t('print.landscape')}</button>
              </div>
            </div>
          </div>

          <div class="field print-field-row">
            <span class="field-label">{t('print.margins')}</span>
            <!-- Presets first, the editable pair below: the chips are the quick
                 path and the numbers are what 「自定义」 points at. Both rows have
                 a chip called 主题, so each carries a distinguishing aria-label. -->
            <div class="print-chips">
              <button
                class="print-chip"
                class:active={activeMarginPreset === 'theme'}
                disabled={busy}
                title={themeTip()}
                aria-label={`${t('print.margins')} ${t('print.marginsTheme')}`}
                onclick={() => pickMargin('theme')}>{t('print.marginsTheme')}</button>
              {#each MARGIN_PRESETS as preset (preset.id)}
                <button
                  class="print-chip"
                  class:active={activeMarginPreset === preset.id}
                  disabled={busy}
                  title={t('print.marginPresetTip', { mm: preset.mm })}
                  aria-label={`${t('print.margins')} ${t(MARGIN_PRESET_LABEL_KEYS[preset.id] as MessageKey)}`}
                  onclick={() => pickMargin('custom', preset.mm)}
                >{t(MARGIN_PRESET_LABEL_KEYS[preset.id] as MessageKey)}</button>
              {/each}
              <button
                class="print-chip"
                class:active={activeMarginPreset === 'custom'}
                disabled={busy}
                title={t('print.marginCustomTip')}
                aria-label={`${t('print.margins')} ${t('print.marginsCustom')}`}
                onclick={() => void focusCustomMargins()}>{t('print.marginsCustom')}</button>
            </div>
            <!-- The pair only exists while the numbers decide. A theme carries four
                 independent margins (18/20/16/16), which two boxes cannot show, and
                 leaving them filled with a stale custom pair made the column read as
                 「上下 5 / 左右 5」 while the page used the theme's numbers. The four
                 values live in the 主题 chip's tooltip instead (0.17.2). -->
            {#if marginMode !== 'theme'}
              <!-- A risky value is a rim colour plus a tooltip: rendering the
                   sentence inserted a line above the pair and shoved the rest of the
                   column down on every keystroke that crossed 5 mm. -->
              <div
                class="print-margin-inputs"
                class:active={activeMarginPreset === 'custom'}
                class:warn={!!marginWarning}
                title={marginWarning || undefined}
              >
                <label class="print-margin-box">
                  <span>{t('print.marginVertical')}</span>
                  <input
                    bind:this={verticalInput}
                    type="number"
                    min="3"
                    max="50"
                    step="1"
                    bind:value={marginVerticalMm}
                    onchange={commitMarginInputs}
                    disabled={busy}
                    title={marginWarning || undefined}
                    aria-label={t('print.marginVertical')}
                  />
                  <em>mm</em>
                </label>
                <label class="print-margin-box">
                  <span>{t('print.marginHorizontal')}</span>
                  <input
                    type="number"
                    min="3"
                    max="50"
                    step="1"
                    bind:value={marginHorizontalMm}
                    onchange={commitMarginInputs}
                    disabled={busy}
                    title={marginWarning || undefined}
                    aria-label={t('print.marginHorizontal')}
                  />
                  <em>mm</em>
                </label>
              </div>
            {/if}
          </div>

          <div class="field print-field-row">
            <span class="field-label" title={t('print.fontSizeTip')}>{t('print.fontSize')}</span>
            <div class="print-chips">
              <button
                class="print-chip"
                class:active={printFontSize === 'theme'}
                disabled={busy}
                aria-label={`${t('print.fontSize')} ${t('print.fontSizeTheme')}`}
                onclick={() => (printFontSize = 'theme')}>{t('print.fontSizeTheme')}</button>
              {#each PRINT_FONT_SIZES_PT as pt (pt)}
                <button
                  class="print-chip"
                  class:active={printFontSize === pt}
                  disabled={busy}
                  aria-label={`${t('print.fontSize')} ${pt} pt`}
                  onclick={() => (printFontSize = pt)}>{pt} pt</button>
              {/each}
            </div>
          </div>

          <div class="print-summary" title={countTip()}>
            <div class="print-summary-top">
              <span class="print-summary-label">{t('print.pageCountTitle')}</span>
              <!-- One fixed-width slot for every advisory sentence (bands too close
                   to the edge, blocks taller than a sheet). The text lives in the
                   tooltip: two stacked note lines used to change the card's height
                   mid-typing. -->
              <span
                class="print-summary-flag"
                class:on={!!sheetWarnings}
                title={sheetWarnings || undefined}
                aria-label={sheetWarnings || undefined}
                aria-hidden={!sheetWarnings || undefined}
              >⚠</span>
              <span class="print-summary-count">
                {#if pageBusy}
                  <span class="print-summary-computing">{t('print.pageCountComputing')}</span>
                {:else if pageCount > 0}
                  <strong>{pageCount}</strong><span class="print-summary-unit">{t('print.pageCountUnit')}</span>
                {:else}
                  <span class="print-summary-computing">{t('print.noContent')}</span>
                {/if}
              </span>
              <button
                class="button tiny"
                onclick={() => void repaginate()}
                disabled={busy || pageBusy || !exported}
              >{t('print.recalculate')}</button>
            </div>
            {#if rangeMode !== 'all' && sheetsToPrint > 0}
              <div class="print-summary-note">{t('print.willPrintSheets', { count: sheetsToPrint })}</div>
            {/if}
          </div>

          <!--
            Below the page-count card the groups are collapsed: printer, paper,
            margins, size and the page count are what nearly every job touches,
            while the rest is set once. Every summary carries its current value,
            so a collapsed group never hides what is in effect (ADR-060).
          -->
          <details class="print-group" bind:open={openRange}>
            <summary>
              <span class="print-group-name">{t('print.groupRange')}</span>
              <span class="print-group-summary">{rangeSummary()}</span>
            </summary>
            <div class="print-group-body">
              <div class="field">
                <span class="field-label" title={t('print.rangeTip', { count: pageCount || 0 })}>
                  {t('print.range')}
                </span>
                <div class="segmented print-range-chips">
                  <button
                    class:active={rangeMode === 'all'}
                    disabled={busy}
                    onclick={() => (rangeMode = 'all')}>{t('print.rangeAll')}</button>
                  <button
                    class:active={rangeMode === 'odd'}
                    disabled={busy}
                    onclick={() => void pickRange('odd')}>{t('print.rangeOdd')}</button>
                  <button
                    class:active={rangeMode === 'even'}
                    disabled={busy}
                    onclick={() => void pickRange('even')}>{t('print.rangeEven')}</button>
                  <button
                    class:active={rangeMode === 'custom'}
                    disabled={busy}
                    onclick={() => void pickRange('custom')}>{t('print.rangeCustom')}</button>
                </div>
                {#if rangeMode === 'custom'}
                  <!-- One box for every syntax: `1-9`, `1,3,5`, `1-3，7` all parse
                       to the same list, which a from/to pair could not express. -->
                  <input
                    class="print-range-input"
                    type="text"
                    bind:this={rangeInput}
                    bind:value={rangeText}
                    placeholder={t('print.rangeSpecPlaceholder')}
                    title={t('print.rangeSpecTip')}
                    aria-label={t('print.rangeSpecPlaceholder')}
                    disabled={busy}
                  />
                {/if}
              </div>

              <div class="field">
                <span class="field-label" title={t('print.renumberTip')}>
                  {t('print.numbering')}
                </span>
                <div class="print-pagerow">
                  <label class="print-check">
                    <input
                      type="checkbox"
                      checked={renumber}
                      disabled={busy}
                      onchange={(event) => (renumber = event.currentTarget.checked)}
                    />
                    <span>{t('print.renumber')}</span>
                  </label>
                  <!-- The box stays in the row when renumbering is off, disabled and
                       showing the first page actually printed: hiding it made the
                       group jump, and a disabled number is still the answer to
                       「which number goes first」 (ADR-067). -->
                  <input
                    id="print-page-start"
                    type="number"
                    min="1"
                    value={effectivePageStart}
                    disabled={busy || !renumber}
                    title={renumber ? undefined : t('print.renumberTip')}
                    aria-label={t('print.pageStart')}
                    oninput={(event) => (pageStart = Number(event.currentTarget.value) || 1)}
                  />
                </div>
              </div>
            </div>
          </details>

          <details class="print-group" bind:open={openBands}>
            <summary>
              <span class="print-group-name">{t('print.groupHeaderFooter')}</span>
              <span class="print-group-summary">{bandSummary()}</span>
            </summary>
            <div class="print-group-body">
              <!--
                Quick fill sits above the fields it fills: the chips were below
                the footer, so choosing one meant scrolling past both editors and
                then scrolling back to see what it had written.
              -->
              <div class="print-band-presets">
                <span class="field-label">{t('print.bandQuick')}</span>
                <div class="print-chips">
                  <button class="print-chip" disabled={busy} onclick={() => applyBuiltInBands('none')}
                  >{t('print.bandPresetNone')}</button>
                  <button class="print-chip" disabled={busy} onclick={() => applyBuiltInBands('title')}
                  >{t('print.bandPresetTitle')}</button>
                  <button class="print-chip" disabled={busy} onclick={() => applyBuiltInBands('full')}
                  >{t('print.bandPresetFull')}</button>
                </div>
              </div>

              <div class="print-band-editor">
                <span class="field-label" title={t('print.bandTokens')}>{t('print.header')}</span>
                <div class="print-band-row">
                  <input
                    type="text"
                    bind:value={bands.header.left}
                    placeholder={t('print.bandLeft')}
                    oninput={touchBands}
                    disabled={busy}
                    aria-label={`${t('print.header')} ${t('print.bandLeft')}`}
                  />
                  <input
                    type="text"
                    bind:value={bands.header.center}
                    placeholder={t('print.bandCenter')}
                    oninput={touchBands}
                    disabled={busy}
                    aria-label={`${t('print.header')} ${t('print.bandCenter')}`}
                  />
                  <input
                    type="text"
                    bind:value={bands.header.right}
                    placeholder={t('print.bandRight')}
                    oninput={touchBands}
                    disabled={busy}
                    aria-label={`${t('print.header')} ${t('print.bandRight')}`}
                  />
                </div>
                <label class="print-check">
                  <input
                    type="checkbox"
                    checked={bands.rule}
                    disabled={busy || bandIsEmpty(bands.header)}
                    onchange={(event) => {
                      bands.rule = event.currentTarget.checked
                      touchBands()
                    }}
                  />
                  <span>{t('print.bandRule')}</span>
                </label>
              </div>

              <div class="print-band-editor">
                <span class="field-label" title={t('print.bandTokens')}>{t('print.footer')}</span>
                <div class="print-band-row">
                  <input
                    type="text"
                    bind:value={bands.footer.left}
                    placeholder={t('print.bandLeft')}
                    oninput={touchBands}
                    disabled={busy}
                    aria-label={`${t('print.footer')} ${t('print.bandLeft')}`}
                  />
                  <input
                    type="text"
                    bind:value={bands.footer.center}
                    placeholder={t('print.bandCenter')}
                    oninput={touchBands}
                    disabled={busy}
                    aria-label={`${t('print.footer')} ${t('print.bandCenter')}`}
                  />
                  <input
                    type="text"
                    bind:value={bands.footer.right}
                    placeholder={t('print.bandRight')}
                    oninput={touchBands}
                    disabled={busy}
                    aria-label={`${t('print.footer')} ${t('print.bandRight')}`}
                  />
                </div>
              </div>

              <div class="print-band-library">
                <span class="field-label">{t('print.bandSavedLabel')}</span>
                <!-- Manage · pick · save, in that order: the picker applies on change,
                     and the library itself is edited in the panel behind 「管理」. -->
                <div class="print-band-library-row">
                  <button
                    class="button"
                    disabled={busy}
                    title={t('print.bandManageHint')}
                    onclick={openBandManager}
                  >{t('print.bandManage')}</button>
                  <select
                    value={savedPresetId}
                    disabled={busy || savedPresets.length === 0}
                    onchange={(event) => applySavedBands(event.currentTarget.value)}
                    aria-label={t('print.bandSavedLabel')}
                  >
                    <option value="">{savedPresets.length ? t('print.bandPresetPick') : t('print.bandNoSaved')}</option>
                    {#each savedPresets as preset (preset.id)}
                      <option value={preset.id}>{preset.name}</option>
                    {/each}
                  </select>
                  <button
                    class="button"
                    disabled={busy || savedPresets.length >= BAND_LIBRARY_LIMIT}
                    onclick={() => void saveBandPreset()}
                  >{t('print.bandSave')}</button>
                </div>
              </div>
            </div>
          </details>

          <details class="print-group" bind:open={openCopies}>
            <summary>
              <span class="print-group-name">{t('print.groupCopies')}</span>
              <span class="print-group-summary">{copiesSummary()}</span>
            </summary>
            <div class="print-group-body">
              <div class="print-pair">
                <div class="field">
                  <label for="print-copies">{t('print.copies')}</label>
                  <input id="print-copies" type="number" min="1" max="99" bind:value={copies} disabled={busy} />
                </div>
                <div class="field">
                  <label for="print-duplex">{t('print.duplex')}</label>
                  <select id="print-duplex" bind:value={duplex} disabled={busy}>
                    <option value="default">{t('print.printerDefaultTag')}</option>
                    <option value="none">{t('print.duplexNone')}</option>
                    <option value="long">{t('print.duplexLong')}</option>
                    <option value="short">{t('print.duplexShort')}</option>
                  </select>
                </div>
              </div>
            </div>
          </details>

          <details class="print-group" bind:open={openLook}>
            <summary>
              <span class="print-group-name">{t('print.groupLook')}</span>
              <span class="print-group-summary">{lookSummary()}</span>
            </summary>
            <div class="print-group-body">
              <div class="print-pair">
                <div class="field">
                  <label for="print-color">{t('print.color')}</label>
                  <select id="print-color" bind:value={color} disabled={busy}>
                    <option value="default">{t('print.printerDefaultTag')}</option>
                    <option value="color">{t('print.colorColor')}</option>
                    <option value="grayscale">{t('print.colorGray')}</option>
                  </select>
                </div>
                <div class="field">
                  <label for="print-theme">{t('print.theme')}</label>
                  <select id="print-theme" bind:value={printTheme} disabled={busy}>
                    <option value="light">{t('print.themeLight')}</option>
                    <option value="dark">{t('print.themeDark')}</option>
                    <option value="auto">{t('print.themeAuto')}</option>
                  </select>
                </div>
              </div>

              <label class="print-check">
                <input
                  type="checkbox"
                  checked={backgroundOn}
                  disabled={busy || effectiveTheme === 'dark'}
                  onchange={(event) => (background = event.currentTarget.checked)}
                />
                <span>
                  {t('print.background')}
                  <!-- Only the dark palette needs the explanation: there the box is
                       forced on and disabled. Shown inline, so the row stays one
                       line instead of spending a line on a sentence (0.18.0). -->
                  {#if effectiveTheme === 'dark'}
                    <span class="hint">{t('print.backgroundHint')}</span>
                  {/if}
                </span>
              </label>
            </div>
          </details>
        </div>

        <div class="print-preview" bind:clientWidth={previewWidth}>
          {#if previewHtml}
            <iframe
              class="print-preview-frame"
              title={t('print.preview')}
              sandbox="allow-same-origin"
              srcdoc={previewHtml}
            ></iframe>
          {:else if pageBusy}
            <div class="print-preview-empty">{t('print.pageHint')}</div>
          {:else if rangeEmpty}
            <div class="print-preview-empty">{t('print.rangeInvalid')}</div>
          {:else}
            <div class="print-preview-empty">{t('print.noContent')}</div>
          {/if}
        </div>
      </div>

      <!--
        The library's editor. A panel inside this dialog rather than a second route:
        it covers the print controls it is editing without touching the bands on the
        sheet, and closing it is always a no-op for the job.
      -->
      {#if managerOpen}
        <div
          class="print-manager-backdrop"
          role="presentation"
          onclick={(event) => {
            if (event.target === event.currentTarget) managerOpen = false
          }}
        >
          <div
            class="print-manager"
            role="dialog"
            aria-modal="true"
            aria-label={t('print.bandManageTitle')}
            tabindex="-1"
            use:modalFocus={{ onEscape: () => (managerOpen = false) }}
          >
            <div class="print-manager-head">
              <h3>{t('print.bandManageTitle')}</h3>
              <button
                class="icon-btn"
                title={t('common.close')}
                onclick={() => (managerOpen = false)}
              >×</button>
            </div>
            <div class="print-manager-body">
              {#if savedPresets.length === 0}
                <p class="print-manager-empty">{t('print.bandNoSaved')}</p>
              {:else}
                <ul class="print-manager-list">
                  {#each savedPresets as preset (preset.id)}
                    <li class="print-manager-row">
                      <div class="print-manager-text">
                        <span class="print-manager-name" title={preset.name}>{preset.name}</span>
                        <span class="print-manager-detail">{bandSummaryOf(preset.bands)}</span>
                      </div>
                      <div class="print-manager-actions">
                        <button
                          class="button tiny"
                          disabled={busy}
                          onclick={() => void renameBandPreset(preset.id)}
                        >{t('print.bandRename')}</button>
                        <button
                          class="button tiny"
                          disabled={busy}
                          onclick={() => duplicateBandPreset(preset.id)}
                        >{t('print.bandDuplicate')}</button>
                        <button
                          class="button tiny"
                          disabled={busy}
                          onclick={() => void deleteBandPreset(preset.id)}
                        >{t('print.bandDelete')}</button>
                      </div>
                    </li>
                  {/each}
                </ul>
              {/if}
            </div>
          </div>
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  /*
   * The dialog owns a fixed height and hands the remainder to the body, so the
   * preview ends at the dialog's bottom edge. The body used to hard-code
   * `100vh - 190px` to leave room for a full-width `.modal-foot`; with the
   * actions moved into the options column that strip is gone and the same
   * subtraction would only leave the dialog floating short on tall windows
   * (0.20.3).
   */
  .print-modal {
    position: relative;
    width: min(1240px, 100%);
    height: min(calc(100vh - 48px), 816px);
  }

  /*
   * Options sit in a fixed column and the preview takes the rest: the paper
   * proportions are the point of the preview, so nothing else may claim width.
   * Two rows on the left — the action row, then the scrolling options — and the
   * preview spans both, which is what lets it grow into the space the old
   * footer row occupied.
   */
  .print-body {
    display: grid;
    grid-template-columns: 300px minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    gap: 10px 18px;
    align-items: stretch;
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
  }

  /*
   * Right-aligned to the fields' edge (the 4 px keeps it off the options
   * column's scrollbar gutter) and fixed to the top of the column: the options
   * scroll underneath, so the job's primary action never scrolls away.
   */
  .print-actions {
    grid-column: 1;
    grid-row: 1;
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    column-gap: 8px;
    /* The row's height is the options column's budget: if a very narrow window
       ever wraps these three, the second line gets 6 px, not a full gap. */
    row-gap: 6px;
    padding-right: 4px;
  }

  /*
   * Labels never shrink and never wrap. A squeezed button used to grow the
   * action row, which took that height straight out of the scrolling options
   * column below it; 「保存为 PDF…」 plus a long busy label could not fit the
   * 296 px column at all. The busy labels are short now, and this makes the
   * failure impossible in any language instead of merely unlikely.
   */
  .print-actions .button {
    flex: 0 0 auto;
    white-space: nowrap;
  }

  .print-options {
    grid-column: 1;
    grid-row: 2;
    display: flex;
    flex-direction: column;
    /* 5 px, not 8: the column is a height budget (ADR-063), and nine blocks
       mean eight gaps — 64 px of empty space at the old value. */
    gap: 5px;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    padding-right: 4px;
  }

  /*
   * Flex children shrink by default; without this the rows lose their height as
   * soon as the column overflows and every collapsed group collapses to its
   * border instead of scrolling.
   */
  .print-options > * {
    flex: 0 0 auto;
  }

  .print-options :global(.field) {
    gap: 4px;
  }

  /*
   * A field whose label shares the line with its chips (页边距, 打印字号).
   *
   * The label used to own a row of its own in a 300 px column, which cost ~21 px
   * per field for two characters of text. The chips are the only interactive part,
   * so they take the rest of the line and wrap inside themselves if they must; the
   * margin pair, when it is shown, starts a line of its own.
   */
  .print-options :global(.field.print-field-row) {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
  }

  /* A zero basis, not `auto`: with `flex-wrap` on the row the line breaks on the
     *hypothetical* size, so `auto` (the chips' full text width) pushed the whole
     chip strip onto a line of its own instead of letting it wrap inside itself —
     the font row grew from one line to two. */
  .print-field-row .print-chips {
    flex: 1 1 0;
    min-width: 0;
  }

  .print-field-row .print-margin-inputs {
    flex: 1 0 100%;
  }

  .print-pair {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 10px;
  }

  .print-paper-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  /* The number is the whole field: the box no longer has an echo line beside it,
     and a stretched 179 px input read as a text field that lost its label. */
  .print-pagerow {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  /* Only the number box takes the 88 px width: the checkbox lives in the same
     row since 0.18.0, and a bare `.print-pagerow input` selector stretched it to
     88 px too, which pushed its label 90 px away from the tick. */
  .print-pagerow input[type='number'] {
    flex: 0 0 auto;
    width: 88px;
  }

  /* The page-number checkbox sits beside the box, not under it, and on the box's
     centre line: `flex-start` is right for a check with a multi-line note, but
     here it left the box floating 5 px above the middle of a 32 px input. */
  .print-pagerow .print-check {
    flex: 1 1 auto;
    min-width: 0;
    align-items: center;
  }

  /*
   * Four chips share the 300 px column, so they get an equal share instead of
   * their text width: 仅奇数 / 仅偶数 / 自定义 are longer than the old pair, and a
   * locale with longer labels would otherwise push the row past the column.
   */
  .print-range-chips {
    display: flex;
    width: 100%;
  }

  .print-range-chips button {
    flex: 1 1 0;
    min-width: 0;
    padding: 0 4px;
  }

  .print-pagerow .print-check input {
    margin-top: 0;
  }

  /*
   * Presets share the label's line; the numeric pair wraps to a line of its own
   * (`flex-basis: 100%` above). The pair is only shown in custom mode, and a
   * five-button segmented control in a 300 px column was unreadable.
   */
  .print-margin-inputs {
    display: flex;
    gap: 10px;
  }

  /* 「自定义」 lights the pair it points at, so the highlight is derived from the
     active chip and never from a separate flag. */
  .print-margin-inputs.active {
    border: 1px solid var(--accent);
    border-radius: 8px;
    background: var(--accent-soft, transparent);
    padding: 5px 7px;
    margin: -5px -7px;
  }

  /* Risky custom margins: the rim turns amber and the sentence moves to the
     inputs' tooltip, so crossing 5 mm while typing never re-flows the column. */
  .print-margin-inputs.warn {
    border-color: var(--warning, #8a6100);
    background: color-mix(in srgb, var(--warning, #8a6100) 8%, transparent);
  }

  .print-margin-box {
    display: flex;
    align-items: center;
    gap: 5px;
    flex: 1;
    min-width: 0;
    font-size: 12px;
    color: var(--text-muted);
  }

  .print-margin-box input {
    width: 100%;
    min-width: 0;
  }

  .print-margin-box em {
    font-style: normal;
    color: var(--text-faint);
  }

  .print-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 3px;
  }

  /*
   * 2 px / 7 px instead of 3 px / 9 px: five font chips plus their label have to
   * fit one 300 px line, and the padding was the only slack left.
   */
  .print-chip {
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--bg-subtle);
    color: var(--text-muted);
    padding: 2px 7px;
    font-size: 12px;
    line-height: 1.5;
    cursor: pointer;
    white-space: nowrap;
  }

  .print-chip:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--text);
  }

  .print-chip.active {
    background: var(--accent-soft, var(--bg-subtle));
    border-color: var(--accent);
    color: var(--accent);
    font-weight: 600;
  }

  .print-chip:disabled {
    opacity: 0.55;
    cursor: default;
  }

  /* Page-count summary: number first, the inputs that produced it underneath. */
  .print-summary {
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg-subtle);
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .print-summary-top {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }

  .print-summary-label {
    font-size: 12px;
    color: var(--text-muted);
  }

  /*
   * One fixed footprint for every advisory sentence. The slot is always laid out
   * (hidden when clean) so the card keeps exactly one height while margins or
   * bands are typed, and the text itself only ever appears as a tooltip.
   */
  .print-summary-flag {
    flex: none;
    width: 12px;
    font-size: 12px;
    line-height: 1;
    color: var(--warning, #8a6100);
    cursor: help;
    visibility: hidden;
  }

  .print-summary-flag.on {
    visibility: visible;
  }

  .print-summary-count {
    margin-left: auto;
    display: flex;
    align-items: baseline;
    gap: 2px;
  }

  .print-summary-count strong {
    font-size: 22px;
    line-height: 1;
    font-variant-numeric: tabular-nums;
  }

  .print-summary-unit {
    font-size: 12px;
    color: var(--text-muted);
  }

  .print-summary-computing {
    font-size: 12px;
    color: var(--text-faint);
  }

  .print-summary-note {
    font-size: 11px;
    color: var(--text-muted);
    border-top: 1px dashed var(--border);
    padding-top: 4px;
  }

  .button.tiny {
    height: 24px;
    padding: 0 9px;
    font-size: 11px;
  }

  .print-paper-row select {
    flex: 1;
    min-width: 84px;
  }

  .print-check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 12px;
    line-height: 1.5;
    cursor: pointer;
  }

  .print-check input {
    margin-top: 2px;
  }

  /* A check's note shares its line (the dark-palette background note); it used to
     claim a line of its own, which is why the row grew by 17 px. */
  .print-check .hint {
    margin-left: 6px;
  }

  /* Collapsed groups: name on the left, current value on the right. */
  .print-group {
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg-subtle);
    overflow: hidden;
  }

  .print-group > summary {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 5px 10px;
    cursor: pointer;
    font-size: 12px;
    list-style: none;
    user-select: none;
  }

  .print-group > summary::-webkit-details-marker {
    display: none;
  }

  .print-group > summary::before {
    content: '▸';
    color: var(--text-faint);
    font-size: 10px;
    transition: transform 0.12s ease;
  }

  .print-group[open] > summary::before {
    transform: rotate(90deg);
  }

  .print-group-name {
    color: var(--text);
    font-weight: 600;
    white-space: nowrap;
  }

  .print-group-summary {
    margin-left: auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: right;
    color: var(--text-faint);
    font-size: 11px;
  }

  .print-group-body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 2px 10px 10px;
  }

  /* Three slots across the sheet: left / centre / right of the margin band. */
  .print-band-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr);
    gap: 6px;
  }

  .print-band-row input {
    min-width: 0;
    font-size: 12px;
  }

  .print-band-editor {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .print-band-presets,
  .print-band-library {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  /*
   * One 32 px row: `管理` / `存模板` used to be `.button.tiny` (24 px, 11 px type)
   * next to a full-size `<select>`, so the block read as two shrunken buttons on a
   * different baseline from the picker between them (0.17.2).
   */
  .print-band-library-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .print-band-library-row select {
    flex: 1;
    min-width: 0;
    height: 32px;
    padding: 0 8px;
    font-size: 13px;
  }

  /* Manage and save keep their natural width; only the picker gives way. */
  .print-band-library-row .button {
    flex: none;
  }

  /*
   * The library editor. Absolute inside the print dialog so it covers the controls
   * it edits, and its own backdrop swallows clicks that would otherwise land on the
   * sheet settings behind it.
   */
  .print-manager-backdrop {
    position: absolute;
    inset: 0;
    z-index: 5;
    display: grid;
    place-items: center;
    padding: 24px;
    border-radius: 12px;
    background: rgba(15, 23, 42, 0.35);
  }

  .print-manager {
    width: min(460px, 100%);
    max-height: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: var(--shadow);
  }

  .print-manager-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px 10px 14px;
    border-bottom: 1px solid var(--border);
  }

  .print-manager-head h3 {
    flex: 1;
    margin: 0;
    font-size: 13px;
    font-weight: 650;
  }

  .print-manager-body {
    padding: 8px;
    overflow-y: auto;
  }

  .print-manager-empty {
    margin: 0;
    padding: 18px 10px;
    text-align: center;
    color: var(--text-faint);
    font-size: 12px;
  }

  .print-manager-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .print-manager-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 8px;
    border-radius: 6px;
  }

  .print-manager-row:hover {
    background: var(--bg-subtle);
  }

  /*
   * Rename · duplicate · delete, all 24 px and on one line. The row keeps the
   * name/time column flexible so a long template name ellipsises instead of
   * pushing the buttons out of the 460 px panel.
   */
  .print-manager-actions {
    flex: 0 0 auto;
    display: flex;
    gap: 4px;
  }

  .print-manager-text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .print-manager-name,
  .print-manager-detail {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .print-manager-name {
    font-size: 12px;
  }

  .print-manager-detail {
    font-size: 11px;
    color: var(--text-faint);
  }

  .print-preview {
    grid-column: 2;
    /* Both rows: the sheet preview runs the full height of the body, top to
       bottom, instead of stopping where the old footer row began. */
    grid-row: 1 / span 2;
    position: relative;
    min-width: 0;
    height: 100%;
    overflow: hidden;
  }

  .print-preview-frame {
    width: 100%;
    height: 100%;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg-subtle);
  }

  .print-preview-empty {
    display: grid;
    place-items: center;
    height: 100%;
    border: 1px dashed var(--border);
    border-radius: 8px;
    color: var(--text-faint);
    font-size: 12px;
  }

  /*
   * One column: the three blocks stack in reading order — options, preview,
   * then the actions (they open the two-column left column, which would put the
   * buttons above the fields here). `display: contents` would be shorter, but
   * the explicit placement above already needs an override per item.
   */
  @media (max-width: 900px) {
    .print-modal {
      /* The grid handles the height; a fixed dialog would only add scrolling. */
      height: auto;
    }

    .print-body {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto;
      /* One column: the whole form scrolls as one, as before, so the options
         column is never squeezed into overlapping the preview. */
      overflow: auto;
    }

    .print-actions {
      grid-column: 1;
      grid-row: auto;
      order: 3;
    }

    .print-options {
      grid-column: 1;
      grid-row: auto;
      order: 1;
      /* The base rule sets min-height: 0 for the scrolling column; in one column
         that let the grid squeeze it to the leftover height and spill the fields
         over the preview. Keep its natural height and let the body scroll. */
      min-height: auto;
      overflow-y: visible;
    }

    .print-preview {
      grid-column: 1;
      grid-row: auto;
      order: 2;
      height: 52vh;
    }
  }
</style>
