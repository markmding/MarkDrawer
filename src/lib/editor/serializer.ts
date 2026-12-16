// MARK#EZVE.COM
import type { Ctx } from '@milkdown/kit/ctx'
import { nodesCtx, remarkStringifyOptionsCtx } from '@milkdown/kit/core'
import { Fragment, type Node as ProseNode } from '@milkdown/kit/prose/model'
import type { SerializerState } from '@milkdown/transformer'

/**
 * Keeps editor-only placeholders out of the Markdown source.
 *
 * Milkdown's `preset-commonmark` enables `remarkPreserveEmptyLinePlugin` by
 * default, and its paragraph serializer then writes an empty paragraph as the
 * raw HTML node `<br />` (models the empty line for the next parse). A Markdown
 * file must not gain HTML because the user pressed Enter — or because Crepe's
 * trailing plugin appended its empty paragraph — so the paragraph serializer is
 * replaced here: an empty paragraph now serializes as an empty paragraph, i.e.
 * a blank line, which is exactly what Markdown can express.
 */

/** Drops the trailing hardbreak, which only marks the paragraph end. */
function withoutTrailingHardbreak(content: Fragment): Fragment {
  if (content.childCount === 0) return content
  if (content.lastChild?.type.name !== 'hardbreak') return content
  const kept: ProseNode[] = []
  content.forEach((child, _offset, index) => {
    if (index < content.childCount - 1) kept.push(child)
  })
  return Fragment.fromArray(kept)
}

function serializeParagraph(state: SerializerState, node: ProseNode): void {
  const content = withoutTrailingHardbreak(node.content)
  if (content.size === 0) {
    // `openNode` + `closeNode` without children yields an mdast paragraph with
    // no `children` field at all, and mdast-util-gfm-task-list-item reads
    // `node.children.length` on the first paragraph of a checked item — that
    // throws and the whole editor fails to start. Pass an explicit empty array.
    state.addNode('paragraph', [], void 0)
    return
  }
  state.openNode('paragraph')
  state.next(content)
  state.closeNode()
}

/** Installs the paragraph serializer; call inside `editor.config()` before create. */
export function patchParagraphSerialization(ctx: Ctx): void {
  ctx.update(nodesCtx, (nodes) =>
    nodes.map(([id, schema]) => {
      if (id !== 'paragraph') return [id, schema]
      return [
        id,
        {
          ...schema,
          toMarkdown: { ...schema.toMarkdown, runner: serializeParagraph }
        }
      ]
    })
  )
}

/**
 * Writes every link as `[text](url)`, never as the `<url>` shorthand.
 *
 * Bare URLs no longer reach the serializer as links at all — `plain-url.ts`
 * demotes GFM autolink literals back to text on parse, so a note that mentions
 * `https://…` is saved unchanged. What is left are links the user wrote as
 * `[text](url)`, links written as `<url>`, and the product of 编辑 ▸ 转换网址为
 * MD 链接. Those all round-trip as `[text](url)`: `resourceLink: false` would
 * turn every text-equals-href link back into `<url>`, which silently undid the
 * conversion (and is what ADR-069 had to warn about). One consequence is that a
 * hand-written `<url>` becomes `[url](url)` the next time that note is saved —
 * same link, normalised form.
 *
 * Must run inside `editor.config()`, i.e. before InitReady reads the slice.
 */
export function patchLinkSerialization(ctx: Ctx): void {
  ctx.update(remarkStringifyOptionsCtx, (options) => ({
    ...options,
    resourceLink: true
  }))
}

/**
 * Keeps the three-state task marker `[~]` literal in the Markdown.
 *
 * `mdast-util-to-markdown` escapes `[` and `~` in ordinary text, so the
 * `[~] ` that the task-list serializer writes into a paragraph came back as
 * `\[\~] ` — valid Markdown, but other renderers then show a literal marker
 * instead of a doing state, and the source file is rewritten for no reason.
 * Only that exact escaped sequence is restored; every other escaping decision
 * stays with the serializer. Must run inside `editor.config()`.
 */
export function patchTaskMarkerSerialization(ctx: Ctx): void {
  ctx.update(remarkStringifyOptionsCtx, (options) => {
    const handlers = options.handlers ?? {}
    const base = handlers.text as
      | ((node: unknown, parent: unknown, state: unknown, info: unknown) => string)
      | undefined
    if (!base) return options
    return {
      ...options,
      handlers: {
        ...handlers,
        text: (node: unknown, parent: unknown, state: unknown, info: unknown) =>
          // Only the marker that starts the paragraph text is restored; a
          // literal `\[~` the user typed elsewhere keeps its escaping.
          base(node, parent, state, info).replace(/^\\\[(?:\\~|~)]/, '[~]')
      }
    }
  })
}
