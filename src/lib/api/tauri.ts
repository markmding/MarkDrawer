// MARK#EZVE.COM
import { t } from '../i18n'
import type { AssociationStatus, ChangedPath } from '../types'

export const isTauri =
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/** Thin wrapper so the whole app can run in a plain browser for UI work. */
export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke: rawInvoke } = await import('@tauri-apps/api/core')
  return rawInvoke<T>(cmd, args)
}

/** Opens one text/Markdown file in single-file mode. */
export async function pickOpenFile(): Promise<string | null> {
  if (!isTauri) return null
  const { open } = await import('@tauri-apps/plugin-dialog')
  const selected = await open({
    directory: false,
    multiple: false,
    title: t('picker.file'),
    filters: [
      {
        name: t('picker.fileFilter'),
        extensions: [
          'md', 'markdown', 'txt', 'text', 'log', 'csv', 'tsv',
          'html', 'htm', 'json', 'jsonc', 'yml', 'yaml', 'toml',
          'css', 'js', 'ts', 'tsx', 'jsx', 'py', 'rs', 'go', 'java'
        ]
      }
    ]
  })
  return typeof selected === 'string' ? selected : null
}

export async function pickDrawerFolder(): Promise<string | null> {
  if (!isTauri) return null
  const { open } = await import('@tauri-apps/plugin-dialog')
  const selected = await open({
    directory: true,
    multiple: false,
    title: t('picker.drawer')
  })
  return typeof selected === 'string' ? selected : null
}

export async function pickExportFile(
  defaultPath: string,
  filters: { name: string; extensions: string[] }[]
): Promise<string | null> {
  if (!isTauri) return null
  const { save } = await import('@tauri-apps/plugin-dialog')
  const selected = await save({
    defaultPath,
    title: t('picker.exportFile'),
    filters
  })
  return typeof selected === 'string' ? selected : null
}

export async function pickExportFolder(): Promise<string | null> {
  if (!isTauri) return null
  const { open } = await import('@tauri-apps/plugin-dialog')
  const selected = await open({
    directory: true,
    multiple: false,
    title: t('picker.exportFolder')
  })
  return typeof selected === 'string' ? selected : null
}

/**
 * A document handed over by Explorer, the command line or a drop. `mode` is
 * `'source'` only for the「以源码模式打开」verb (`--source`); everything else
 * opens in the default preview.
 */
export interface OpenFileRequest {
  path: string
  mode: 'source' | null
}

/** Document path passed on the command line, if the app was launched with one. */
/**
 * Drains every document Windows handed over before the webview was ready.
 * A queue, not a single slot: launching three files in a burst must open three
 * tabs — the old command kept only the last one.
 */
export async function takeLaunchFiles(): Promise<OpenFileRequest[]> {
  if (!isTauri) return []
  try {
    return (await invoke<OpenFileRequest[]>('take_launch_files')) ?? []
  } catch {
    return []
  }
}

/** Reveals the window, which is created hidden to avoid a white startup flash. */
export async function showMainWindow(): Promise<void> {
  if (!isTauri) return
  try {
    await invoke('show_main_window')
  } catch {
    // Older backend: nothing to reveal, the window is visible already.
  }
}

export async function listenOpenFile(
  handler: (request: OpenFileRequest) => void
): Promise<() => void> {
  if (!isTauri) return () => {}
  const { listen } = await import('@tauri-apps/api/event')
  return listen<OpenFileRequest>('open-file', (event) => handler(event.payload))
}

export async function listenDrawerChanges(
  handler: (events: ChangedPath[]) => void
): Promise<() => void> {
  if (!isTauri) return () => {}
  const { listen } = await import('@tauri-apps/api/event')
  const unlisten = await listen<ChangedPath[]>('drawer:changed', (event) =>
    handler(event.payload)
  )
  return unlisten
}

/** External changes to single-file tabs (non-recursive, one folder per file). */
export async function listenFileChanges(
  handler: (events: ChangedPath[]) => void
): Promise<() => void> {
  if (!isTauri) return () => {}
  const { listen } = await import('@tauri-apps/api/event')
  const unlisten = await listen<ChangedPath[]>('files:changed', (event) => handler(event.payload))
  return unlisten
}

/**
 * Keeps the tray icon in sync with the close-to-tray setting and UI language.
 * The tray itself is created in Rust at startup and starts hidden.
 */
export async function syncTray(
  enabled: boolean,
  showLabel: string,
  quitLabel: string,
  tooltip: string
): Promise<void> {
  if (!isTauri) return
  await invoke('sync_tray', { enabled, showLabel, quitLabel, tooltip })
}

/** Hides the main window. `false` means no tray icon exists, so quit instead. */
export async function hideMainWindow(): Promise<boolean> {
  if (!isTauri) return false
  return invoke<boolean>('hide_main_window')
}

/** Ends the process after the frontend has flushed unsaved edits. */
export async function exitApp(): Promise<void> {
  if (!isTauri) return
  await invoke('exit_app')
}

/**
 * Portable Explorer integration: two independent verbs (preview / source)
 * under HKCU only. Never changes the Windows default handler.
 */
export async function fileAssociationStatus(): Promise<AssociationStatus> {
  if (!isTauri) {
    return {
      supported: false,
      preview: { registered: false, pointsToCurrentExe: false },
      source: { registered: false, pointsToCurrentExe: false }
    }
  }
  return invoke<AssociationStatus>('file_association_status')
}

export async function setFileAssociation(
  target: 'preview' | 'source',
  enabled: boolean,
  language?: string
): Promise<void> {
  if (!isTauri) throw new Error('desktop-only')
  await invoke('set_file_association', { target, enabled, language })
}

/**
 * Re-labels an existing registration after the UI language changed. The
 * backend keeps the command path and only rewrites the verb label / ProgID
 * description, and leaves a registration owned by another copy untouched.
 */
export async function syncAssociationLanguage(language: string): Promise<void> {
  if (!isTauri) return
  await invoke('sync_file_association_language', { language })
}

/**
 * The tray's "quit" item asks the frontend to save and exit, instead of
 * terminating the process behind the editor where unsaved edits would be lost.
 */
export async function listenRequestQuit(handler: () => void): Promise<() => void> {
  if (!isTauri) return () => {}
  const { listen } = await import('@tauri-apps/api/event')
  return listen('request-quit', () => handler())
}
