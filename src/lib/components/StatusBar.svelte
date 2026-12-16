<script lang="ts">
  // MARK#EZVE.COM
  import { APP_VERSION } from '../brand'
  import { isDemoRoot } from '../api/drawer'
  import { CONVERT_OPTIONS } from '../encoding'
  import { errorMessage, t } from '../i18n'
  import { tabs } from '../stores/tabs.svelte'
  import { drawer } from '../stores/drawer.svelte'
  import type { Encoding, Eol } from '../types'

  const active = $derived(tabs.active)
  /** Folder of the active tab (single-file mode shows the file's own folder). */
  const rootLabel = $derived(tabs.active?.root ?? drawer.root ?? '')
  const rootIsDemo = $derived(
    drawer.isDemo && rootLabel === drawer.root
  )

  let stats = $state({ words: 0, lines: 0 })

  /** Counts words/lines; debounced because it scans the whole document. */
  function countStats(content: string): { words: number; lines: number } {
    const text = content
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`[^`]*`/g, ' ')
      .replace(/[#>*_~|-]/g, ' ')
    const cjk = (text.match(/[㐀-鿿぀-ヿ가-힯]/g) ?? []).length
    const latin = text
      .replace(/[㐀-鿿぀-ヿ가-힯]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean).length
    return { words: cjk + latin, lines: content.split('\n').length }
  }

  $effect(() => {
    const content = active?.content ?? ''
    const timer = setTimeout(() => {
      stats = countStats(content)
    }, 150)
    return () => clearTimeout(timer)
  })

  const saveState = $derived.by(() => {
    if (!active) return { label: '', cls: '' }
    if (active.saving) return { label: t('status.saving'), cls: 'dirty' }
    if (tabs.saveError) return { label: t('status.saveFailed'), cls: 'error' }
    // The demo drawer has no disk file: `tabs.save` refuses and keeps the tab
    // dirty, so say why instead of leaving a dot that never clears.
    if (active.dirty && isDemoRoot(active.root)) {
      return { label: t('status.demoUnsaved'), cls: 'dirty' }
    }
    if (active.dirty) return { label: t('status.unsaved'), cls: 'dirty' }
    return { label: t('status.saved'), cls: '' }
  })

  const saveHint = $derived(
    active && isDemoRoot(active.root) ? t('status.demoUnsavedTitle') : ''
  )

  const encodingValue = $derived(
    active ? (active.encoding === 'utf8' && active.bom ? 'utf8-bom' : active.encoding) : 'utf8'
  )

  function changeEncoding(event: Event): void {
    if (!active) return
    const value = (event.currentTarget as HTMLSelectElement).value
    if (value === 'utf8-bom') tabs.setEncoding(active.id, 'utf8', true)
    else tabs.setEncoding(active.id, value as Encoding, false)
  }

  function changeEol(event: Event): void {
    if (!active) return
    tabs.setEol(active.id, (event.currentTarget as HTMLSelectElement).value as Eol)
  }
</script>

<footer class="statusbar">
  <span
    class="status-mode"
    title={
      drawer.isDemo
        ? t('status.modeDemo')
        : drawer.isOpen
          ? t('status.modeDrawer')
          : tabs.active
            ? t('status.modeSingle')
            : t('status.modeWelcome')
    }>
    {#if drawer.isDemo}
      {t('status.modeDemo')}
    {:else if drawer.isOpen}
      {t('status.modeDrawer')}
    {:else if tabs.active}
      {t('status.modeSingle')}
    {/if}
  </span>
  <span title={rootLabel}>
    {#if rootLabel}{rootIsDemo ? t('drawer.demoBadge') : rootLabel}{/if}
  </span>
  <span class="spacer"></span>
  {#if active}
    {#if active.kind === 'text'}<span class="faint">{t('status.textFile')}</span>{/if}
    <span>{t('status.stats', { words: stats.words, lines: stats.lines })}</span>
    <select
      class="status-select"
      aria-label={t('status.encodingAria')}
      title={t('status.encodingTitle')}
      value={encodingValue}
      onchange={changeEncoding}
    >
      {#each CONVERT_OPTIONS as option (option.label)}
        <option value={option.bom ? 'utf8-bom' : option.id}>{option.label}</option>
      {/each}
    </select>
    <select
      class="status-select"
      aria-label={t('status.eolAria')}
      title={t('status.eolTitle')}
      value={active.eol}
      onchange={changeEol}
    >
      <option value="lf">LF</option>
      <option value="crlf">CRLF</option>
    </select>
    <span title={tabs.saveError ? errorMessage(tabs.saveError) : saveHint}>
      <span class="status-dot {saveState.cls}"></span>{saveState.label}
    </span>
  {:else}
    <span class="faint">{t('status.idle', { version: APP_VERSION })}</span>
  {/if}
</footer>
