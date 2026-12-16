<script lang="ts">
  // MARK#EZVE.COM
  import * as api from '../api/drawer'
  import { errorMessage, t, type MessageKey } from '../i18n'
  import { stripExtension } from '../paths'
  import { modalFocus, holdDialogFocus } from '../ui/modal-focus'

  interface TemplateItem {
    name: string
    path: string
    content: string
  }

  // Template files ship with ASCII names (see src-tauri/src/paths.rs), so the
  // picker translates the known ones and shows anything else — a user's own
  // template in templates/ — under its file name.
  const TEMPLATE_LABELS: Record<string, MessageKey> = {
    note: 'newDoc.tplNote',
    daily: 'newDoc.tplDaily',
    todo: 'newDoc.tplTodo',
    meeting: 'newDoc.tplMeeting',
    project: 'newDoc.tplProject',
    book: 'newDoc.tplBook'
  }

  function templateLabel(name: string): string {
    const key = TEMPLATE_LABELS[name]
    return key ? t(key) : name
  }

  let {
    open,
    folder = '',
    root = '',
    onclose,
    oncreate
  }: {
    open: boolean
    folder?: string
    root?: string
    onclose: () => void
    oncreate: (name: string, content: string) => Promise<void> | void
  } = $props()

  /** Location hint: the full folder the new note will be created in. */
  const locationLabel = $derived(root ? [root, folder].join('/') : folder || t('newDoc.root'))

  let name = $state('')
  let selected = $state('')
  let templates = $state<TemplateItem[]>([])
  let loading = $state(false)
  let busy = $state(false)
  /** Focus parks here while `busy` disables the create button. */
  let panelEl = $state<HTMLElement | null>(null)
  let error = $state('')

  $effect(() => {
    if (!open) return
    name = t('newDoc.placeholder')
    selected = ''
    templates = []
    error = ''
    void loadTemplates()
  })

  async function loadTemplates(): Promise<void> {
    loading = true
    try {
      const assets = await api.listAppAssets('templates')
      templates = assets.map((file) => ({
        name: stripExtension(file.name),
        path: file.path,
        content: file.content
      }))
    } finally {
      loading = false
    }
  }

  async function submit(): Promise<void> {
    if (busy) return
    const trimmed = name.trim()
    if (!trimmed) {
      error = t('newDoc.nameRequired')
      return
    }
    const template = templates.find((item) => item.name === selected)
    error = ''
    busy = true
    holdDialogFocus(panelEl)
    try {
      await oncreate(trimmed, template?.content ?? '')
      onclose()
    } catch (cause) {
      error = errorMessage(cause)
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
      class="modal"
      role="dialog"
      aria-modal="true"
      aria-label={t('newDoc.title')}
      tabindex="-1"
      bind:this={panelEl}
      use:modalFocus={{ onEscape: onclose, initial: '#new-doc-name' }}
    >
      <div class="modal-head">
        <h2>{t('newDoc.title')}</h2>
        <button class="icon-btn" title={t('common.close')} onclick={onclose}>×</button>
      </div>

      <div class="modal-body">
        <div class="form-grid">
          <div class="field full">
            <label for="new-doc-name">{t('newDoc.name')}</label>
            <input
              id="new-doc-name"
              bind:value={name}
              placeholder={t('newDoc.placeholder')}
              oninput={() => (error = '')}
              onkeydown={(event) => {
                if (event.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter') void submit()
              }}
            />
            <span class="hint">
              {t('newDoc.location', { folder: locationLabel })}
            </span>
          </div>

          <div class="field full">
            <label for="new-doc-template">{t('newDoc.template')}</label>
            <select id="new-doc-template" bind:value={selected}>
              <option value="">{t('newDoc.blank')}</option>
              {#each templates as template (template.path)}
                <option value={template.name}>{templateLabel(template.name)}</option>
              {/each}
            </select>
            <span class="hint">
              {#if loading}
                {t('newDoc.loading')}
              {:else if templates.length === 0}
                {t('newDoc.noTemplates')}
              {:else}
                {t('newDoc.found', { count: templates.length })}
              {/if}
            </span>
          </div>
        </div>
        {#if error}
          <div class="alert danger" role="alert">{error}</div>
        {/if}
      </div>

      <div class="modal-foot">
        <span class="spacer"></span>
        <button class="button" onclick={onclose}>{t('newDoc.cancel')}</button>
        <button class="button primary" onclick={() => void submit()} disabled={busy}>
          {busy ? t('newDoc.creating') : t('newDoc.create')}
        </button>
      </div>
    </div>
  </div>
{/if}
