<script lang="ts">
  // MARK#EZVE.COM
  //
  // The pane shell for one Markdown tab. 预览 (dense Crepe) and 源码
  // (CodeMirror) are two independent surfaces that share `Tab.content`; this
  // component only decides which one is on screen and keeps the other mounted
  // (hidden) so switching never rebuilds a document and never loses undo.
  //
  // Consequences that matter:
  // - A tab opened in 源码 never loads Crepe until 预览 is requested, so any
  //   text file can be opened and edited even if the rich editor is slow.
  // - A failure inside Crepe is contained in RichSurface; switching to 源码
  //   does not depend on it (see the error card there).
  // - 分栏 is 预览 plus a read-only source mirror, both owned by RichSurface.
  import type { Tab } from '../stores/tabs.svelte'
  import { tabs } from '../stores/tabs.svelte'
  import { settings } from '../stores/settings.svelte'
  import { untrack } from 'svelte'
  import LazyRichSurface from './LazyRichSurface.svelte'
  import LazySourceView from './LazySourceView.svelte'

  let { tab, active = true }: { tab: Tab; active?: boolean } = $props()

  const mode = $derived(tab.mode)

  // Once a surface has been on screen it stays mounted for this tab: hiding it
  // keeps its undo history, caret and scroll offset, and makes switching
  // instant. The first state is decided by the mode the tab opened in.
  let sourceStarted = $state(untrack(() => mode === 'source' || mode === 'split'))
  let richStarted = $state(untrack(() => mode !== 'source'))
  $effect(() => {
    if (mode !== 'wysiwyg') sourceStarted = true
  })
  $effect(() => {
    if (mode !== 'source') richStarted = true
  })

  function saveOnBlur(): void {
    if (settings.value.autosaveBlur) void tabs.save(tab.id)
  }
</script>

<div class="editor-stage">
  {#if sourceStarted}
    <!-- Hidden, not destroyed, while 预览/分栏 is on screen. -->
    <div class="surface-layer" class:hidden={mode !== 'source'}>
      <LazySourceView
        value={tab.content}
        filename={tab.path}
        tabId={tab.id}
        visible={mode === 'source'}
        active={active && mode === 'source'}
        onchange={(next) => tabs.update(tab.id, next)}
        onblur={saveOnBlur}
      />
    </div>
  {/if}
  {#if richStarted}
    <div class="surface-layer" class:hidden={mode === 'source'}>
      <LazyRichSurface {tab} active={active && mode !== 'source'} />
    </div>
  {/if}
</div>
