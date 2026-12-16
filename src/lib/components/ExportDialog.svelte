<script lang="ts">
  // MARK#EZVE.COM
  import { writeExportFile, writeExportFiles } from '../api/drawer'
  import { isTauri, pickExportFile, pickExportFolder } from '../api/tauri'
  import { downloadBase64, downloadText } from '../export/download'
  import { buildHtmlExport } from '../export/html'
  import { errorMessage, t } from '../i18n'
  import { settings } from '../stores/settings.svelte'
  import { themes } from '../stores/themes.svelte'
  import type { Tab } from '../stores/tabs.svelte'
  import type { ExportFile, HtmlExportMode } from '../types'
  import { modalFocus, holdDialogFocus } from '../ui/modal-focus'

  let {
    open,
    tab,
    onclose
  }: { open: boolean; tab: Tab | undefined; onclose: () => void } = $props()

  /** HTML is the only export format: PDF now lives in the print dialog. */
  let htmlMode = $state<HtmlExportMode>('single')
  let theme = $state<'light' | 'dark'>('light')
  let preview = $state('')
  let missing = $state<string[]>([])
  let busy = $state(false)
  /** Focus parks here while `busy` disables the button that started the export. */
  let panelEl = $state<HTMLElement | null>(null)
  let message = $state<{ kind: 'info' | 'warning' | 'danger'; text: string } | null>(null)

  // `theme: 'system'` must seed the dialog with the mode the user actually
  // sees, not with a stale stored value (`settings.resolvedTheme`).
  const resolvedTheme = $derived(settings.resolvedTheme)
  $effect(() => {
    if (!open) return
    htmlMode = settings.value.defaultHtmlMode
    theme = resolvedTheme
  })

  $effect(() => {
    if (!open || !tab) return
    const markdown = tab.content
    const title = tab.title
    const mode = theme
    const root = tab.root
    let cancelled = false

    const timer = setTimeout(() => {
      void buildHtmlExport({
        root,
        markdown,
        title,
        mode: 'single',
        theme: mode,
        renderDiagrams: settings.value.renderMermaid,
        customCss: themes.customCss
      })
        .then((result) => {
          if (cancelled) return
          preview = result.html
          missing = result.missing
          if (result.missing.length) {
            message = {
              kind: 'warning',
              text: t('export.missingWarning', {
                count: result.missing.length,
                list: result.missing.join(t('common.listSeparator'))
              })
            }
          }
        })
        .catch((error) => {
          if (!cancelled) {
            message = { kind: 'danger', text: t('export.previewFailed', { error: errorMessage(error) }) }
          }
        })
    }, 250)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  })

  async function exportHtml(): Promise<void> {
    // The button is disabled while busy, but a click can still land in the same
    // frame as the state change; without this a double click writes the export
    // twice (and opens two native save dialogs).
    if (!tab || busy) return
    busy = true
    holdDialogFocus(panelEl)
    message = null
    try {
      const result = await buildHtmlExport({
        root: tab.root,
        markdown: tab.content,
        title: tab.title,
        mode: htmlMode,
        theme,
        renderDiagrams: settings.value.renderMermaid,
        customCss: themes.customCss
      })
      if (result.missing.length) {
        missing = result.missing
        message = {
          kind: 'warning',
          text: t('export.missingSkipped', {
            count: result.missing.length,
            list: result.missing.join(t('common.listSeparator'))
          })
        }
      }

      if (htmlMode === 'single') {
        if (isTauri) {
          const target = await pickExportFile(`${tab.title}.html`, [
            { name: 'HTML', extensions: ['html'] }
          ])
          if (!target) return
          await writeExportFile(target, result.html)
          message = { kind: 'info', text: t('export.doneFile', { path: target }) }
        } else {
          downloadText(`${tab.title}.html`, result.html)
          message = { kind: 'info', text: t('export.doneDownload') }
        }
        return
      }

      if (isTauri) {
        const dest = await pickExportFolder()
        if (!dest) return
        const count = await writeExportFiles(dest, result.files)
        message = { kind: 'info', text: t('export.doneFiles', { count, dest }) }
      } else {
        browserWriteFiles(result.files)
        message = { kind: 'info', text: t('export.doneFolderDownload') }
      }
    } catch (error) {
      message = { kind: 'danger', text: t('export.failed', { error: errorMessage(error) }) }
    } finally {
      busy = false
    }
  }

  function close(): void {
    // Closing while a write is in the air hides its result; the dialog is
    // dismissible only at rest.
    if (busy) return
    onclose()
  }

  function browserWriteFiles(files: ExportFile[]): void {
    for (const file of files) {
      const name = file.path.split('/').pop() ?? 'file'
      if (file.encoding === 'base64') {
        downloadBase64(name, file.content, mimeOf(file.path))
      } else {
        downloadText(name, file.content)
      }
    }
  }

  function mimeOf(path: string): string {
    const ext = path.split('.').pop()?.toLowerCase()
    const map: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      svg: 'image/svg+xml'
    }
    return (ext && map[ext]) || 'application/octet-stream'
  }
