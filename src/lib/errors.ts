// MARK#EZVE.COM
/**
 * The prefix `src-tauri/src/error.rs` puts in front of every user-visible
 * backend failure: `[mk:<code>] <detail>` (E41, ADR-082).
 *
 * Kept in its own module with no imports so both `i18n/index.ts` and the Node
 * verification script can use it (`tools/verify-error-text.mjs`).
 */
export const BACKEND_ERROR_PREFIX = '[mk:'

export interface BackendError {
  code: string
  detail: string
}

/** `Error.message` for an `Error`, `String(value)` for anything else. */
export function reasonText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/**
 * Splits a backend failure into its stable code and its data payload.
 *
 * Returns `null` for everything else. In particular `CONFLICT:<stamp>` stays
 * unparsed: the save path matches that token verbatim to raise the conflict
 * banner, so it must never be treated as translatable text.
 */
export function parseBackendError(reason: unknown): BackendError | null {
  const text = reasonText(reason)
  if (!text.startsWith(BACKEND_ERROR_PREFIX)) return null
  const end = text.indexOf(']', BACKEND_ERROR_PREFIX.length)
  if (end < 0) return null
  const code = text.slice(BACKEND_ERROR_PREFIX.length, end)
  // Codes are `snake_case`; a malformed marker is not ours to interpret.
  if (!/^[a-z0-9_]+$/.test(code)) return null
  let detail = text.slice(end + 1)
  if (detail.startsWith(' ')) detail = detail.slice(1)
  return { code, detail }
}

/**
 * Resolves a labelled failure through `lookup`, substituting `{detail}`.
 *
 * Returns `null` when the text is not a labelled backend error, which lets the
 * caller fall back to its own handling. An unknown code yields the detail (or
 * the code, if the detail is empty) instead of a bare marker, so an error added
 * on the Rust side degrades to readable data.
 */
export function localizeBackendError(
  reason: unknown,
  lookup: (code: string) => string | undefined
): string | null {
  const parsed = parseBackendError(reason)
  if (!parsed) return null
  const template = lookup(parsed.code)
  if (!template) return parsed.detail || parsed.code
  return template.split('{detail}').join(parsed.detail)
}
