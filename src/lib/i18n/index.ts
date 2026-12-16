// MARK#EZVE.COM
import { localizeBackendError, reasonText } from '../errors'
import { settings, type Language } from '../stores/settings.svelte'
import { en } from './en'
import { zhCN, type MessageKey } from './zh-CN'

export type { MessageKey }
export type { Language }
/** Concrete locale after `system` has been resolved. */
export type Locale = 'zh' | 'en'

/**
 * Language choices, in display order. `system` comes first because it is the
 * default for a fresh install; concrete choices stay available for anyone who
 * wants the interface in a specific language regardless of the OS.
 */
export const LOCALES: Language[] = ['system', 'zh', 'en']

export function currentLocale(): Locale {
  return settings.resolvedLanguage
}

/** Endonyms for concrete languages; `system` is shown translated. */
export function localeLabel(language: Language): string {
  if (language === 'system') return t('settings.languageSystem')
  return language === 'en' ? 'English' : '中文'
}

/**
 * Translates a UI string. Reads the language from the settings store, so any
 * template or `$derived` that calls `t()` re-renders when the language changes.
 */
export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  const table = currentLocale() === 'en' ? en : zhCN
  let text: string = table[key] ?? zhCN[key] ?? key
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.split(`{${name}}`).join(String(value))
    }
  }
  return text
}

/** Whether the interface is currently in English. */
export function isEnglish(): boolean {
  return currentLocale() === 'en'
}

/**
 * Localizes anything the backend rejected.
 *
 * `[mk:<code>] <detail>` resolves through `errors.<code>`, with `{detail}`
 * replaced by the payload. A code the table does not know falls back to the
 * payload (then to the code), so an error added on the Rust side degrades to
 * readable data instead of printing a marker. Everything without the prefix —
 * a frontend `Error`, or `CONFLICT:<stamp>` — is returned unchanged.
 *
 * Reads the language through `currentLocale()`, so a template that calls this
 * re-renders when the interface language changes (a stored raw error would
 * otherwise keep the language it was caught in).
 */
export function errorMessage(reason: unknown): string {
  const localized = localizeBackendError(reason, (code) => {
    const table = currentLocale() === 'en' ? en : zhCN
    const template: unknown = table[`errors.${code}` as MessageKey]
    return typeof template === 'string' ? template : undefined
  })
  return localized ?? reasonText(reason)
}
