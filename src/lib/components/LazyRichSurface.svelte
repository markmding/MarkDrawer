<script lang="ts">
  // MARK#EZVE.COM
  // Crepe + CodeMirror inside blocks is the heaviest part of the frontend.
  // Loading it on demand keeps 源码-first tabs (including the Explorer
  // 「以源码模式打开」 setting) free of that cost entirely.
  import type { Tab } from '../stores/tabs.svelte'
  import { t } from '../i18n'

  let { tab, active = true }: { tab: Tab; active?: boolean } = $props()

  let Loaded = $state<any>(null)
  /** A rejected chunk import used to leave the placeholder on screen forever. */
  let failed = $state(false)
  let attempt = $state(0)

  $effect(() => {
    // Reading `attempt` makes retry re-run this effect.
    void attempt
    let cancelled = false
    failed = false
    void import('./RichSurface.svelte').then(
      (module) => {
        if (!cancelled) Loaded = module.default
      },
      () => {
        if (!cancelled) failed = true
      }
    )
    return () => {
      cancelled = true
    }
  })
</script>

{#if Loaded}
  <Loaded {tab} {active} />
{:else if failed}
  <div class="surface-loading">
    <p>{t('editor.chunkFailed')}</p>
    <button class="btn" onclick={() => (attempt += 1)}>{t('editor.retry')}</button>
  </div>
{:else}
  <div class="surface-loading">{t('editor.loadingPreview')}</div>
{/if}
