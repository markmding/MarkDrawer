<script lang="ts">
  // MARK#EZVE.COM
  //
  // The rich (Milkdown/Crepe) editing surface. It is one of two independent
  // surfaces: 源码 owns a CodeMirror document and this one owns a ProseMirror
  // document, and `Tab.content` is the only thing they share. Neither surface
  // may depend on the other being healthy — a failed or slow Crepe build must
  // never make 源码 unreachable (the shell switches modes without touching
  // this component).
  import { Crepe } from '@milkdown/crepe'
  import '@milkdown/crepe/theme/common/style.css'
  import '@milkdown/crepe/theme/frame.css'
  import { blockConfig } from '@milkdown/kit/plugin/block'
  import {
    commandsCtx,
    editorStateOptionsCtx,
    editorViewCtx,
    nodeViewCtx,
    prosePluginsCtx,
    serializerCtx
  } from '@milkdown/kit/core'
  import { TextSelection } from '@milkdown/kit/prose/state'
  import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view'
  import type { EditorView as SourceEditorView } from '@codemirror/view'
  import { upload, uploadConfig } from '@milkdown/kit/plugin/upload'
  import {
    addBlockTypeCommand,
    clearTextInCurrentBlockCommand,
    codeBlockSchema,
    headingIdGenerator,
    toggleEmphasisCommand,
    toggleInlineCodeCommand,
    toggleStrongCommand,
    wrapInBulletListCommand,
    wrapInOrderedListCommand
  } from '@milkdown/kit/preset/commonmark'
  import { insertTableCommand, toggleStrikethroughCommand } from '@milkdown/kit/preset/gfm'
  import { replaceAll } from '@milkdown/kit/utils'
  import { untrack } from 'svelte'
  import {
    releaseEditorActionHandler,
    setEditorActionHandler,
    type EditorAction
  } from '../editor/actions'
  import {
    changeListType,
    convertTextblock,
    wrapInBlockquote
  } from '../editor/block-convert'
  import {
    createUploader,
    persistAttachment,
    resolveAttachmentUrl
  } from '../editor/attachments'
  import { calloutPlugin } from '../editor/callout'
  import {
    codeBlockEditorTheme,
    codeHighlighting,
    codeLanguages
  } from '../editor/code-theme'
  import { findHighlightExtension } from '../editor/find-codemirror'
  import { findDecorationsPlugin, ProseFindEngine } from '../editor/find-prosemirror'
  import { registerFindEngine, unregisterFindEngine } from '../editor/find.svelte'
  import {
    blockPositionForOffset,
    rememberHandoff,
    takeHandoff,
    type CaretRange,
    type Handoff
  } from '../editor/caret-bridge'
  import { createRichTextOpsEngine, registerTextOpsEngine, unregisterTextOpsEngine } from '../editor/text-ops-engine.svelte'
  import { frontmatterPlugin } from '../editor/frontmatter-view'
  import { nodeSchemaPatches } from '../editor/schema-patches'
  import { patchLinkSerialization, patchTaskMarkerSerialization } from '../editor/serializer'
  import {
    cycleTaskStatus,
    handleTaskPointerDown,
    taskDoingInputRule
  } from '../editor/task-list'
  import { normalizeForRoundTrip, restoreTrailingNewlines } from '../markdown/normalize'
  import { debugSince, debugTime, mark } from '../perf'
  import { GOTO_HEADING_EVENT } from '../markdown/headings'
  import {
    frontmatterBody,
    frontmatterEntries,
    splitFrontmatter
  } from '../markdown/frontmatter'
  import {
    createSplitScrollSync,
    type SplitScrollSync
  } from '../editor/split-sync'
  import {
    refreshVirtualBlocks,
    restoreVirtualBlocks,
    virtualBlockNodeViews
  } from '../editor/virtual-blocks'
  import { t } from '../i18n'
  import { renderMermaidSvg } from '../mermaid'
  import { tabs, type Tab } from '../stores/tabs.svelte'
  import { settings } from '../stores/settings.svelte'
  import LazySourceView from './LazySourceView.svelte'

  const MERMAID_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="6" height="5" rx="1"/><rect x="15" y="15" width="6" height="5" rx="1"/><path d="M9 6.5h4a3 3 0 0 1 3 3V15"/></svg>`

  /** ProseMirror key prefix of Milkdown's heading-id plugin (see the config). */
  const HEADING_ID_PLUGIN_KEY = 'MILKDOWN_HEADING_ID'
  /**
   * How long the hand-off keeps re-aligning the preview after 源码 → 预览.
   *
   * The pane is shown in one frame, its saved offset comes back in the next, and
   * 分块渲染 then swaps detached placeholders for real blocks over a few more —
   * every swap moves the target block, and the total height barely changes
   * meanwhile, so the loop keeps going while the block is still off the top of
   * the viewport instead of watching `scrollHeight`. Alignment is idempotent, so
   * the minimum count is only there to outlast the first late swaps; the cap
   * keeps a pathological document from yanking the view forever. A wheel or a
   * click stops it immediately, because by then the user is scrolling.
   */
  const HANDOFF_MIN_FRAMES = 5
  const HANDOFF_MAX_FRAMES = 12
  /**
   * `Plugin.key` is set at runtime by prosemirror-state but is missing from its
   * published typings, so read both shapes defensively.
   */
  function prosePluginKey(plugin: unknown): string | undefined {
    const probe = plugin as { key?: string; spec?: { key?: { key?: string } } }
    return probe.key ?? probe.spec?.key?.key
  }

  let { tab, active = true }: { tab: Tab; active?: boolean } = $props()
  let host = $state<HTMLDivElement>()
  let proseView = $state<ProseEditorView | null>(null)
  let sourceView = $state<SourceEditorView | null>(null)
  let splitSync: SplitScrollSync | null = null
  let crepeRef: Crepe | null = null
  /** Bumped to force a rebuild (front matter edited in 源码). */
  let editorEpoch = $state(0)
  /** Menu action handler owned by this pane; only the active pane installs it. */
  let actionHandler = $state<((action: EditorAction) => boolean) | null>(null)
  /** Markdown the mounted editor currently represents, YAML block included. */
  let editorSnapshot = ''
  /** Body-only snapshot already normalized; skips a second full-doc pass. */
  let snapshotBody = ''
  /** Raw YAML block the mounted editor was built with. */
  let editorYaml = ''
  let editorFrontmatter = ''
  let lastScrollTop = 0
  /**
   * ProseMirror position at the top of the viewport, tracked while the pane is
   * on screen (`0` = not measured, or the document start). A hidden pane is
   * `display: none` and cannot be measured, so the hand-off anchor is taken
   * from this value and converted to Markdown only once, when hiding (ADR-081).
   */
  let viewportPos = 0
  /** 渲染 Mermaid setting the live editor was built with (null = not built yet). */
  let builtMermaid: boolean | null = null
  /** Set when Crepe failed to start; 源码 stays available as the fallback. */
  let failed = $state(false)
  let failReason = $state('')
  /** True between scheduling the build and Crepe finishing its first parse. */
  let booting = $state(false)
  /**
   * Revision of `Tab.content` the mounted document reflects. Written by the
   * pull effect below and by our own edits, so a late/stale serialization can
   * never clobber newer text from 源码 or the file watcher.
   */
  let appliedRevision = 0
  /** Last `visible` value; `null` until the first effect run. */
  let lastVisible: boolean | null = null
  /**
   * True while the Markdown from 源码 / the store is being written into the
   * editor. The resulting `markdownUpdated` is our own echo: taking it would
   * re-serialize the whole document and could mark the tab dirty on a switch.
   */
  let pulling = false

  // 源码 is a separate surface, so this one can simply be hidden. It is NOT
  // rebuilt when hidden: keeping it mounted preserves undo history and caret.
  const visible = $derived(tab.mode !== 'source')

  // Narrow reads of the settings file. `settings.update()` replaces the whole
  // value object, so `settings.value.renderMermaid` read inside the build effect
  // made EVERY preference write (大纲, 侧边栏, 主题, …) re-run it and rebuild the
  // whole editor: ~1 s of jank on a large note plus a lost undo history, caret
  // and scroll position. A `$derived` compares the field's own value, so the
  // effects below only react when that field really changes.
  const mermaidOn = $derived(settings.value.renderMermaid)
  const chunked = $derived(settings.value.chunkedRendering)
  const spellcheckOn = $derived(settings.value.spellcheck)
  /** This surface owns the global find/text-ops slots only while on screen. */
  const owner = $derived(active && visible)

  // Lazy creation. A tab opened directly in 源码 (the Explorer setting) must
  // never pay for Crepe at all; switching to 预览 later creates it and shows a
  // placeholder meanwhile. `everActive` keeps a background tab from building
  // an editor nobody has looked at yet.
  let buildRequested = $state(false)
  let everActive = $state(false)
  $effect(() => {
    if (visible) buildRequested = true
  })
  $effect(() => {
    if (active) everActive = true
  })
  const shouldBuild = $derived(buildRequested && everActive)

  /**
   * Menu-driven formatting actions. Defined at component scope: the handler is
   * installed by the active pane only, and it must reach the live Crepe
   * instance instead of one captured when the editor was built.
   */
  function runAction(action: EditorAction): boolean {
    // 源码 owns the document while it is on screen. Acting on the hidden
    // editor would change content the user cannot see and then overwrite
    // their source text through `markdownUpdated`.
    if (!visible) return false
    const crepe = crepeRef
    if (!crepe) return false
    try {
      const commands = crepe.editor.ctx.get(commandsCtx)
      const view = crepe.editor.ctx.get(editorViewCtx)
      view.focus()
      switch (action) {
        case 'strong':
          commands.call(toggleStrongCommand.key)
          break
        case 'emphasis':
          commands.call(toggleEmphasisCommand.key)
          break
        case 'strikethrough':
          commands.call(toggleStrikethroughCommand.key)
          break
        case 'inlineCode':
          commands.call(toggleInlineCodeCommand.key)
          break
        case 'heading1':
          return convertTextblock(view, 'heading', { level: 1 })
        case 'heading2':
          return convertTextblock(view, 'heading', { level: 2 })
        case 'heading3':
          return convertTextblock(view, 'heading', { level: 3 })
        case 'heading4':
          return convertTextblock(view, 'heading', { level: 4 })
        case 'heading5':
          return convertTextblock(view, 'heading', { level: 5 })
        case 'heading6':
          return convertTextblock(view, 'heading', { level: 6 })
        case 'paragraph':
          return convertTextblock(view, 'paragraph')
        case 'blockquote':
          return wrapInBlockquote(view)
        case 'bulletList':
          return changeListType(view, 'bullet_list') || commands.call(wrapInBulletListCommand.key)
        case 'orderedList':
          return (
            changeListType(view, 'ordered_list') || commands.call(wrapInOrderedListCommand.key)
          )
        case 'codeBlock':
          return convertTextblock(view, 'code_block', { language: '' })
        case 'table':
          commands.call(insertTableCommand.key, {})
          break
        case 'taskStatus':
          if (!cycleTaskStatus(view)) return false
          break
        default:
          return false
      }
      return true
    } catch {
      return false
    }
  }

  /**
   * Exact Markdown offsets of the live selection.
   *
   * ProseMirror positions are not Markdown offsets, so a transaction copy is
   * serialized with an invisible marker at each end; their indexes in the
   * output are the character offsets (blank lines and block syntax included).
   * Used by the text operations and by the caret hand-off to 源码.
   */
  function selectionInMarkdown(view: ProseEditorView): CaretRange | null {
    const ctx = crepeRef?.editor.ctx
    if (!ctx) return null
    const state = view.state
    const stamp = Math.random().toString(36).slice(2)
    const fromMark = `zzmdcaret${stamp}from`
    const toMark = `zzmdcaret${stamp}to`
    let tr = state.tr
    try {
      if (!state.selection.empty) tr = tr.insertText(toMark, state.selection.to)
      tr = tr.insertText(fromMark, state.selection.from)
    } catch {
      return null
    }
    let markdown: string
    try {
      markdown = ctx.get(serializerCtx)(tr.doc)
    } catch {
      return null
    }
    const fromIndex = markdown.indexOf(fromMark)
    if (fromIndex < 0) return null
    const toIndex = markdown.indexOf(toMark)
    // Crepe keeps an empty paragraph at the end of the document, so a caret on
    // the last visual line serializes into that trailing paragraph — after the
    // final newline of the real content. Clamping to the last non-blank
    // character keeps 源码 on the last real line instead of one blank line
    // below it.
    const contentEnd = untrack(() => splitFrontmatter(tab.content).body).trimEnd().length
    const local = (index: number) => Math.min(editorFrontmatter.length + index, editorFrontmatter.length + contentEnd)
    const from = local(fromIndex)
    const to = toIndex < 0 ? from : local(toIndex - fromMark.length)
    return { from, to: Math.max(from, to) }
  }

  /**
   * Markdown offset of an arbitrary ProseMirror position.
   *
   * The same marker trick as `selectionInMarkdown`, for the position at the top
   * of the viewport rather than the selection (ADR-081). A position outside
   * inline content has no place to insert a marker, so it reports `null` and the
   * caller falls back to the caret instead of guessing.
   */
  function markdownOffsetAt(view: ProseEditorView, pos: number): number | null {
    const ctx = crepeRef?.editor.ctx
    if (!ctx) return null
    const doc = view.state.doc
    const at = Math.max(0, Math.min(pos, doc.content.size))
    // `posAtCoords` over the padding (or between two blocks) answers with a
    // position whose parent is the document, and a marker cannot be inserted
    // there. Step forward into the block that starts at that boundary; only a
    // position that has no inline content in either direction is a real miss.
    let inner = at
    if (!doc.resolve(at).parent.inlineContent) {
      try {
        inner = TextSelection.near(doc.resolve(at), 1).from
      } catch {
        return null
      }
    }
    if (!doc.resolve(inner).parent.inlineContent) return null
    const mark = `zzmdanchor${Math.random().toString(36).slice(2)}`
    let markdown: string
    try {
      markdown = ctx.get(serializerCtx)(view.state.tr.insertText(mark, inner).doc)
    } catch {
      return null
    }
    const index = markdown.indexOf(mark)
    if (index < 0) return null
    const contentEnd = untrack(() => splitFrontmatter(tab.content).body).trimEnd().length
    return editorFrontmatter.length + Math.min(index, contentEnd)
  }

  /**
   * Puts the block that carries `offset` at the top of the preview viewport.
   *
   * Returns the distance still left between that block and the viewport top
   * (`0` = landed), or `null` when the block has no DOM node and the caller has
   * to fall back to scrolling the caret into view. The residue is what the
   * caller waits on: total height is not a usable stability signal, because
   * 分块渲染 swaps a detached placeholder for the real block without changing
   * `scrollHeight` much while every block below it still moves (ADR-081).
   *
   * The pane also restores `lastScrollTop` one frame after it is shown again, so
   * the new offset is adopted here — otherwise that restore undoes the
   * alignment immediately.
   */
  function scrollToBlock(view: ProseEditorView, element: HTMLElement, offset: number): number | null {
    const body = untrack(() => splitFrontmatter(tab.content).body)
    const local = Math.max(0, offset - editorFrontmatter.length)
    const dom = view.nodeDOM(blockPositionForOffset(view.state.doc, body, local))
    if (!(dom instanceof HTMLElement)) return null
    const base = element.getBoundingClientRect()
    const residue = dom.getBoundingClientRect().top - base.top
    if (residue !== 0) element.scrollTop += residue
    lastScrollTop = element.scrollTop
    return residue
  }

  // Only the active pane may answer the 格式 menu; an inactive one must not
  // steal the slot from the editor the user is looking at.
  $effect(() => {
    const handler = actionHandler
    if (!owner || !handler) return
    setEditorActionHandler(handler)
    return () => releaseEditorActionHandler(handler)
  })

  // 分块渲染 off: immediately bring back blocks that were already detached.
  // On: re-run the intersection check so far-away blocks detach again.
  $effect(() => {
    if (chunked) refreshVirtualBlocks()
    else restoreVirtualBlocks()
  })

  // Entering/leaving 分栏 changes the pane width, so the cached remembered
  // heights of detached blocks no longer match. Restore them once, then let
  // the observer re-detach with heights measured at the new width. An inactive
  // pane is `display: none`, which drops its scroll offset, so the same pass
  // puts the offset back when the tab is shown again.
  $effect(() => {
    if (!host || !visible || !active) return
    const element = host
    const frame = requestAnimationFrame(() => {
      // The host was `display: none`, which drops its scroll offset.
      if (lastScrollTop > 0) element.scrollTop = lastScrollTop
      restoreVirtualBlocks()
      refreshVirtualBlocks()
    })
    return () => cancelAnimationFrame(frame)
  })

  $effect(() => {
    if (!shouldBuild || !host) return
    const element = host
    const id = tab.id
    // Rebuild triggers that used to come from a `{#key}` wrapper: editing the
    // front-matter card in 源码 bumps `editorEpoch`, and the Mermaid setting
    // decides which preview panels code blocks can host.
    void editorEpoch
    const initial = untrack(() => tab.content)
    // YAML front matter stays outside the ProseMirror document; see
    // frontmatter-view.ts. The body is edited, the raw block is re-attached
    // on every markdown update so saving keeps it byte for byte.
    const { frontmatter, body } = splitFrontmatter(initial)
    const yamlBody = frontmatterBody(frontmatter)
    // Baseline for the 源码 → 预览 sync below, and for the front-matter probe.
    editorSnapshot = initial
    snapshotBody = body
    editorYaml = yamlBody
    editorFrontmatter = frontmatter
    appliedRevision = untrack(() => tab.revision)
    // Tracked dependency: toggling the setting rebuilds the editor so existing
    // Mermaid preview panels appear/disappear immediately.
    const mermaidEnabled = mermaidOn
    // A hidden pane is `display: none` and its scroll offset reads 0; do not
    // clobber the remembered position. Reading `visible` untracked keeps a
    // mode switch from rebuilding this editor.
    const visibleNow = untrack(() => visible)
    if (visibleNow) lastScrollTop = element.scrollTop
    // Rebuilding every hidden pane for a preview nobody can see would cost one
    // Crepe creation per open tab; the catch-up effect below does it lazily.
    if (!visibleNow && builtMermaid !== null && builtMermaid !== mermaidEnabled) return
    builtMermaid = mermaidEnabled
    failed = false
    failReason = ''
    // Each editor mounts into its own child node, so a superseded editor can be
    // destroyed asynchronously without touching the live one's DOM.
    const mount = document.createElement('div')
    mount.className = 'editor-mount'
    element.appendChild(mount)
    let cancelled = false
    let disposed = false
    let ready = false
    let bootTimer: ReturnType<typeof setTimeout> | undefined
    let instance: Crepe | null = null
    /** The view this instance publishes; guards against clearing a newer one. */
    let myView: ProseEditorView | null = null
    // IME composition fires a doc change for every candidate update. Keep the
    // last one and normalize once when the candidate is committed.
    let composing = false
    let pendingComposition: { markdown: string; previous: string } | null = null

    const uploadImage = async (file: File): Promise<string> => {
      return persistAttachment(tab.root, file)
    }

    const escapePreview = (value: string) =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')

    // Mermaid live preview inside the code block (Crepe preview panel).
    // Renders are queued in mermaid.ts, so applying in completion order keeps
    // the newest content last; no global sequence gate (it would starve blocks).
    const renderPreview = (
      language: string,
      content: string,
      applyPreview: (value: string | HTMLElement | null) => void
    ): void | null => {
      if (language !== 'mermaid' || !mermaidEnabled || !content.trim()) return null
      const dark = document.documentElement.dataset.theme === 'dark'
      void renderMermaidSvg(content, dark)
        .then((svg) => applyPreview(svg))
        .catch((error) => {
          applyPreview(
            `<div class="mermaid-render-error">${escapePreview(t('editor.mermaidError'))} ${escapePreview(
              String(error)
            )}</div>`
          )
        })
      return undefined
    }

    const crepe = new Crepe({
      root: mount,
      defaultValue: body,
      featureConfigs: {
        [Crepe.Feature.Placeholder]: {
          text: t('editor.placeholder')
        },
        [Crepe.Feature.ImageBlock]: {
          onUpload: uploadImage,
          inlineOnUpload: uploadImage,
          blockOnUpload: uploadImage,
          proxyDomURL: (url: string) => resolveAttachmentUrl(tab.root, url)
        },
        [Crepe.Feature.CodeMirror]: {
          renderPreview,
          previewLabel: t('editor.preview'),
          previewLoading: t('editor.previewLoading'),
          previewToggleText: (previewOnlyMode: boolean) =>
            previewOnlyMode ? t('editor.edit') : t('editor.hidePreview'),
          // Fenced blocks get real syntax highlighting from the theme tokens;
          // the language list also feeds the picker in each code block.
          languages: codeLanguages,
          theme: [codeBlockEditorTheme, codeHighlighting],
          // Lets the find bar paint matches inside fenced blocks: those render
          // through their own CodeMirror, not through ProseMirror decorations.
          extensions: [findHighlightExtension]
        },
        [Crepe.Feature.BlockEdit]: {
          // 关闭 hover 浮动块手柄：`shouldShow` 在 BlockProvider 里并未被存储/调用
          // （见 plugin-block 源码），真正控制显隐的是 `blockConfig` 的 `filterNodes`。
          // mousemove → selectRootNodeByDom(view, pos, filterNodes) 拿不到节点就 #hide()，
          // 所以 filterNodes 恒返回 false 即可让手柄永不出现；斜杠菜单不受影响。
          blockHandle: {},
          buildMenu: (builder) => {
            builder.getGroup('advanced').addItem('mermaid', {
              label: t('editor.mermaidItem'),
              icon: MERMAID_ICON,
              onRun: (ctx) => {
                const commands = ctx.get(commandsCtx)
                const view = ctx.get(editorViewCtx)
                const codeBlock = codeBlockSchema.type(ctx)
                commands.call(clearTextInCurrentBlockCommand.key)
                commands.call(addBlockTypeCommand.key, {
                  nodeType: codeBlock,
                  attrs: { language: 'mermaid' }
                })
                // Seed the block so users immediately see a valid diagram.
                const template = `flowchart LR\n  A[${t('editor.mermaidStart')}] --> B[${t('editor.mermaidEnd')}]`
                view.dispatch(
                  view.state.tr.insertText(template, view.state.selection.from)
                )
              }
            })
          }
        }
      }
    })

    // Paste/drag images anywhere: save into attachments/ and insert an image node.
    crepe.editor.use(upload)
    // `[~]` typed at the start of a list item becomes an in-progress task.
    crepe.editor.use(taskDoingInputRule)
    // Node schema patches (paragraph serialization, task list states) have to
    // wait for every schema to be registered; see editor/schema-patches.ts.
    crepe.editor.use(nodeSchemaPatches)
    crepe.editor.config((ctx) => {
      // Milkdown's heading-id plugin rewrites every heading with its own
      // `setNodeMarkup` step on each document change. Applying those steps is
      // O(headings × document size) — 9000 headings cost ~12 s of the first
      // paint. Nothing in MarkDrawer consumes the persisted `id` (the outline
      // is parsed from Markdown, search uses text offsets, export re-renders
      // Markdown), so the generator returns an empty string first, and then the
      // plugin itself is dropped from the editor state (below): with an empty
      // id the plugin still appends `-#2` for every repeated heading, which
      // makes `attrs.id !== id` true again and brings the whole rewrite back.
      ctx.update(headingIdGenerator.key, () => (_node: unknown) => '')
      ctx.update(editorStateOptionsCtx, (prev) => (options) => {
        const next = prev(options)
        if (!next.plugins) return next
        return {
          ...next,
          plugins: next.plugins.filter(
            // PluginKey suffixes the name (`MILKDOWN_HEADING_ID$`), so match the
            // stable prefix rather than an exact string.
            (plugin) => !prosePluginKey(plugin)?.startsWith(HEADING_ID_PLUGIN_KEY)
          )
        }
      })
      // Links serialize as `[text](url)`, never as the `<url>` shorthand.
      patchLinkSerialization(ctx)
      // `[~]` must survive as-is; the generic text escaper turns it into
      // `\[\~]`, which reads as plain text in every other Markdown renderer.
      patchTaskMarkerSerialization(ctx)
      // Hover 块手柄不显示：filterNodes 恒 false，mousemove 选不到节点就 #hide()。
      ctx.update(blockConfig.key, (value) => ({
        ...value,
        filterNodes: () => false
      }))
      ctx.update(uploadConfig.key, (value) => ({
        ...value,
        uploader: createUploader(() => tab.root),
        enableHtmlFileUploader: false
      }))
      ctx.update(prosePluginsCtx, (plugins) => [
        ...plugins,
        calloutPlugin,
        findDecorationsPlugin,
        ...(frontmatter
          ? [
              frontmatterPlugin({
                yaml: yamlBody,
                entries: frontmatterEntries(frontmatter),
                label: t('frontmatter.label'),
                hint: t('frontmatter.hint'),
                editLabel: t('frontmatter.edit')
              })
            ]
          : [])
      ])
      // Crepe registers its node views through this slice. Assigning
      // `editorViewOptionsCtx.nodeViews` instead would be spread over the
      // EditorView options last and wipe every built-in view (code block
      // previews included), so append here rather than replacing.
      ctx.update(nodeViewCtx, (entries) => {
        const merged = new Map(entries)
        for (const [name, createView] of Object.entries(virtualBlockNodeViews)) {
          merged.set(name, createView)
        }
        return [...merged.entries()]
      })
    })

    /** Applies one serialized Markdown update to the tab. */
    const flushMarkdown = (markdown: string, previous: string): void => {
      const next = debugTime('normalize:next', () =>
        // `previous` is the editor's own last serialization, so it has already
        // lost every blank line the AST collapsed (and can only ever carry one
        // trailing newline). Restoring the density against it wiped the runs:
        // a note with three blank lines between two paragraphs came back with
        // one after a 源码 edit was pulled into 预览 (measured, TASKS E33). The
        // tab's text is the reference for both the runs and the ending.
        restoreTrailingNewlines(
          normalizeForRoundTrip(markdown, snapshotBody).markdown,
          snapshotBody
        )
      )
      // Crepe always keeps one empty paragraph at the end but cannot serialize
      // more than one trailing newline, so a document whose last line is blank
      // comes back one newline short after the pull in the effect below (or a
      // watcher reload). The tail above now restores that, so the echo lands
      // exactly on `snapshotBody` and falls through without a write; this guard
      // still covers an original with no body at all, where there is no tail to
      // restore and the difference is purely the echo.
      if (
        next !== snapshotBody &&
        next.replace(/\n+$/, '') === snapshotBody.replace(/\n+$/, '')
      ) {
        return
      }
      // The snapshot body is already normalized; comparing against it avoids a
      // second whole-document pass on every keystroke.
      const before =
        previous === snapshotBody
          ? snapshotBody
          : debugTime('normalize:before', () =>
              normalizeForRoundTrip(previous, snapshotBody).markdown
            )
      if (next !== before) {
        snapshotBody = next
        // Recorded first: the 源码 sync effect compares against it and must
        // not see the tab one step ahead of the editor.
        editorSnapshot = frontmatter + next
        if (tabs.updateFrom(id, editorSnapshot, appliedRevision)) {
          appliedRevision = untrack(() => tab.revision)
        } else {
          // A watcher reload (or the source surface) produced newer text while
          // this serialization was in flight. Adopt it instead of overwriting.
          const current = untrack(() => tab.content)
          const { frontmatter: currentYaml, body: currentBody } = splitFrontmatter(current)
          if (frontmatterBody(currentYaml) === editorYaml) {
            instance?.editor.action(replaceAll(currentBody, true))
            editorSnapshot = current
            snapshotBody = currentBody
            appliedRevision = untrack(() => tab.revision)
          } else {
            editorEpoch += 1
          }
        }
      }
    }

    crepe.on((listener) => {
      listener.markdownUpdated((_ctx, markdown, previous) => {
        // Ignore the initial parse so opening a document is never "dirty".
        if (!ready) return
        // Ignore the echo of our own pull from 源码; `editorSnapshot` and
        // `snapshotBody` are updated by the pull itself.
        if (pulling) return
        if (composing) {
          pendingComposition = { markdown, previous }
          return
        }
        flushMarkdown(markdown, previous)
      })
    })

    const onCompositionStart = () => {
      composing = true
      pendingComposition = null
    }
    const onCompositionEnd = () => {
      composing = false
      const pending = pendingComposition
      pendingComposition = null
      if (pending) flushMarkdown(pending.markdown, pending.previous)
    }
    element.addEventListener('compositionstart', onCompositionStart)
    element.addEventListener('compositionend', onCompositionEnd)

    // Capture phase: a click on a “doing” checkbox closes the item. Crepe's own
    // handler would toggle it back to todo (see task-list.ts).
    const onPointerDown = (event: PointerEvent) => {
      const view = proseView
      if (!view) return
      handleTaskPointerDown(view, event)
    }
    element.addEventListener('pointerdown', onPointerDown, true)

    // Remember the offset while the editor is on screen; `display: none` resets
    // it, and the scroll effect above restores it when the tab is shown again.
    // The ProseMirror position at the top of the viewport is kept the same way:
    // it becomes the hand-off anchor when this surface is hidden (ADR-081).
    const trackScroll = () => {
      if (!visible || !active) return
      lastScrollTop = element.scrollTop
      if (!myView) return
      // The content column is centred inside the pane, so the host's own left
      // edge is not over the text and `posAtCoords` returns null there.
      const base = element.getBoundingClientRect()
      const content = myView.dom.getBoundingClientRect()
      const top = myView.posAtCoords({
        left: content.left + 12,
        top: Math.max(base.top, content.top) + 8
      })
      if (top) viewportPos = top.pos
    }
    element.addEventListener('scroll', trackScroll, { passive: true })

    const dispose = () => {
      if (disposed) return
      disposed = true
      booting = false
      element.removeEventListener('pointerdown', onPointerDown, true)
      element.removeEventListener('scroll', trackScroll)
      element.removeEventListener('compositionstart', onCompositionStart)
      element.removeEventListener('compositionend', onCompositionEnd)
      // Clear only our own references: a later run of this effect may already
      // have built the replacement editor in the same pane.
      if (proseView === myView) proseView = null
      if (crepeRef === instance) crepeRef = null
      const target = instance
      instance = null
      if (!target) {
        mount.remove()
        return
      }
      // Crepe's teardown is asynchronous and its plugin cleanup can reject
      // (Milkdown's placeholderCtx is already gone). Swallow it: the editor is
      // going away regardless, and an unhandled rejection would surface as a
      // page error even though nothing is broken.
      //
      // Take the ProseMirror view down first, while its Milkdown contexts are
      // still intact. Milkdown resolves `destroy()` by wiping the user plugin
      // contexts and only then tearing down the view, and this pane's DOM is
      // already being removed by Svelte in the same flush. A live view would
      // observe those mutations and dispatch, plugin decorations would read the
      // wiped `placeholderConfigCtx`, and that throw escapes the DOM observer
      // and aborts the rest of the Svelte flush — which is what left every pane
      // hidden after closing a tab. `EditorView.destroy()` disconnects the
      // observer and is a no-op when Milkdown's own cleanup reaches it.
      const view = myView
      if (view) {
        try {
          view.destroy()
        } catch {
          // A half-built view can still be destroyed by Milkdown below.
        }
      }
      void target
        .destroy()
        .catch(() => {})
        .finally(() => mount.remove())
    }

    instance = crepe
    crepeRef = crepe
    // Start the (synchronous, possibly long) build on the next task so the
    // shell can paint the mode switch and the placeholder first. Without this,
    // switching a huge note to 预览 froze on the old frame with a blank area.
    booting = true
    bootTimer = setTimeout(() => {
      if (cancelled) return
      void crepe
        .create()
        .then(() => {
          booting = false
          if (cancelled) {
            dispose()
            return
          }
          ready = true
          mark('editor-ready')
          debugSince('boot-to-editor', 'boot-start', 'editor-ready')
          try {
            myView = crepe.editor.ctx.get(editorViewCtx)
          } catch {
            myView = null
          }
          proseView = myView
          // Installed once per pane; the handler effect puts it in the global
          // slot only while this tab is active.
          actionHandler = runAction
          if (import.meta.env.DEV && proseView) {
            // Dev-only probe for the regression check in docs/DEV.LOG.md: it runs
            // the very handler the 格式 menu and the shortcuts call, and exposes
            // the live view plus the serialized Markdown so a script can compare
            // the document, the DOM and what actually gets saved.
            ;(
              window as Window & {
                __markDrawer?: {
                  view: ProseEditorView
                  runAction: (action: EditorAction) => boolean
                  getMarkdown: () => string
                  caretMarkdown: () => CaretRange | null
                  viewport: () => number
                  anchorAt: (pos: number) => number | null
                }
              }
            ).__markDrawer = {
              view: proseView,
              runAction,
              getMarkdown: () => crepe.getMarkdown(),
              caretMarkdown: () => (proseView ? selectionInMarkdown(proseView) : null),
              viewport: () => viewportPos,
              anchorAt: (pos: number) =>
                proseView ? markdownOffsetAt(proseView, pos) : null
            }
          }
        })
        .catch((error) => {
          booting = false
          console.error('[mark-drawer] editor failed to start', error)
          // Surface the failure instead of a silent blank pane. 源码 is an
          // independent surface, so the tab can keep working there.
          if (!cancelled) {
            failed = true
            failReason = error instanceof Error ? error.message : String(error)
          }
          dispose()
        })
    }, 0)

    return () => {
      cancelled = true
      clearTimeout(bootTimer)
      dispose()
    }
  })

  /**
   * A hidden pane skips the rebuild when 渲染 Mermaid changes (it cannot show a
   * preview anyway); this catches it up the moment the tab is shown again.
   */
  $effect(() => {
    if (!active) return
    const wanted = mermaidOn
    if (builtMermaid !== null && builtMermaid !== wanted) editorEpoch += 1
  })

  // Text-ops surface: the rich editor exposes its document (YAML + body) to the
  // 编辑 menu's line/case/util ops. Writes go through replaceAll(body, true) so the
  // tab is not marked dirty by a serializer round-trip, and the YAML card is kept.
  $effect(() => {
    const view = proseView
    if (!owner || !view || !crepeRef) return
    const engine = createRichTextOpsEngine(
      'prose',
      () => crepeRef!.getMarkdown(),
      (body) => {
        crepeRef?.editor.action(replaceAll(body, true))
        editorSnapshot = editorFrontmatter + body
      },
      () => editorFrontmatter,
      (full) => tabs.update(tab.id, full),
      () => selectionInMarkdown(view)
    )
    registerTextOpsEngine(engine)
    return () => unregisterTextOpsEngine(engine)
  })
  // The find bar talks to whichever surface is on screen: 源码 hands over when
  // it mounts, so the rich editor steps aside there and takes back over for
  // 预览 / 分栏.
  $effect(() => {
    const view = proseView
    if (!owner || !view) return
    const engine = new ProseFindEngine(view)
    registerFindEngine(engine)
    return () => unregisterFindEngine(engine)
  })

  // 源码 edits `tab.content` directly, while the rich editor keeps its old
  // document. Push those edits in when the rich view comes back, instead of
  // rebuilding the editor.
  $effect(() => {
    const content = tab.content
    const revision = tab.revision
    if (!visible || !host || !proseView || !crepeRef) return
    const { frontmatter: currentFrontmatter, body } = splitFrontmatter(content)
    // The YAML block is a one-time decoration; a changed block needs a rebuilt
    // editor. Rare enough that the rebuild cost does not matter.
    if (frontmatterBody(currentFrontmatter) !== editorYaml) {
      editorEpoch += 1
      return
    }
    if (content === editorSnapshot) return
    // A dispatch instead of a state rebuild (`flush = true`) so undo history
    // survives the hand-off: Ctrl+Z in 预览 can still step back over an edit
    // made in 源码, exactly like one document with two views. The transaction
    // fires `markdownUpdated`; `pulling` drops that echo so the switch itself
    // never rewrites the user's Markdown or marks the tab dirty.
    pulling = true
    try {
      crepeRef.editor.action(replaceAll(body))
    } finally {
      pulling = false
    }
    editorSnapshot = content
    snapshotBody = body
    // Adopt the store revision so the echo of this pull is not treated as a
    // stale write by the next markdown update.
    appliedRevision = revision
  })

  // 预览 → 源码: report the caret and the reading position before this surface
  // is hidden so the source editor lands on the same place. Only the visibility
  // edge is used — a tab switch keeps the caret where the user left it and must
  // not re-seed the other surface.
  $effect(() => {
    const now = visible
    const previous = lastVisible
    lastVisible = now
    if (previous === null || previous === now || now) return
    const view = proseView
    if (!view) return
    const caret = selectionInMarkdown(view)
    // A hidden pane cannot be measured, so the anchor comes from the value the
    // scroll listener tracked while it was on screen (ADR-081). `0` is "top of
    // the document, or never measured" and would only fight a caret further
    // down, so it is never reported.
    const anchor = viewportPos > 0 ? markdownOffsetAt(view, viewportPos) : null
    if (caret || anchor != null) rememberHandoff(tab.id, { caret, anchor })
  })

  // 源码 → 预览: consume the hand-off the source surface reported when it was
  // hidden, after the pull above has put the newest text in place. Markdown
  // offsets are mapped to the blocks that show the same lines (ADR-025), the
  // caret takes the same position it always did, and the viewport follows the
  // reading position instead when the user had scrolled away from the caret
  // (ADR-081).
  $effect(() => {
    const view = proseView
    if (!view || !visible || !active) return
    const element = host
    let cancelled = false
    let interrupted = false
    let frame = 0
    let hint: Handoff | null = null
    let placed = false
    let scrolled = false
    let frames = 0
    let residue: number | null = null
    // The user touching the pane wins over any remaining alignment: by the time
    // a wheel or a click arrives, that is where they want to be.
    const interrupt = () => {
      interrupted = true
    }
    element?.addEventListener('wheel', interrupt, { passive: true, capture: true })
    element?.addEventListener('pointerdown', interrupt, true)
    /**
     * Places the caret once, then keeps the reading position on the block until
     * that block is actually at the top of the viewport.
     *
     * One pass is not enough: showing the pane restores its old offset in a
     * frame of its own, and 分块渲染 keeps swapping detached placeholders for
     * real blocks over the following frames, which moves the target. The residue
     * returned by `scrollToBlock` is the signal — the total height barely
     * changes during those swaps, so watching `scrollHeight` declared the
     * alignment done while it was still a block off (measured 2026-12-16).
     */
    const step = () => {
      if (cancelled || interrupted || proseView !== view) return
      hint = hint ?? takeHandoff(tab.id)
      if (!hint) return
      if (!placed) {
        placed = true
        const size = view.state.doc.content.size
        if (size === 0) {
          view.focus()
          return
        }
        if (hint.caret) {
          const body = untrack(() => splitFrontmatter(tab.content).body)
          const local = Math.max(0, hint.caret.from - editorFrontmatter.length)
          const block = blockPositionForOffset(view.state.doc, body, local)
          const pos = Math.min(Math.max(0, block + 1), size)
          const selection = TextSelection.near(view.state.doc.resolve(pos), 1)
          view.dispatch(view.state.tr.setSelection(selection))
        }
        view.focus()
      }
      // The reading position wins over the caret: someone who only scrolled to
      // look at a later section must not be thrown back to an editing position
      // they had already left on screen.
      residue =
        hint.anchor != null && element ? scrollToBlock(view, element, hint.anchor) : null
      if (residue === null && hint.caret && !scrolled) {
        scrolled = true
        view.dispatch(view.state.tr.scrollIntoView())
      }
      frames += 1
      const landed = residue !== null && Math.abs(residue) < 0.5
      if (frames < HANDOFF_MIN_FRAMES || (!landed && frames < HANDOFF_MAX_FRAMES)) {
        frame = requestAnimationFrame(step)
      }
    }
    step()
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
      element?.removeEventListener('wheel', interrupt, true)
      element?.removeEventListener('pointerdown', interrupt, true)
    }
  })

  // Outline clicks: scroll the WYSIWYG editor to the nth heading. The outline
  // is built from the Markdown source, so both views count headings the same
  // way and the index stays valid in either mode.
  $effect(() => {
    const view = proseView
    if (!owner || !view) return
    const onGoto = (event: Event) => {
      const index = (event as CustomEvent<{ index?: number }>).detail?.index
      if (typeof index !== 'number') return
      const positions: number[] = []
      view.state.doc.forEach((node, offset) => {
        if (node.type.name === 'heading') positions.push(offset)
      })
      const target = positions[index]
      if (target === undefined) return
      const dom = view.nodeDOM(target)
      if (dom instanceof HTMLElement) dom.scrollIntoView({ block: 'start' })
      view.dispatch(
        view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(target + 1)))
      )
      view.focus()
    }
    window.addEventListener(GOTO_HEADING_EVENT, onGoto)
    return () => window.removeEventListener(GOTO_HEADING_EVENT, onGoto)
  })

  // F8.2 split view: block-level scroll sync between the two panes.
  $effect(() => {
    if (!owner || tab.mode !== 'split' || !proseView || !sourceView || !host) return
    const sync = createSplitScrollSync({
      prose: proseView,
      source: sourceView,
      scroller: host
    })
    splitSync = sync
    return () => {
      sync.destroy()
      if (splitSync === sync) splitSync = null
    }
  })

  function handleBlur(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null
    const current = event.currentTarget as HTMLElement
    if (next && current.contains(next)) return
    if (settings.value.autosaveBlur) void tabs.save(tab.id)
  }
