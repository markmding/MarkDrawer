// MARK#EZVE.COM
/** Menu-driven formatting actions handled by the active WYSIWYG editor. */

export type EditorAction =
  | 'strong'
  | 'emphasis'
  | 'strikethrough'
  | 'inlineCode'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'heading4'
  | 'heading5'
  | 'heading6'
  | 'paragraph'
  | 'blockquote'
  | 'bulletList'
  | 'orderedList'
  | 'codeBlock'
  | 'table'
  | 'taskStatus'

type Handler = (action: EditorAction) => boolean

let handler: Handler | null = null

/** Called by EditorPane when a Milkdown instance is ready. */
export function setEditorActionHandler(next: Handler | null): void {
  handler = next
}

/**
 * Clears the handler only when it is still `next`. Panes install and release on
 * activation; without the identity check a pane that is shutting down could
 * wipe the handler the newly active pane just installed.
 */
export function releaseEditorActionHandler(next: Handler | null): void {
  if (handler === next) handler = null
}

/** Returns false when no Markdown editor is mounted. */
export function runEditorAction(action: EditorAction): boolean {
  return handler ? handler(action) : false
}