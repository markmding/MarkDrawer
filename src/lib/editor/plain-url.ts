// MARK#EZVE.COM
import type { Ctx } from '@milkdown/kit/ctx'
import { remarkPluginsCtx } from '@milkdown/kit/core'

/**
 * Bare URLs stay plain text.
 *
 * remark-gfm's autolink-literal extension turns `https://…`, `www.…` and e-mail
 * addresses into link nodes while parsing. A link node whose text equals its
 * href is then written back as `<url>` (or `[url](url)`), so opening and saving
 * a note that merely *mentions* a URL rewrote the file: the editor added link
 * syntax the user never typed, and the same happened to anything pasted in.
 *
 * MarkDrawer keeps a URL as text. The only way one becomes a Markdown link is
 * 编辑 ▸ 转换网址为 MD 链接, which is a deliberate action on the document.
 *
 * Two halves are needed, and they are inseparable:
 *
 * 1. `remarkPlainUrlLiterals` demotes the link nodes the parser created back to
 *    text. It only touches literals: a link whose source span starts with `[`
 *    or `<` was written as link syntax by the user and is kept.
 * 2. `remarkNoAutolinkEscape` removes the escaping that exists *only* to stop a
 *    text node from being re-read as an autolink. Without it the serializer
 *    writes `https\://example.com`, `www\.example.com` and `mail\@example.com`,
 *    which is what a plain-text URL round-trips to (measured in dev, 0.20.2).
 *    Those three `unsafe` rules come from `gfmAutolinkLiteralToMarkdown()`.
 */
interface MdastNode {
  type?: string
  value?: string
  children?: MdastNode[]
  position?: { start?: { offset?: number }; end?: { offset?: number } }
}

interface UnsafeRule {
  character?: string
  before?: string
  after?: string
  inConstruct?: string | string[]
  notInConstruct?: string | string[]
}

interface MarkdownExtension {
  unsafe?: UnsafeRule[]
  extensions?: MarkdownExtension[]
}

/** The slice of the unified processor the attacher uses as `this`. */
interface ProcessorLike {
  data(key: string): unknown
  data(key: string, value: unknown): unknown
}

/**
 * The wrapped compiler is only reachable through a cast: `unified` types it as
 * `Compiler<Node, CompileResults>`, and a structural stand-in for `this` cannot
 * name that type without importing the whole tree.
 */
type CompilableProcessor = ProcessorLike & { compiler?: unknown }

function textOf(node: MdastNode): string {
  if (typeof node.value === 'string') return node.value
  if (!node.children) return ''
  return node.children.map(textOf).join('')
}

/** The exact source text the parser matched for this node, when known. */
function sourceSpan(node: MdastNode, source: string): string | null {
  const start = node.position?.start?.offset
  const end = node.position?.end?.offset
  if (typeof start !== 'number' || typeof end !== 'number') return null
  return source.slice(start, end)
}

function demoteLiterals(node: MdastNode, source: string): void {
  const children = node.children
  if (!children) return
  for (let index = 0; index < children.length; index++) {
    const child = children[index]
    if (child.type === 'link') {
      const span = sourceSpan(child, source)
      // `[` or `<` means the Markdown carried link syntax already.
      if (span !== null && !span.startsWith('[') && !span.startsWith('<')) {
        children[index] = {
          type: 'text',
          value: textOf(child),
          position: child.position
        }
        continue
      }
    }
    demoteLiterals(child, source)
  }
}

/** Parse-side remark plugin; the serializer never sees these as links at all. */
function remarkPlainUrlLiterals() {
  return (tree: MdastNode, file?: { value?: unknown }) => {
    const source = typeof file?.value === 'string' ? file.value : ''
    if (!source) return
    demoteLiterals(tree, source)
  }
}

/**
 * True for a rule that only exists to keep text from becoming an autolink.
 *
 * The three rules are `.` (after `www`), `:` (before `//`) and `@`; all are
 * `inConstruct: 'phrasing'`, list `autolink` in `notInConstruct`, and are the
 * only ones shaped by `before`/`after` text. That last part matters: the
 * strikethrough `~` rule also lists `autolink`, and dropping it would let a
 * literal `~` be re-read as emphasis.
 */
function isAutolinkGuard(rule: UnsafeRule): boolean {
  if (rule.inConstruct !== 'phrasing') return false
  if (!rule.before && !rule.after) return false
  const notIn = Array.isArray(rule.notInConstruct) ? rule.notInConstruct : [rule.notInConstruct]
  return notIn.includes('autolink')
}

function stripAutolinkEscape(extension: MarkdownExtension): void {
  if (Array.isArray(extension.unsafe)) {
    extension.unsafe = extension.unsafe.filter((rule) => !isAutolinkGuard(rule))
  }
  // `mdast-util-to-markdown` nests gfm's extensions one level and merges their
  // `unsafe` lists when it compiles, so the filter has to reach them too.
  for (const child of extension.extensions ?? []) stripAutolinkEscape(child)
}

/**
 * Serialize-side half of the same decision: with nothing parsing literals into
 * links any more, the escape that prevented exactly that has no purpose left.
 *
 * The filter cannot run when this attacher is called. Milkdown registers
 * `remarkGFMPlugin` as an editor plugin, so remark-gfm's own attacher may be
 * appended to the processor *after* this one, and `toMarkdownExtensions` is
 * still empty at freeze time (measured in dev: the list was `undefined`). What
 * is already there is `remark-stringify`'s compiler, applied at InitReady — so
 * wrap it and strip on every compile, which is after every attacher has run.
 */
function remarkNoAutolinkEscape(this: ProcessorLike): void {
  const processor = this as CompilableProcessor
  const previous = processor.compiler
  if (typeof previous !== 'function') return
  const compile = previous as (...args: unknown[]) => unknown
  processor.compiler = function (this: unknown, ...args: unknown[]) {
    const extensions = processor.data('toMarkdownExtensions')
    if (Array.isArray(extensions)) {
      for (const extension of extensions as MarkdownExtension[]) stripAutolinkEscape(extension)
    }
    return compile.apply(this, args)
  }
}

/**
 * Registers both passes. Appended after preset-gfm's own remark plugin so the
 * link nodes it produced are still in the tree. Runs inside the schema timer,
 * where `remarkPluginsCtx` is already populated.
 */
export function patchPlainUrlLiterals(ctx: Ctx): void {
  ctx.update(remarkPluginsCtx, (plugins) => [
    ...plugins,
    { plugin: remarkPlainUrlLiterals, options: {} },
    { plugin: remarkNoAutolinkEscape, options: {} }
  ])
}
