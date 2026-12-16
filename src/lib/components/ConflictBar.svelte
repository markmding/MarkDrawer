<script lang="ts">
  // MARK#EZVE.COM
  import { errorMessage, t } from '../i18n'
  import { tabs } from '../stores/tabs.svelte'
  import { ask } from '../ui/ask.svelte'

  const active = $derived(tabs.active)
  const reason = $derived(active ? tabs.conflictFor(active.id) : null)
  const visible = $derived(Boolean(active && reason))
  const missing = $derived(reason === 'missing')

  async function resolve(action: 'reload' | 'overwrite'): Promise<void> {
    if (!active) return
    const ok = await tabs.resolveConflict(active.id, action)
    // In-app dialog, never `window.alert`: on desktop the dialog plugin turns
    // the global into an async call the flow cannot wait for (AUDIT A-61).
    if (!ok && tabs.saveError) {
      await ask({
        title: t('alerts.noticeTitle'),
        message: errorMessage(tabs.saveError),
        buttons: [{ id: 'ok', label: t('session.dismiss'), kind: 'primary' }],
        cancelId: 'ok'
      })
    }
  }

  function discard(): void {
    if (active) tabs.close(active.id, true)
  }
</script>

{#if visible && active}
  <div class="conflict-bar" role="alert">
    <span>
      {missing
        ? t('conflict.missing', { title: active.title })
        : t('conflict.changed', { title: active.title })}
    </span>
    <span class="conflict-hint">
      {missing ? t('conflict.missingHint') : t('conflict.hint')}
    </span>
    <span class="spacer"></span>
    {#if missing}
      <button class="button ghost" onclick={discard}>
        {t('conflict.discard')}
      </button>
      <button class="button primary" onclick={() => void resolve('overwrite')}>
        {t('conflict.recreate')}
      </button>
    {:else}
      <button class="button ghost" onclick={() => void resolve('reload')}>
        {t('conflict.reload')}
      </button>
      <button class="button primary" onclick={() => void resolve('overwrite')}>
        {t('conflict.overwrite')}
      </button>
    {/if}
  </div>
{/if}
