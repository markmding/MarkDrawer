<script lang="ts">
  // MARK#EZVE.COM
  import { basicSetup } from 'codemirror'
  import { Compartment, EditorSelection, EditorState } from '@codemirror/state'
  import { EditorView } from '@codemirror/view'
  import { untrack } from 'svelte'
  import { rememberHandoff, takeHandoff, type CaretRange, type Handoff } from '../editor/caret-bridge'
  import { codeHighlighting, sourceEditorTheme } from '../editor/code-theme'
  import { matchLanguage, markdownSource } from '../editor/languages'
  import { CodeFindEngine, findHighlightExtension } from '../editor/find-codemirror'
  import { registerFindEngine, unregisterFindEngine } from '../editor/find.svelte'
  import { createCodeTextOpsEngine, registerTextOpsEngine, unregisterTextOpsEngine } from '../editor/text-ops-engine.svelte'
  import { extractHeadings, GOTO_HEADING_EVENT } from '../markdown/headings'

  let {
    value,
    filename = '',
    tabId = '',
    onchange = () => {},
    onblur,
    readonly = false,
    /** Tab is visible and this surface is the one on screen. */
    visible = true,
    /** Visible surface of the active tab; hidden panes must not own global slots. */
    active = true,
    onready,
    onbeforeupdate
  }: {
    value: string
    /** Used to pick syntax highlighting (css, js, json, …). */
    filename?: string
    /** Tab id for the caret hand-off; empty for the read-only split mirror. */
    tabId?: string
    onchange?: (next: string) => void
    onblur?: () => void
    readonly?: boolean
    /** False while 预览/分栏 is on screen; the buffer is not synced then. */
    visible?: boolean
    /** False for a pane that is mounted but hidden; it must not own find/text ops. */
    active?: boolean
    /** Exposes the CodeMirror instance for split-view scroll sync. */
    onready?: (view: EditorView | null) => void
    /** Called right before the mirror content is rewritten. */
    onbeforeupdate?: () => void
  } = $props()

  let host = $state<HTMLDivElement>()
  let view = $state<EditorView | null>(null)
  /** Rebuilds the document with a clean undo stack (see `resetDocument`). */
  let buildState: ((doc: string, selection?: EditorSelection) => EditorState) | null = null
  /**
   * Markdown offset of the line at the top of the viewport (ADR-081).
   *
   * Tracked from scroll events because a hidden pane is `display: none` and its
   * `scrollTop` already reads 0 by the time the hand-off is reported. `0` means
   * "top of the document, or never measured" and is never reported as an
   * anchor: there it would only override a caret further down.
   */
  let viewportTop = 0
  /**
   * True while text from 预览 is being written into this buffer. That pull is
   * not an edit: taking its echo would write the same text back through
   * `onchange` and mark the tab dirty on a plain switch.
   */
  let syncing = false

  /** Records the offset of the line at the top of the viewport. */
  function trackViewport(instance: EditorView): void {
    const base = instance.scrollDOM.getBoundingClientRect()
    if (base.height === 0) return
    // CodeMirror lays the text out to the right of its gutter, so the scroller's
    // own left edge can be outside the content and `posAtCoords` returns null.
    const content = instance.contentDOM.getBoundingClientRect()
    const pos = instance.posAtCoords({
      x: content.left + 4,
      y: Math.max(base.top, content.top) + 1
    })
    if (pos == null) return
    viewportTop = instance.state.doc.lineAt(pos).from
  }

  /** Clamps a Markdown range onto the current document. */
  function selectionFor(range: CaretRange, length: number): EditorSelection {
    const from = Math.max(0, Math.min(range.from, length))
    const to = Math.max(from, Math.min(range.to, length))
    return EditorSelection.single(from, to)
  }

  /** The smallest single change that turns `current` into `next`. */
  function diffBounds(
    current: string,
    next: string
  ): { start: number; oldEnd: number; newEnd: number } {
    let start = 0
    const minLength = Math.min(current.length, next.length)
    while (start < minLength && current[start] === next[start]) start += 1
    let oldEnd = current.length
    let newEnd = next.length
    while (oldEnd > start && newEnd > start && current[oldEnd - 1] === next[newEnd - 1]) {
      oldEnd -= 1
      newEnd -= 1
    }
    return { start, oldEnd, newEnd }
  }

  /**
   * Writes newer text from 预览 into this buffer as an ordinary transaction.
   *
   * The old implementation rebuilt the `EditorState`, which lands on the newest
   * text but clears the undo stack — so Ctrl+Z in 源码 could not step back over
   * an edit made in the other surface. A transaction keeps that history; the
   * undo entry is exactly the change the other surface made (ADR-081). The
   * dispatch fires `onchange`, and `syncing` swallows that echo so a plain
   * switch still never marks the tab dirty or rewrites the file.
   */
  function pullText(instance: EditorView, next: string, range?: CaretRange): void {
    const current = instance.state.doc.toString()
    const selection = range ? selectionFor(range, next.length) : undefined
    syncing = true
    try {
      if (current !== next) {
        const { start, oldEnd, newEnd } = diffBounds(current, next)
        instance.dispatch({
          changes: { from: start, to: oldEnd, insert: next.slice(start, newEnd) },
          ...(selection ? { selection } : {})
        })
      } else if (selection) {
        // The buffer already holds this text; only the caret has to move.
        instance.dispatch({ selection })
      }
    } finally {
      syncing = false
    }
  }

  /**
   * Replaces the whole buffer in a fresh state.
   *
   * Used when the text was replaced by something this surface never saw — an
   * external reload, a conflict resolution or an encoding re-open. Those edits
   * are not a continuation of what the user typed here, so the undo stack
   * belongs to text that no longer exists and is dropped. A 预览 → 源码
   * hand-off does **not** come through here; it is a transaction (see
   * `pullText`) so Ctrl+Z can step back over the other surface's edit.
   */
  function resetDocument(instance: EditorView, next: string, range?: CaretRange): void {
    if (!buildState) return
    const selection = range ? selectionFor(range, next.length) : undefined
    const scrollTop = instance.scrollDOM.scrollTop
    instance.setState(buildState(next, selection))
    instance.scrollDOM.scrollTop = scrollTop
  }

  /**
   * Places the hand-off caret and restores the reading position.
   *
   * The anchor wins over the caret when both are known: someone who only
   * scrolled to read a later section must not be thrown back to an editing
   * position they had already left on screen (ADR-081). Without an anchor this
   * is the old caret-only behaviour.
   */
  function revealHandoff(instance: EditorView, hint: Handoff): void {
    const length = instance.state.doc.length
    if (hint.caret) instance.dispatch({ selection: selectionFor(hint.caret, length) })
    if (hint.anchor != null) {
      const anchor = Math.max(0, Math.min(hint.anchor, length))
      instance.dispatch({ effects: EditorView.scrollIntoView(anchor, { y: 'start' }) })
    } else if (hint.caret) {
      const from = Math.max(0, Math.min(hint.caret.from, length))
      instance.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'center' }) })
    }
    instance.focus()
  }

  /**
   * The 分栏 mirror follows the rich editor on every keystroke. It is a
   * read-only copy with no undo of its own, so a minimal replace keeps its
   * scroll position and avoids re-creating the viewport on each tick.
   */
  function patchMirror(instance: EditorView, next: string): void {
    const current = instance.state.doc.toString()
    if (current === next) return
    const { start, oldEnd, newEnd } = diffBounds(current, next)
    onbeforeupdate?.()
    const scroll = instance.scrollDOM.scrollTop
    instance.dispatch({
      changes: { from: start, to: oldEnd, insert: next.slice(start, newEnd) }
    })
    instance.scrollDOM.scrollTop = scroll
  }

  $effect(() => {
    if (!host) return
    const initial = untrack(() => value)
    const markdownFile = !filename || /\.(md|markdown)$/i.test(filename)
    const languageSlot = new Compartment()
    const build = (doc: string, selection?: EditorSelection): EditorState =>
      EditorState.create({
        doc,
        selection,
        extensions: [
          basicSetup,
          // Shell colours come from the theme variables (`--bg`, `--text`, …)
          // and code tokens from `--tok-*`, so a palette switch repaints the
          // source view along with the rest of the app.
          sourceEditorTheme,
          codeHighlighting,
          findHighlightExtension,
          languageSlot.of(markdownFile ? markdownSource : []),
          EditorView.lineWrapping,
          EditorState.readOnly.of(readonly),
          EditorView.editable.of(!readonly),
          EditorView.updateListener.of((update) => {
            // `syncing` marks the hand-off pull from 预览: the tab already holds
            // that text, so echoing it back would mark a plain mode switch dirty.
            if (update.docChanged && !readonly && !syncing) onchange(update.state.doc.toString())
          }),
          EditorView.domEventHandlers({
            blur: () => {
              onblur?.()
            }
          })
        ]
      })
    buildState = build
    // A 预览 → 源码 switch leaves a hand-off hint; use it for the very first
    // document so neither the caret nor the reading position starts at the top.
    const hint = untrack(() => (visible && active && !readonly ? takeHandoff(tabId) : null))

    const instance = new EditorView({
      parent: host,
      state: build(initial, hint?.caret ? selectionFor(hint.caret, initial.length) : undefined)
    })
    view = instance
    onready?.(instance)
    const onScroll = (): void => trackViewport(instance)
    instance.scrollDOM.addEventListener('scroll', onScroll, { passive: true })

    let cancelled = false
    if (!markdownFile && filename) {
      const description = matchLanguage(filename)
      if (description) {
        void description
          .load()
          .then((language) => {
            if (!cancelled) {
              instance.dispatch({ effects: languageSlot.reconfigure(language) })
            }
          })
          .catch(() => {
            // Unknown/failed language: keep plain text.
          })
      }
    }
    if (hint) {
      requestAnimationFrame(() => {
        if (cancelled) return
        revealHandoff(instance, hint)
      })
    }

    return () => {
      cancelled = true
      instance.scrollDOM.removeEventListener('scroll', onScroll)
      instance.destroy()
      if (view === instance) view = null
      buildState = null
      onready?.(null)
    }
  })

  /**
   * Global slots (find bar, text ops, outline jumps) belong to the visible
   * surface only. Every open tab keeps its own pane mounted, so registering
   * unconditionally would let a hidden tab steal them from the one on screen.
   */
  $effect(() => {
    const instance = view
    if (!instance || !active) return
    // Dev-only probe: the audit scripts read the real CodeMirror selection
    // (a DOM-range offset is not a document offset, because line breaks are
    // element boundaries, not characters). `__markDrawerSourceViewport` exposes
    // the tracked reading position so the ADR-081 re-measure can compare it with
    // the line actually on screen after a switch.
    if (import.meta.env.DEV && !readonly) {
      ;(window as Window & { __markDrawerSource?: EditorView | null }).__markDrawerSource = instance
      ;(
        window as Window & { __markDrawerSourceViewport?: () => number }
      ).__markDrawerSourceViewport = () => viewportTop
    }
    // Only the editable instance answers the find bar; the split mirror is a
    // read-only copy of the same text.
    const finder = readonly ? null : new CodeFindEngine(instance)
    if (finder) registerFindEngine(finder)
    // Text-ops surface for this buffer. Read-only mirrors do not register,
    // so the editable surface (preview rich editor in split, the source editor
    // in source mode, or the plain-text tab) owns the single text-ops slot.
    const textOps = !readonly
      ? createCodeTextOpsEngine(
          'code',
          () => instance.state.doc.toString(),
          (text) => {
            instance.dispatch({ changes: { from: 0, to: instance.state.doc.length, insert: text } })
          },
          true,
          () => {
            const selection = instance.state.selection.main
            return { from: selection.from, to: selection.to }
          }
        )
      : null
    if (textOps) registerTextOpsEngine(textOps)

    // Outline clicks: jump to the same heading in the source text. The line
    // numbers are recomputed from the current document, so they stay correct
    // even if the tab changed since the outline was rendered.
    const onGoto = (event: Event) => {
      const index = (event as CustomEvent<{ index?: number }>).detail?.index
      if (typeof index !== 'number') return
      const heading = extractHeadings(instance.state.doc.toString())[index]
      if (!heading) return
      const lineNo = Math.min(heading.line + 1, instance.state.doc.lines)
      const line = instance.state.doc.line(lineNo)
      instance.dispatch({
        selection: { anchor: line.from },
        effects: EditorView.scrollIntoView(line.from, { y: 'start' })
      })
      instance.focus()
    }
    if (!readonly) window.addEventListener(GOTO_HEADING_EVENT, onGoto)

    return () => {
      // Hand the bar back before the view goes away, so `unregister` can still
      // clear its decorations.
      if (finder) unregisterFindEngine(finder)
      if (textOps) unregisterTextOpsEngine(textOps)
      if (!readonly) window.removeEventListener(GOTO_HEADING_EVENT, onGoto)
      finder?.destroy()
      const probe = window as Window & { __markDrawerSource?: EditorView | null }
      if (probe.__markDrawerSource === instance) probe.__markDrawerSource = null
    }
  })

  // 预览 → 源码: consume the hand-off the rich surface reported when it was
  // hidden. Text it changed while this pane was hidden is pulled in as a
  // transaction, so Ctrl+Z steps back over that edit like one made here — the
  // asymmetry ADR-025 used to accept is gone (ADR-081). `resetDocument` still
  // owns the external-reload case below, where the old history is meaningless.
  // The rich surface reports on its own hide effect, and sibling effects are
  // not ordered against this one, so the hint is also retried on the next frame.
  $effect(() => {
    const instance = view
    if (!instance || !visible || !active || readonly) return
    let cancelled = false
    const apply = () => {
      if (cancelled || view !== instance) return
      const hint = takeHandoff(tabId)
      if (!hint) return
      const next = untrack(() => value)
      pullText(instance, next, hint.caret ?? undefined)
      revealHandoff(instance, hint)
    }
    apply()
    const frame = requestAnimationFrame(apply)
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  })

  // 源码 → 预览: report the caret and the reading position before this surface
  // is hidden so the rich editor can land on the same place. Only the
  // visibility edge is used; a tab switch keeps the caret where the user left
  // it and must not re-seed the other surface.
  let lastVisible: boolean | null = null
  $effect(() => {
    const now = visible
    const previous = lastVisible
    lastVisible = now
    if (previous === null || previous === now || now) return
    const instance = view
    if (!instance || readonly || !tabId) return
    const selection = instance.state.selection.main
    rememberHandoff(tabId, {
      caret: { from: selection.from, to: selection.to },
      anchor: viewportTop > 0 ? viewportTop : null
    })
  })

  // While this pane is hidden its buffer is not needed: the rich editor owns
  // the document and the pane is re-seeded when it is shown again. This also
  // keeps a preview keystroke from rewriting a `display: none` CodeMirror on
  // every 250 ms tick. A pull from the hand-off above is a transaction, so it
  // keeps undo; what lands here is a document this surface never saw (external
  // reload, conflict resolution, encoding re-open), where rebuilding is right.
  $effect(() => {
    const next = value
    const instance = view
    if (!instance || !visible) return
    const timer = setTimeout(() => {
      if (!view || instance.state.doc.toString() === next) return
      if (readonly) {
        patchMirror(instance, next)
        return
      }
      const selection = instance.state.selection.main
      resetDocument(instance, next, { from: selection.from, to: selection.to })
    }, 250)
    return () => clearTimeout(timer)
  })
</script>

<div class="source-host" bind:this={host}></div>
