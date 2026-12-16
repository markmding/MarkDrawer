// MARK#EZVE.COM
import * as api from '../api/drawer'
import { settings } from './settings.svelte'

export interface ThemeItem {
  name: string
  path: string
  css: string
  /**
   * Whether the file also defines `:root[data-theme='dark']`. A palette without
   * it degrades to the built-in One dark half instead of mixing a light
   * background with dark-mode accents; the Settings dialog warns about it.
   */
  hasDark: boolean
}

/** `theme:<path>` → `<path>`; the built-in palette has no file (empty string). */
export function palettePath(id: string): string {
  return id.startsWith('theme:') ? id.slice('theme:'.length) : ''
}

/** A palette file must declare its dark half with this selector. */
const DARK_SELECTOR = /\[data-theme=(['"])dark\1\]/

class ThemeStore {
  items = $state<ThemeItem[]>([])
  customCss = $state('')
  loading = $state(false)

  /** Reads themes/*.css from the folder next to the executable. */
  async load(): Promise<void> {
    this.loading = true
    try {
      const assets = await api.listAppAssets('themes')
      this.items = assets.map((file) => ({
        name: file.name.replace(/\.css$/i, ''),
        path: file.path,
        css: file.content,
        hasDark: DARK_SELECTOR.test(file.content)
      }))
    } finally {
      this.loading = false
    }
    this.applySelection()
  }

  /** The palette currently in use, or `undefined` for the built-in One. */
  get selectedItem(): ThemeItem | undefined {
    const path = palettePath(settings.value.documentTheme)
    return path ? this.items.find((theme) => theme.path === path) : undefined
  }

  /**
   * Single entry point for picking a palette, shared by the Settings dialog and
   * the View ▸ Color theme menu so the rule lives in one place.
   *
   * A palette only supplies colours. Light/dark stays with the appearance
   * setting: selecting a palette must never flip the interface mode, otherwise
   * the two controls can contradict each other (`docs/DECISIONS.md` ADR-049).
   */
  selectDocumentTheme(value: string): void {
    settings.update({ documentTheme: value })
    this.applySelection()
  }

  /** Applies the selected palette CSS to the app (chrome, editor and export). */
  applySelection(): void {
    const path = palettePath(settings.value.documentTheme)
    const item = path ? this.items.find((theme) => theme.path === path) : undefined
    this.customCss = item?.css ?? ''
    if (typeof document === 'undefined') return

    let style = document.getElementById('mark-drawer-custom-theme') as HTMLStyleElement | null
    if (!style) {
      style = document.createElement('style')
      style.id = 'mark-drawer-custom-theme'
      document.head.appendChild(style)
    }
    style.textContent = this.customCss
  }
}

export const themes = new ThemeStore()
