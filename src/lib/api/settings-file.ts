// MARK#EZVE.COM
/**
 * Low-level settings-file bridge. Kept separate from `api/tauri.ts` because
 * that module imports i18n, which imports the settings store — importing it
 * from the store would create a dependency cycle. This file has no such
 * imports and only touches the three data-directory commands.
 */
import { invoke } from '@tauri-apps/api/core'

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export interface DataDirInfo {
  /** Currently used directory (legacy field, equals one of the paths below). */
  path: string
  /** True when the OS user-space fallback is in use. */
  fallback: boolean
  /** Directory containing the running executable. */
  executableDir: string
  /** `<exe>/data` — the preferred location. */
  primaryPath: string
  /** `%APPDATA%/com.ezve.markdrawer/data` — the fallback location. */
  fallbackPath: string
  /** `primary` | `fallback` | `unavailable`. */
  active: 'primary' | 'fallback' | 'unavailable'
}

export async function settingsDataDir(): Promise<DataDirInfo | null> {
  if (!isTauri) return null
  try {
    return await invoke<DataDirInfo>('settings_data_dir')
  } catch {
    return null
  }
}

/**
 * Reads the settings file; `null` means a fresh install.
 *
 * Errors propagate on purpose: silently reporting "no file" for an unreadable one
 * makes `init()` treat it as a fresh install and write the defaults over it
 * (TASKS E43). The caller keeps the in-memory state instead.
 */
export async function loadSettingsFile(): Promise<string | null> {
  if (!isTauri) return null
  return await invoke<string | null>('load_settings')
}

/**
 * Renames `data/settings.json` to `settings.broken-<stamp>.json` and returns that
 * path, or `null` when there was nothing to move.
 *
 * Called only after the frontend's own `JSON.parse` failed. Throwing is
 * meaningful here: a rename that could not happen means the original is still in
 * place, so the session must stop writing rather than replace it with defaults.
 */
export async function quarantineSettingsFile(): Promise<string | null> {
  if (!isTauri) return null
  return await invoke<string | null>('quarantine_settings')
}

export async function saveSettingsFile(json: string): Promise<DataDirInfo | null> {
  if (!isTauri) return null
  try {
    return await invoke<DataDirInfo>('save_settings', { json })
  } catch {
    return null
  }
}

/**
 * Open-tab session (`data/session.json`). Kept apart from settings so a tab
 * change never rewrites the user's preferences; both writes are atomic in Rust.
 */
export async function loadSessionFile(): Promise<string | null> {
  if (!isTauri) return null
  try {
    return await invoke<string | null>('load_session')
  } catch {
    return null
  }
}

export async function saveSessionFile(json: string): Promise<boolean> {
  if (!isTauri) return false
  try {
    await invoke('save_session', { json })
    return true
  } catch {
    return false
  }
}
