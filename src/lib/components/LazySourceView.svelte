<script lang="ts">
  // MARK#EZVE.COM
  // CodeMirror is ~1MB of JS; only pull it in when the source view is used.
  import { t } from '../i18n'

  let {
    value,
    filename = '',
    tabId = '',
    onchange = () => {},
    onblur,
    readonly = false,
    visible = true,
    active = true,
    onready,
    onbeforeupdate
  }: {
    value: string
    filename?: string
    /** Tab id for the caret hand-off between 预览 and 源码. */
    tabId?: string
    onchange?: (next: string) => void
    onblur?: () => void
    readonly?: boolean
    /** False while 预览/分栏 is on screen. */
    visible?: boolean
    /** False for tabs that are mounted but hidden; they must not own find/text ops. */
    active?: boolean
    onready?: (view: import('@codemirror/view').EditorView | null) => void
    onbeforeupdate?: () => void
  } = $props()

  let Loaded = $state<any>(null)
  /** A rejected chunk import used to leave the loading text on screen forever. */
  let failed = $state(false)
  let attempt = $state(0)

  $effect(() => {
    // Reading `attempt` makes retry re-run this effect.
    void attempt
    let cancelled = false
    failed = false
    void import('./SourceView.svelte').then(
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
  <Loaded {value} {filename} {tabId} {onchange} {onblur} {readonly} {visible} {active} {onready} {onbeforeupdate} />
{:else if failed}
  <div class="empty">
    <p>{t('editor.chunkFailed')}</p>
    <button class="btn" onclick={() => (attempt += 1)}>{t('editor.retry')}</button>
  </div>
{:else}
  <div class="empty">{t('editor.loadingSource')}</div>
{/if}
