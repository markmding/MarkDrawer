// MARK#EZVE.COM
import type { FindSurface } from './find-core'
import { splitFrontmatter } from '../markdown/frontmatter'
import type { OpRange } from './text-ops'

/**
 * A text-ops surface: the active editor exposes its whole document as text and
 * accepts a rewritten document back. One instance is registered at a time
 * (the rich editor while 预览 / 分栏 is shown, the source view while 源码 or on
 * plain-text tabs), mirroring the find-engine registration.
 */
export interface TextOpsEngine {
  readonly surface: FindSurface
  /** True when the document is editable by text ops. */
  readonly editable: boolean
  /** The current whole-document text, including any YAML front matter. */
  getText(): string
  /** Rewrites the document. */
  setText(replacement: string): void
  /**
   * Caret / selection in whole-document text coordinates (the same space as
   * `getText`). Collapsed selections are returned too, so line ops know which
   * line the caret is on. `null` means the surface cannot report it.
   */
  getSelection(): OpRange | null
}

/** Selection range of the registered surface, in full-document coordinates. */
export function activeTextSelection(): OpRange | null {
  return engine?.getSelection() ?? null
}

/** Whole-document text of the registered surface (used to locate search hits). */
export function activeText(): string {
  return engine?.getText() ?? ''
}

let engine: TextOpsEngine | null = null

/**
 * Reactive caret availability, used to disable caret-dependent menu items.
 * We deliberately do NOT call `getSelection()` here: the rich editor obtains
 * exact Markdown offsets by serializing a transaction copy with a marker,
 * which is too expensive to run on every selection change. A registered text
 * ops surface is the reliable, cheap signal that a caret exists.
 */
export const caretState = $state({ available: false })

export function registerTextOpsEngine(next: TextOpsEngine): void {
  engine = next
  caretState.available = true
}

export function unregisterTextOpsEngine(current: TextOpsEngine): void {
  if (engine !== current) return
  engine = null
  caretState.available = false
}

/** Applies a whole-document transformation to the active surface. */
export function transformActiveText(fn: (text: string) => string): boolean {
  if (!engine || !engine.editable) return false
  const current = engine.getText()
  const next = fn(current)
  if (next === current) return false
  engine.setText(next)
  return true
}

/**
 * Transforms the active surface's body (no YAML) — used by line operations so
 * they never delete the YAML front matter fences. The `fullPrefix` is the
 * unchanged YAML so the persisted document keeps it.
 */
export function transformActiveBody(
  fn: (body: string, yaml: string) => { body: string; yaml: string }
): boolean {
  if (!engine || !engine.editable) return false
  const full = engine.getText()
  const { frontmatter: yaml, body } = splitFrontmatter(full)
  const next = fn(body, yaml)
  const nextFull = next.yaml + next.body
  if (nextFull === full) return false
  engine.setText(nextFull)
  return true
}

/**
 * Builds a rich-editor surface. The ProseMirror document holds the body (no
 * YAML); the caller supplies the current YAML, a body reader, a body writer
 * (`replaceAll(markdown, true)` so the tab is not marked dirty by a serializer
 * round-trip), and a full-text persister so the saved file keeps the YAML.
 */
export function createRichTextOpsEngine(
  surface: FindSurface,
  getBody: () => string,
  writeBody: (body: string) => void,
  getYaml: () => string,
  persistFull: (full: string) => void,
  getSelection: () => OpRange | null
): TextOpsEngine {
  return {
    surface,
    editable: true,
    getText(): string {
      return getYaml() + getBody()
    },
    setText(replacement: string): void {
      const { frontmatter, body } = splitFrontmatter(replacement)
      writeBody(body)
      persistFull(frontmatter + body)
    },
    getSelection
  }
}

/**
 * Builds a source / plain-text surface whose CodeMirror buffer *is* the
 * document. `getText`/`setText` talk to the buffer directly.
 */
export function createCodeTextOpsEngine(
  surface: FindSurface,
  getText: () => string,
  setText: (text: string) => void,
  editable: boolean,
  getSelection: () => OpRange | null
): TextOpsEngine {
  return {
    surface,
    editable,
    getText,
    setText,
    getSelection
  }
}