</script>

{#if open && tab}
  <div
    class="modal-backdrop"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget) close()
    }}
  >
    <div
      class="modal export-modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('export.title', { title: tab.title })}
      tabindex="-1"
      bind:this={panelEl}
      use:modalFocus={{ onEscape: close }}
    >
      <div class="modal-head">
        <h2>{t('export.title', { title: tab.title })}</h2>
        <button class="icon-btn" title={t('common.close')} onclick={close} disabled={busy}>×</button>
      </div>

      <div class="modal-body export-body">
        <div class="export-options">
          <div class="field">
            <span class="field-label">{t('export.packMode')}</span>
            <div class="segmented">
              <button
                class:active={htmlMode === 'single'}
                onclick={() => (htmlMode = 'single')}>{t('export.single')}</button>
              <button
                class:active={htmlMode === 'folder'}
                onclick={() => (htmlMode = 'folder')}>{t('export.folder')}</button>
            </div>
            <span class="hint">
              {htmlMode === 'folder' ? t('export.folderHint') : t('export.singleHint')}
            </span>
          </div>

          <div class="field">
            <label for="export-theme">{t('export.theme')}</label>
            <select id="export-theme" bind:value={theme}>
              <option value="light">{t('export.light')}</option>
              <option value="dark">{t('export.dark')}</option>
            </select>
          </div>

          {#if missing.length}
            <div class="alert warning">
              {t('export.missing', { list: missing.join(t('common.listSeparator')) })}
            </div>
          {/if}

          {#if message}
            <div class="alert {message.kind}">{message.text}</div>
          {/if}
        </div>

        <div class="export-preview">
          <iframe
            class="preview-frame"
            title={t('export.preview')}
            sandbox="allow-same-origin"
            srcdoc={preview}
          ></iframe>
        </div>
      </div>

      <div class="modal-foot">
        <span class="faint" style="font-size:11px">{t('export.footnote')}</span>
        <span class="spacer"></span>
        <button class="button" onclick={close} disabled={busy}>{t('common.cancel')}</button>
        <button class="button primary" onclick={() => void exportHtml()} disabled={busy}>
          {busy ? t('export.processing') : t('export.exportHtml')}
        </button>
      </div>
    </div>
  </div>
{/if}

<style>
  .export-modal {
    width: min(1100px, 100%);
  }

  /*
   * Options are a narrow fixed column so the preview gets the space: a long
   * note previews like a real page instead of a 300 px sliver.
   */
  .export-body {
    display: grid;
    grid-template-columns: 272px minmax(0, 1fr);
    gap: 18px;
    align-items: start;
  }

  .export-options {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }

  .export-preview {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .export-body .preview-frame {
    height: min(66vh, 640px);
  }

  @media (max-width: 820px) {
    .export-body {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
