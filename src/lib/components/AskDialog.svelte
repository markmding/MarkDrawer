<script lang="ts">
  // MARK#EZVE.COM
  //
  // One modal for every "are you sure?" / "type a name" question. Mounted once
  // by App.svelte and driven by `askState`; see lib/ui/ask.svelte.ts for why the
  // browser `confirm`/`prompt` globals cannot be used in the desktop build.
  import { tick } from 'svelte'
  import { t } from '../i18n'
  import { askState, type AskButton } from '../ui/ask.svelte'

  let field = $state<HTMLInputElement | null>(null)
  let foot = $state<HTMLElement | null>(null)
  /** Local mirror of the text prompt; the request object is not reactive. */
  let text = $state('')

  const request = $derived(askState.current)
  /** Text prompt: the field is the place to be, not the buttons. */
  const hasInput = $derived(!!request?.input)

  // Focus moves into the dialog on open (and after a queued prompt replaces
  // another), so Enter/Esc work without a click and the input is ready to type.
  $effect(() => {
    const id = request?.id ?? 0
    if (!id) return
    text = request?.input?.value ?? ''
    const textPrompt = hasInput
    // Deferred one microtask: the dialog is flushed in this update, so `field`
    // can still be unbound while the effect body runs. On the first prompt the
    // focus silently stayed on the button that opened the prompting dialog.
    void tick().then(() => {
      if (askState.current?.id !== id) return
      if (textPrompt) {
        field?.focus()
        // Selected once, when the prompt opens: typing replaces the suggested
        // name, while a later click inside the box places the caret. Selecting
        // on every focus made "click into the field to edit it" a select-all,
        // and the caret could never be put between two characters.
        field?.select()
        return
      }
      // Focus the button Enter would activate, so the visible focus ring and the
      // keyboard shortcut never disagree.
      const target = focusButton()
      const button = target
        ? foot?.querySelector<HTMLElement>(`[data-ask-id="${target.id}"]`)
        : null
      ;(button ?? foot?.querySelector<HTMLElement>('button'))?.focus()
    })
  })

  /**
   * Button Enter acts on when nothing inside the dialog is focused.
   *
   * A destructive prompt (delete, empty the trash) has no `primary` button by
   * design, so the old "first button" fallback focused and confirmed the red
   * one: the dialog appeared already armed and a stray Enter deleted the file.
   * Prefer primary, then the ghost/cancel button, and only then a non-danger
   * button — a danger action must be clicked deliberately.
   */
  function defaultButton(): AskButton | undefined {
    const buttons = request?.buttons ?? []
    return (
      buttons.find((button) => button.kind === 'primary') ??
      buttons.find((button) => button.kind === 'ghost') ??
      buttons.find((button) => button.kind !== 'danger') ??
      buttons[0]
    )
  }

  /** Where focus lands on open: the caller's choice, else the safe default. */
  function focusButton(): AskButton | undefined {
    const wanted = request?.focusId
    const buttons = request?.buttons ?? []
    return (wanted ? buttons.find((button) => button.id === wanted) : undefined) ?? defaultButton()
  }

  /** Everything Tab can reach inside the dialog, in DOM order. */
  function focusables(root: HTMLElement | null): HTMLElement[] {
    if (!root) return []
    const nodes = root.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )
    return [...nodes].filter((node) => !node.hasAttribute('disabled') && node.offsetParent !== null)
  }

  function submit(value: string | null): void {
    const current = request
    if (!current) return
    askState.settle(current.id, value, text)
  }

  function onKeydown(event: KeyboardEvent): void {
    const current = request
    if (!current) return
    // Input-method composition owns Enter/Escape while a candidate list is open;
    // picking a Chinese/Japanese/Korean candidate must not submit or cancel.
    if (event.isComposing || event.keyCode === 229) return
    // Tab stays inside the dialog. Without this a keyboard user could not reach a
    // destructive prompt's danger button at all: Tab left the modal and landed in
    // the editor behind it, which left "click the red button" as the only way to
    // delete anything (measured in dev, 0.20.1).
    if (event.key === 'Tab') {
      const nodes = focusables(event.currentTarget as HTMLElement | null)
      if (nodes.length === 0) return
      const index = nodes.indexOf(document.activeElement as HTMLElement)
      const last = nodes.length - 1
      if (event.shiftKey) {
        if (index <= 0) {
          event.preventDefault()
          nodes[last].focus()
        }
        return
      }
      if (index === -1 || index === last) {
        event.preventDefault()
        nodes[0].focus()
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (current.cancelId) submit(current.cancelId)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      // Enter accepts the primary choice from anywhere in the dialog; inside
      // the field it is the natural "confirm" gesture. When a button already
      // has focus, Enter must do what that button says — a destructive prompt
      // opens focused on its cancel button, so Enter cancels instead of
      // deleting.
      event.preventDefault()
      const focusedId = (event.target as HTMLElement | null)?.closest<HTMLElement>(
        '[data-ask-id]'
      )?.dataset.askId
      const target =
        (focusedId && current.buttons.find((button) => button.id === focusedId)) ??
        defaultButton()
      if (target) submit(target.id)
    }
  }
</script>

{#if request}
  <div
    class="modal-backdrop ask-backdrop"
    role="presentation"
    onclick={(event) => {
      if (event.target === event.currentTarget && request.cancelId) submit(request.cancelId)
    }}
  >
    <div
      class="modal ask"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ask-title"
      tabindex="-1"
      onkeydown={onKeydown}
    >
      <div class="modal-head">
        <h2 id="ask-title">{request.title}</h2>
        {#if request.cancelId}
          <button class="icon-btn" title={t('common.close')} onclick={() => submit(request.cancelId)}>×</button>
        {/if}
      </div>

      <div class="modal-body ask-body">
        <p class="ask-message">{request.message}</p>
        {#if request.detail}
          <p class="ask-detail" title={request.detail}>{request.detail}</p>
        {/if}
        {#if request.input}
          <input
            class="ask-input"
            bind:this={field}
            bind:value={text}
            placeholder={request.input.placeholder}
            aria-label={request.title}
            spellcheck="false"
            autocomplete="off"
          />
        {/if}
        {#if askState.invalid}
          <p class="ask-invalid">{askState.invalid}</p>
        {/if}
      </div>

      <div class="modal-foot ask-foot" bind:this={foot}>
        <span class="spacer"></span>
        {#each request.buttons as button (button.id)}
          <button
            class="button"
            class:primary={button.kind === 'primary'}
            class:danger={button.kind === 'danger'}
            class:ghost={button.kind === 'ghost'}
            data-ask-id={button.id}
            onclick={() => submit(button.id)}
          >
            {button.label}
          </button>
        {/each}
      </div>
    </div>
  </div>
{/if}

<style>
  .ask {
    width: min(430px, 100%);
  }

  .ask-body {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .ask-message {
    margin: 0;
    line-height: 1.6;
    /* Notices can carry structured text (e.g. the index status is three
       labelled lines); the native alert they replaced preserved newlines. */
    white-space: pre-line;
  }

  .ask-detail {
    margin: 0;
    color: var(--text-muted);
    font-size: 12px;
    word-break: break-all;
    /* The detail line can carry a list (e.g. files that failed to restore). */
    white-space: pre-line;
  }

  .ask-input {
    width: 100%;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: var(--bg);
    color: var(--text);
    font: inherit;
  }

  .ask-input:focus {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }

  .ask-invalid {
    margin: 0;
    color: var(--danger);
    font-size: 12px;
  }

  .ask-foot {
    flex-wrap: wrap;
  }
</style>
