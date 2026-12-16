// MARK#EZVE.COM
/**
 * Printing boundary. Desktop goes through the Rust commands (WebView2's own
 * print API), the browser demo has no printers and falls back to
 * `window.print()` through an iframe.
 */
import { invoke, isTauri } from './tauri'

export interface PrinterInfo {
  name: string
  isDefault: boolean
}

export interface PrintersPayload {
  printers: PrinterInfo[]
  /** Windows' default printer, when it reports one. */
  default: string | null
  /** False when the host cannot enumerate printers at all. */
  supported: boolean
}

export interface PrintSettingsPayload {
  /** Printer name; empty means the system default. */
  printer: string
  /** Already oriented: a landscape job swaps these. */
  paperWidthMm: number
  paperHeightMm: number
  landscape: boolean
  copies: number
  duplex: 'default' | 'none' | 'long' | 'short'
  color: 'default' | 'color' | 'grayscale'
  background: boolean
}

/** `succeeded` | `printerUnavailable` | `failed`. */
export interface PrintOutcome {
  status: string
  message: string | null
}

const NO_PRINTERS: PrintersPayload = { printers: [], default: null, supported: false }

export async function listPrinters(): Promise<PrintersPayload> {
  if (!isTauri) return NO_PRINTERS
  return invoke<PrintersPayload>('list_printers')
}

export async function printDocument(settings: PrintSettingsPayload): Promise<PrintOutcome> {
  // Unreachable in the UI: the dialog checks `supported` and falls back to the
  // iframe path. Technical message on purpose — it is a guard, not copy.
  if (!isTauri) throw new Error('print_document is unavailable in the browser demo')
  return invoke<PrintOutcome>('print_document', { settings })
}

/** Writes the print-only root of the window to `path` as a real PDF. */
export async function printToPdf(
  path: string,
  settings: PrintSettingsPayload
): Promise<void> {
  if (!isTauri) throw new Error('print_to_pdf is unavailable in the browser demo')
  await invoke('print_to_pdf', { path, settings })
}
