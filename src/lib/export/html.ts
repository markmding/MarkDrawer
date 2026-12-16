// MARK#EZVE.COM
import { readAttachment } from '../api/drawer'
import { mimeOf } from '../mime'
import type { ExportFile, HtmlExportMode } from '../types'
import { collectAssetPaths, renderMarkdown, renderMermaid } from './markdown'
import { buildPlainPrintBody } from './pdf'
import { buildDocument, exportThemeCss } from './themes'

export interface HtmlExportOptions {
  root: string | null
  markdown: string
  title: string
  mode: HtmlExportMode
  theme: 'light' | 'dark'
  /** Set false to keep mermaid fenced blocks as source code */
  renderDiagrams?: boolean
  /** Drawer theme CSS appended after the built-in theme */
  customCss?: string
}

export interface HtmlExportResult {
  /** Standalone HTML document */
  html: string
  /** Files to write when exporting a folder (index.html + attachments) */
  files: ExportFile[]
  /** Referenced assets that could not be read from the drawer */
  missing: string[]
}

function replaceImageSources(
  html: string,
  resolver: (src: string) => string | null
): string {
  return html.replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi,
    (whole, prefix: string, quote: string, src: string) => {
      const replacement = resolver(src)
      return replacement ? `${prefix}${quote}${replacement}${quote}` : whole
    }
  )
}

export async function buildHtmlExport(options: HtmlExportOptions): Promise<HtmlExportResult> {
  const rendered = await renderMarkdown(options.markdown)
  const body =
    options.renderDiagrams === false
      ? rendered
      : await renderMermaid(rendered, options.theme === 'dark')

  const assets = collectAssetPaths(options.markdown)
  const base64 = new Map<string, string>()
  const missing: string[] = []

  for (const asset of assets) {
    const data = options.root ? await readAttachment(options.root, asset) : null
    if (data) base64.set(asset, data)
    else missing.push(asset)
  }

  if (options.mode === 'single') {
    const inlined = replaceImageSources(body, (src) => {
      const key = src.replace(/^\.\//, '')
      const data = base64.get(key)
      return data ? `data:${mimeOf(key)};base64,${data}` : null
    })
    return {
      html: buildDocument(options.title, inlined, options.theme, options.customCss),
      files: [],
      missing
    }
  }

  const html = buildDocument(options.title, body, options.theme, options.customCss)
  const files: ExportFile[] = [
    { path: 'index.html', encoding: 'utf8', content: html },
    ...assets
      .filter((asset) => base64.has(asset))
      .map((asset) => ({
        path: asset,
        encoding: 'base64' as const,
        content: base64.get(asset)!
      }))
  ]
  return { html, files, missing }
}

/**
 * Typography for a plain-text print.
 *
 * The built-in export CSS styles `pre` as a code card (background, border,
 * padding, smaller text); a printed text file should read like paper, not like
 * a highlighted code block, and it must keep the print font metrics so the
 * paginator and the printed page measure the same thing.
 */
const PLAIN_TEXT_CSS = `
.mk-plain {
  background: none; border: none; border-radius: 0; padding: 0; margin: 0;
  overflow: visible; white-space: pre-wrap; word-break: break-word;
  font-family: var(--mk-mono); font-size: inherit;
  line-height: var(--mk-print-line-height); color: var(--mk-text);
}
.mk-plain code { background: none; padding: 0; font: inherit; color: inherit; }
`

/**
 * Prints a plain-text file: escaped content, no Markdown rendering, no assets.
 *
 * Mirrors `HtmlExportResult` so the print dialog can use either builder without
 * a second state shape. `files` and `missing` stay empty — a text file cannot
 * reference an attachment.
 */
export function buildPlainTextExport(options: {
  text: string
  title: string
  theme: 'light' | 'dark'
  customCss?: string
}): HtmlExportResult {
  const customCss = PLAIN_TEXT_CSS + (options.customCss ? `\n${options.customCss}` : '')
  return {
    html: buildDocument(options.title, buildPlainPrintBody(options.text), options.theme, customCss),
    files: [],
    missing: []
  }
}

/** Preview document used inside the export dialog iframe. */
export async function buildPreview(
  markdown: string,
  title: string,
  theme: 'light' | 'dark',
  root: string | null
): Promise<string> {
  const result = await buildHtmlExport({
    root,
    markdown,
    title,
    mode: 'single',
    theme
  })
  return result.html
}

export function themeCssFor(theme: 'light' | 'dark'): string {
  return exportThemeCss(theme)
}