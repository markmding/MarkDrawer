// MARK#EZVE.COM
/**
 * In-app confirmation / text-input dialogs.
 *
 * Why this exists: the desktop build cannot use the browser globals.
 * `tauri-plugin-dialog` injects an init script that replaces `window.confirm`
 * with an **async** function, so `if (!window.confirm(...))` is always truthy
 * and the dialog's answer arrives after the action already ran (a dirty tab was
 * closed before the user could cancel, the recycle bin was emptied without
 * consent). `window.prompt` is not implemented by WebView2 at all and returns
 * `null`, which silently disabled rename / new-folder. This module owns both
 * interactions with one themable, keyboard-driven in-app modal.
 *
 * Requests are queued: a quit prompt can arrive while a tab prompt is still
 * open, and neither may be dropped.
 */

export type AskButtonKind = 'default' | 'primary' | 'danger' | 'ghost'

export interface AskButton {
  id: string
  label: string
  kind?: AskButtonKind
}

export interface AskInput {
  value: string
  placeholder?: string
}

export interface AskRequest {
  id: number
  title: string
  message: string
  /** Muted extra line, e.g. a file path or the reason of the prompt. */
  detail?: string
  buttons: AskButton[]
  /** Answer used by Esc, the backdrop and the × button. `null` = no cancel. */
  cancelId: string | null
  /**
   * Button that takes focus when the dialog opens, overriding the safe default.
   *
   * A destructive prompt normally focuses its cancel button (ADR-044), so Enter
   * cancels and the user has to Tab to reach the danger button. Callers that
   * want Enter to confirm pass the danger id here — deliberately, one prompt at a
   * time, because the dialog is then armed the moment it appears.
   */
  focusId?: string
  input?: AskInput
  /** Returns a message to keep the dialog open, or null to accept. */
  validate?: (value: string) => string | null
  /** Resolves with the button id, the typed text, or `null` when cancelled. */
  resolve: (value: string | null) => void
}

export interface AskOptions {
  title: string
  message: string
  detail?: string
  buttons: AskButton[]
  cancelId?: string | null
  /** Button to focus on open; see `AskRequest.focusId`. */
  focusId?: string
}

export interface AskTextOptions {
  title: string
  message: string
  /** Muted extra line under the message, e.g. the current name. */
  detail?: string
  value?: string
  placeholder?: string
  confirmLabel: string
  cancelLabel: string
  /** Optional validation; returning a message keeps the dialog open. */
  validate?: (value: string) => string | null
}

class AskStore {
  /**
   * `$state.raw`: the object carries a `resolve` callback, and the dialog only
   * needs to re-render when the whole request is replaced.
   */
  current = $state.raw<AskRequest | null>(null)
  /** Shown inside the dialog when `validate` rejects the typed text. */
  invalid = $state('')
  private queue: AskRequest[] = []
  private nextId = 1

  ask(options: AskOptions): Promise<string | null> {
    return this.enqueue({
      title: options.title,
      message: options.message,
      detail: options.detail,
      buttons: options.buttons,
      cancelId: options.cancelId ?? null,
      focusId: options.focusId
    })
  }

  askText(options: AskTextOptions): Promise<string | null> {
    return this.enqueue({
      title: options.title,
      message: options.message,
      detail: options.detail,
      buttons: [
        { id: 'ok', label: options.confirmLabel, kind: 'primary' },
        { id: 'cancel', label: options.cancelLabel, kind: 'ghost' }
      ],
      cancelId: 'cancel',
      input: { value: options.value ?? '', placeholder: options.placeholder },
      validate: options.validate
    })
  }

  /**
   * Called by the dialog once the user chooses. For text prompts `input` is the
   * field text; a rejecting `validate` keeps the dialog open and returns false.
   *
   * Dismissing is not an answer. Every close path (the ×, Esc, the backdrop, the
   * cancel button) funnels the cancel id through here, and a text prompt used to
   * resolve with its typed text instead of `null`: clicking outside the
   * save-template prompt saved a template named after the suggested name instead
   * of closing the prompt, which read as "any click confirms" (0.18.0).
   */
  settle(id: number, value: string | null, input?: string): boolean {
    const request = this.current
    if (!request || request.id !== id) return false
    const cancelled = value === null || (request.cancelId !== null && value === request.cancelId)
    if (request.input && !cancelled && request.validate) {
      const problem = request.validate(input ?? request.input.value)
      if (problem) {
        this.invalid = problem
        return false
      }
    }
    this.current = null
    this.invalid = ''
    if (cancelled) request.resolve(null)
    else if (request.input) request.resolve(input ?? request.input.value)
    else request.resolve(value)
    this.pump()
    return true
  }

  private enqueue(
    options: Omit<AskRequest, 'id' | 'resolve'>
  ): Promise<string | null> {
    return new Promise((resolve) => {
      const entry: AskRequest = { ...options, id: this.nextId++, resolve }
      if (this.current) this.queue.push(entry)
      else {
        this.invalid = ''
        this.current = entry
      }
    })
  }

  private pump(): void {
    const next = this.queue.shift()
    if (!next) return
    this.invalid = ''
    this.current = next
  }
}

export const askState = new AskStore()

/** Resolves with the chosen button id (`null` when cancelled/dismissed). */
export function ask(options: AskOptions): Promise<string | null> {
  return askState.ask(options)
}

/** Resolves with the typed text, or `null` when cancelled. */
export function askText(options: AskTextOptions): Promise<string | null> {
  return askState.askText(options)
}