</script>

<div class="rich-surface">
  <div class="editor-split" class:split={tab.mode === 'split'}>
    <div
      class="editor-host"
      class:chunked={chunked}
      bind:this={host}
      onfocusout={handleBlur}
      spellcheck={spellcheckOn}
    ></div>
    {#if tab.mode === 'split'}
      <div class="split-source">
        <LazySourceView
          value={tab.content}
          filename={tab.path}
          readonly
          {active}
          onready={(view) => (sourceView = view)}
          onbeforeupdate={() => splitSync?.suspend()}
        />
      </div>
    {/if}
  </div>
  {#if booting && !failed}
    <!-- Shown before the synchronous Crepe build starts, so switching a big
         note to 预览 never looks like a blank pane. -->
    <div class="surface-loading surface-loading-overlay">{t('editor.renderingPreview')}</div>
  {/if}
  {#if failed}
    <!-- The rich surface is optional: 源码 keeps the document editable even
         when Crepe cannot start, so this card never blocks access to it. -->
    <div class="surface-error" role="alert">
      <strong>{t('editor.previewFailed')}</strong>
      <span>{t('editor.previewFailedHint')}</span>
      {#if failReason}<code>{failReason}</code>{/if}
      <button class="button primary" onclick={() => tabs.setMode(tab.id, 'source')}>
        {t('editor.openInSource')}
      </button>
    </div>
  {/if}
</div>
