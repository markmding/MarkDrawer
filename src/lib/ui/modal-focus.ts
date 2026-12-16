// MARK#EZVE.COM

/**
 * The keyboard contract every modal dialog in the app shares.
 *
 * `AskDialog` implements this inline (it also owns Enter and a named initial
 * focus, and its buttons are generated from a request). Every other dialog was
 * mouse-only: opening one left focus on whatever opened it, Tab walked the
 * controls *behind* the overlay, and Escape did nothing at all — measured on
 * 0.20.3, where 8 consecutive Tab presses from an open Settings dialog landed
 * on eight background controls and Escape left the panel on screen.
 *
 * The action is behaviour-only: it reads and moves focus inside `node`, never
 * renders, so a dialog keeps its own markup and styling.
 *
 * Usage: `use:modalFocus={{ onEscape: close }}` on the `role="dialog"` element
 * (the `.modal` panel, not the backdrop).
 */
export interface ModalFocusOptions {
  /**
   * What Escape does. Dialogs that refuse to dismiss mid-operation pass their
   * own `close()`, whose `busy` guard already decides whether to act.
   */
  onEscape?: () => void
  /**
   * Selector for the control that should own focus on open. Without it the
   * panel itself takes focus (`tabindex="-1"`), which is deliberate: focusing a
   * button would make a reflexive Enter press close the dialog.
   */
  initial?: string
}

const FOCUSABLE = [
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'a[href]',
  'summary',
  '[tabindex]:not([tabindex="-1"])'
].join(', ')

/**
 * Keeps a dialog's keyboard contract alive while a job is running.
 *
 * Disabling the control that was just pressed makes the browser move focus to
 * `<body>`, and both halves of `modalFocus` — the Tab ring and the Escape
 * listener — live on the panel, so they stop working until the user clicks
 * again (measured in the print dialog's 「保存为 PDF…」 flow). Every dialog that
 * sets a `busy` flag follows `busy = true` with this, which parks focus on the
 * panel for the whole operation; closing still hands focus back to whatever
 * opened the dialog, because that happens in the action's `destroy`.
 */
export function holdDialogFocus(panel: HTMLElement | null | undefined): void {
  panel?.focus()
}

export function modalFocus(node: HTMLElement, options: ModalFocusOptions = {}) {
  let opts = options
  // Captured before the panel steals focus, so closing can hand it back.
  const previous = document.activeElement as HTMLElement | null

  /**
   * Re-read on every key press on purpose: a collapsed `<details>` group has no
   * client rects, so its controls must appear in the ring only once opened, and
   * the print dialog rebuilds its option rows as the job changes.
   */
  function focusables(): HTMLElement[] {
    return Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => el.getClientRects().length > 0
    )
  }

  function focusInitial(): void {
    const target = opts.initial ? node.querySelector<HTMLElement>(opts.initial) : null
    ;(target ?? node).focus()
  }

  function onKeydown(event: KeyboardEvent): void {
    // An input method owns Escape/Enter while a candidate list is open.
    if (event.isComposing || event.keyCode === 229) return

    if (event.key === 'Escape') {
      // A nested dialog closes itself and must win over the dialog underneath:
      // the print dialog's template manager is a `role="dialog"` panel inside
      // the print dialog. `defaultPrevented` cannot decide this, because
      // Svelte delegates `keydown` to the app root — the inner panel's handler
      // only runs *after* this listener (which sits on the outer panel), so
      // both would fire and one Escape would close the job dialog too.
      const focused = document.activeElement as HTMLElement | null
      const owner = focused?.closest?.('[role="dialog"]')
      if (owner && owner !== node) return
      if (!opts.onEscape) return
      event.preventDefault()
      event.stopPropagation()
      opts.onEscape()
      return
    }

    if (event.key !== 'Tab') return
    const nodes = focusables()
    if (nodes.length === 0) {
      event.preventDefault()
      node.focus()
      return
    }
    const index = nodes.indexOf(document.activeElement as HTMLElement)
    const last = nodes.length - 1
    if (event.shiftKey) {
      if (index <= 0) {
        event.preventDefault()
        nodes[last].focus()
      }
      return
    }
    if (index === -1 || index === last) {
      event.preventDefault()
      nodes[0].focus()
    }
  }

  node.addEventListener('keydown', onKeydown)
  focusInitial()

  return {
    update(next: ModalFocusOptions): void {
      // Never re-focus here: `update` runs whenever the caller's object literal
      // is re-created, which would yank the caret out of a field mid-typing.
      opts = next
    },
    destroy(): void {
      node.removeEventListener('keydown', onKeydown)
      if (previous?.isConnected) previous.focus()
    }
  }
}
