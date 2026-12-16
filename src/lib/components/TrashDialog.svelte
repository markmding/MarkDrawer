<script lang="ts">
  // MARK#EZVE.COM
  import { emptyTrash, listTrash, purgeTrash, restoreTrash } from '../api/drawer'
  import { errorMessage, t } from '../i18n'
  import { drawer } from '../stores/drawer.svelte'
  import { ask } from '../ui/ask.svelte'
  import { modalFocus, holdDialogFocus } from '../ui/modal-focus'
  import type { TrashItem } from '../types'

  let { open, onclose }: { open: boolean; onclose: () => void } = $props()

  let items = $state<TrashItem[]>([])
  let busy = $state(false)
  /** Focus parks here while a row action disables the button that started it. */
  let panelEl = $state<HTMLElement | null>(null)
  let error = $state<string | null>(null)
  let notice = $state<string | null>(null)
  /** Discards results from a load that a newer open/restore already replaced. */
  let generation = 0

  async function load(): Promise<void> {
    const root = drawer.root
    if (!root) {
      items = []
      return
    }
    const current = ++generation
    busy = true
    error = null
    try {
      const result = await listTrash(root)
      if (current === generation) items = result
    } catch (reason) {
      if (current === generation) error = t('trash.failed', { error: errorMessage(reason) })
    } finally {
      if (current === generation) busy = false
    }
  }

  $effect(() => {
    const isOpen = open
    const root = drawer.root
    if (!isOpen || !root) return
    notice = null
    void load()
  })

  function when(ms?: number): string {
    if (!ms) return t('trash.unknownTime')
    try {
      return new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
        dateStyle: 'medium',
        timeStyle: 'short'
      }).format(new Date(ms))
    } catch {
      return new Date(ms).toLocaleString()
    }
  }

  function size(bytes?: number): string {
    if (bytes === undefined) return ''
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  }

  async function restore(item: TrashItem): Promise<void> {
    const root = drawer.root
    if (!root) return
    busy = true
    holdDialogFocus(panelEl)
    error = null
    try {
      const path = await restoreTrash(root, item.id)
      notice = t('trash.restored', { name: item.name, path })
      await drawer.refresh()
      await load()
    } catch (reason) {
      error = t('trash.failed', { error: errorMessage(reason) })
    } finally {
      busy = false
    }
  }

  async function purge(item: TrashItem): Promise<void> {
    const root = drawer.root
    if (!root) return
    const choice = await ask({
      title: t('ask.purgeTitle'),
      message: t('trash.confirmPurge', { name: item.name }),
      detail: item.originalRel ?? undefined,
      buttons: [
        { id: 'purge', label: t('trash.purge'), kind: 'danger' },
        { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
      ],
      cancelId: 'cancel'
    })
    if (choice !== 'purge') return
    busy = true
    holdDialogFocus(panelEl)
    error = null
    try {
      await purgeTrash(root, item.id)
      await load()
    } catch (reason) {
      error = t('trash.failed', { error: errorMessage(reason) })
    } finally {
      busy = false
    }
  }

  async function emptyAll(): Promise<void> {
    const root = drawer.root
    if (!root) return
    const choice = await ask({
      title: t('ask.emptyTrashTitle'),
      message: t('trash.confirmEmpty', { count: items.length }),
      buttons: [
        { id: 'empty', label: t('trash.emptyAll'), kind: 'danger' },
        { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
      ],
      cancelId: 'cancel'
    })
    if (choice !== 'empty') return
    busy = true
    holdDialogFocus(panelEl)
    error = null
    try {
      const removed = await emptyTrash(root)
      notice = t('trash.emptied', { count: removed })
      await load()
    } catch (reason) {
      error = t('trash.failed', { error: errorMessage(reason) })
    } finally {
      busy = false
    }
  }
</script>

{#if open}
  <div
    class="modal-backdrop"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget) onclose()
    }}
  >
    <div
      class="modal wide"
      role="dialog"
      aria-modal="true"
      aria-label={t('trash.title')}
      tabindex="-1"
      bind:this={panelEl}
      use:modalFocus={{ onEscape: onclose }}
    >
      <div class="modal-head">
        <h2>{t('trash.title')}</h2>
        <button class="icon-btn" title={t('common.close')} onclick={onclose}>×</button>
      </div>

      <div class="modal-body">
        <p class="hint" style="margin-top:0">{t('trash.hint')}</p>

        {#if error}
          <div class="alert danger">{error}</div>
        {/if}
        {#if notice}
          <div class="alert">{notice}</div>
        {/if}

        {#if busy && items.length === 0}
          <div class="empty">{t('trash.loading')}</div>
        {:else if items.length === 0}
          <div class="empty">{t('trash.empty')}</div>
        {:else}
          <div class="trash-list">
            {#each items as item (item.id)}
              <div class="trash-row">
                <span class="trash-icon" aria-hidden="true">{item.kind === 'dir' ? '📁' : '📄'}</span>
                <div class="trash-meta">
                  <div class="trash-name" title={item.originalRel ?? item.name}>
                    {item.name}
                    {#if item.legacy}
                      <span class="trash-badge" title={t('trash.legacyHint')}>{t('trash.legacy')}</span>
                    {/if}
                  </div>
                  <div class="trash-path" title={item.originalRel ?? t('trash.unknownPath')}>
                    {item.originalRel ?? t('trash.unknownPath')}
                  </div>
                  <div class="trash-time">
                    {when(item.deletedAt)}{#if size(item.size)} · {size(item.size)}{/if}
                  </div>
                </div>
                <div class="trash-actions">
                  <button class="button primary" disabled={busy} onclick={() => void restore(item)}>
                    {t('trash.restore')}
                  </button>
                  <button class="button danger" disabled={busy} onclick={() => void purge(item)}>
                    {t('trash.purge')}
                  </button>
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <div class="modal-foot">
        <button class="button ghost" disabled={busy} onclick={() => void load()}>
          {t('drawer.refresh')}
        </button>
        <button class="button danger" disabled={busy || items.length === 0} onclick={() => void emptyAll()}>
          {t('trash.emptyAll')}
        </button>
        <span class="spacer"></span>
        <button class="button" onclick={onclose}>{t('common.close')}</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .trash-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 12px;
  }

  .trash-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
  }

  .trash-icon {
    flex: none;
    font-size: 18px;
  }

  .trash-meta {
    flex: 1;
    min-width: 0;
  }

  .trash-name {
    display: flex;
    align-items: center;
    gap: 6px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .trash-badge {
    flex: none;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--bg-active);
    color: var(--text-muted);
    font-size: 10px;
    font-weight: 500;
  }

  .trash-path,
  .trash-time {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-muted);
    font-size: 11px;
  }

  .trash-time {
    color: var(--text-faint);
  }

  .trash-actions {
    display: flex;
    flex: none;
    gap: 6px;
  }

  .trash-actions .button {
    height: 26px;
    padding: 0 10px;
    font-size: 12px;
  }
</style>
