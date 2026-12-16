// MARK#EZVE.COM
/**
 * Shared single-line notice dialog.
 *
 * Lives here instead of inside `App.svelte` because components below the shell
 * need it too: on desktop `tauri-plugin-dialog`'s `init-iife.js` replaces
 * `window.alert` with an async native message box whose promise the call site
 * cannot await, so the flow carries on before the user has seen the text, and
 * CDP cannot assert on what it showed (`docs/AUDIT.md` A-61). Everything that
 * only informs the user must go through this helper (or `ask()` when the text
 * needs a specific title).
 */
import { t } from '../i18n'
import { ask } from './ask.svelte'

export function notify(message: string): Promise<string | null> {
  return ask({
    title: t('alerts.noticeTitle'),
    message,
    buttons: [{ id: 'ok', label: t('session.dismiss'), kind: 'primary' }],
    cancelId: 'ok'
  })
}
