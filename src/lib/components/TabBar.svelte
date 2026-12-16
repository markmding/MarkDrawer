<script lang="ts">
  // MARK#EZVE.COM
  import type { Snippet } from 'svelte'
  import { t } from '../i18n'
  import { tabs, type Tab } from '../stores/tabs.svelte'

  // `leading` / `trailing` hold fixed buttons at both ends of the bar; only the
  // tab list between them scrolls. Closing is delegated because the unsaved
  // question belongs to the app shell, not to this presentational bar.
  let {
    onnew,
    onclose,
    leading,
    trailing
  }: {
    onnew: () => void
    onclose: (id: string) => void
    leading?: Snippet
    trailing?: Snippet
  } = $props()

  /**
   * Source files are colour-coded by family so a glance at the tab bar tells a
   * note from a JSON payload or a script. Markdown keeps the accent only when it
   * is NOT in 预览 (that is the quiet default).
   */
  const FAMILY_BY_EXT: Record<string, string> = {
    json: 'data', jsonc: 'data', json5: 'data', yaml: 'data', yml: 'data',
    toml: 'data', ini: 'data', conf: 'data', cfg: 'data', properties: 'data',
    env: 'data', csv: 'data', tsv: 'data', xml: 'data', svg: 'data',
    js: 'code', mjs: 'code', cjs: 'code', jsx: 'code', ts: 'code', mts: 'code',
    cts: 'code', tsx: 'code', py: 'code', rb: 'code', php: 'code', lua: 'code',
    r: 'code', rs: 'code', go: 'code', java: 'code', kt: 'code', kts: 'code',
    swift: 'code', c: 'code', h: 'code', cc: 'code', cpp: 'code', cxx: 'code',
    hpp: 'code', hxx: 'code', cs: 'code', fs: 'code', sql: 'code', m: 'code',
    mm: 'code', gradle: 'code', groovy: 'code', vue: 'code', svelte: 'code',
    astro: 'code', html: 'code', htm: 'code', sh: 'shell', bash: 'shell',
    zsh: 'shell', fish: 'shell', bat: 'shell', cmd: 'shell', ps1: 'shell',
    psm1: 'shell', css: 'style', scss: 'style', sass: 'style', less: 'style',
    styl: 'style'
  }

  /** Colour family for the tab's underline: markdown/source, code, data, … */
  function accentOf(tab: Tab): string {
    if (tab.kind === 'markdown') return tab.mode === 'wysiwyg' ? '' : 'markdown-source'
    const dot = tab.path.lastIndexOf('.')
    const ext = dot >= 0 ? tab.path.slice(dot + 1).toLowerCase() : ''
    return FAMILY_BY_EXT[ext] ?? 'text'
  }

  /** Human readable view mode for the hover title. */
  function modeLabel(tab: Tab): string {
    if (tab.kind !== 'markdown') return t('tab.modeSource')
    if (tab.mode === 'source') return t('tab.modeSource')
    if (tab.mode === 'split') return t('tab.modeSplit')
    return t('tab.modePreview')
  }

  /**
   * Where the file came from. The underline encodes view/type and the corner
   * triangle marks a standalone file, so this hover title is the readable form of
   * the same fact.
   */
  function originLabel(tab: Tab): string {
    return tabs.inDrawer(tab) ? t('tab.originDrawer') : t('tab.originFile')
  }

  /**
   * Roving tab stop plus arrow navigation, the native tab-strip contract:
   * Tab lands on the active tab (not on all thirty), Left/Right walk the strip
   * and activate as they go, Home/End jump to the ends. Activation matches a
   * click, so the note really switches; Ctrl+Tab is the global twin of this and
   * lives in `App.svelte` so it also works while the editor has focus.
   */
  function onTabKeydown(event: KeyboardEvent, index: number): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      tabs.select(tabs.tabs[index].id)
      return
    }
    const count = tabs.tabs.length
    let next = -1
    if (event.key === 'ArrowRight') next = (index + 1) % count
    else if (event.key === 'ArrowLeft') next = (index - 1 + count) % count
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = count - 1
    else return
    event.preventDefault()
    const target = tabs.tabs[next]
    if (!target) return
    tabs.select(target.id)
    // The strip is keyed by tab id, so the node for `next` already exists.
    const strip = (event.currentTarget as HTMLElement).parentElement
    strip?.querySelectorAll<HTMLElement>('.tab')[next]?.focus()
  }
</script>

<div class="tabbar" role="tablist" aria-label={t('tab.aria')}>
  {#if leading}
    <div class="tabbar-edge tabbar-leading">{@render leading()}</div>
  {/if}

  <div class="tabbar-scroll">
    {#each tabs.tabs as tab, index (tab.id)}
      <div
        class="tab"
        class:active={tabs.activeId === tab.id}
        data-accent={accentOf(tab)}
        data-mode={tab.mode}
        data-origin={tabs.inDrawer(tab) ? 'drawer' : 'file'}
        role="tab"
        tabindex={tabs.activeId === tab.id ? 0 : -1}
        aria-selected={tabs.activeId === tab.id}
        title={`${tab.id} · ${originLabel(tab)} · ${modeLabel(tab)}`}
        onclick={() => tabs.select(tab.id)}
        onkeydown={(event) => onTabKeydown(event, index)}
      >
        {#if tabs.conflictFor(tab.id)}
          <span
            class="tab-conflict"
            title={t('tab.conflict')}
            aria-label={t('tab.conflict')}
          >!</span>
        {:else if tab.dirty}
          <span class="tab-dot" title={t('tab.dirty')}></span>
        {/if}
        <span class="tab-title">{tab.title}</span>
        <button
          class="tab-close"
          title={t('tab.close')}
          aria-label={t('tab.closeAria', { title: tab.title })}
          tabindex="-1"
          onclick={(event) => {
            event.stopPropagation()
            onclose(tab.id)
          }}>×</button>
      </div>
    {/each}
    <button
      class="icon-btn tabbar-new"
      title={t('tab.newNote')}
      aria-label={t('tab.newNote')}
      onclick={onnew}>＋</button>
  </div>

  {#if trailing}
    <div class="tabbar-edge tabbar-trailing">{@render trailing()}</div>
  {/if}
</div>
