<script lang="ts">
  // MARK#EZVE.COM
  import {
    closeFind,
    findNext,
    findPrevious,
    findState,
    refreshFind,
    replaceFindAll,
    replaceFindCurrent,
    setFindCaseSensitive,
    setFindQuery,
    toggleReplace
  } from '../editor/find.svelte'
  import { t } from '../i18n'
  import { tabs } from '../stores/tabs.svelte'
  import { settings } from '../stores/settings.svelte'
  import { unpinnedFindCount, type FindHistoryEntry, type FindHistoryField } from '../find-history'

  let queryInput = $state<HTMLInputElement>()
  let replaceInput = $state<HTMLInputElement>()
  let historyPanel = $state<HTMLDivElement>()
  /** Which field's history popover is open; `null` = closed. */
  let historyField = $state<FindHistoryField | null>(null)
  let historyDraft = $state('')

  const counter = $derived(
    findState.count > 0
      ? `${findState.active + 1}/${findState.count}`
      : findState.query
        ? '0/0'
        : ''
  )

  const historyEntries = $derived(
    historyField ? settings.value.findHistory[historyField] : []
  )

  // The document can change under an open bar (typing, undo, source edits
  // pushed into the rich editor). Recount, but leave the caret where it is.
  $effect(() => {
    const content = tabs.active?.content
    if (!findState.open || !content) return
    refreshFind()
  })

  // Every Ctrl+Alt+F bumps the token: refocus and pre-select so typing replaces the
  // previous query, the way every other editor behaves.
  $effect(() => {
    const token = findState.focusToken
    if (!token || !findState.open) return
    queryInput?.focus()
    queryInput?.select()
  })

  // Closing the bar must not leave an orphan popover anchored to nothing.
  $effect(() => {
    if (!findState.open && historyField) historyField = null
  })

  /**
   * History is recorded when a search or replacement actually runs, never while
   * typing: otherwise the list fills with every prefix of the term (ADR-066).
   */
  function rememberQuery(): void {
    if (findState.query.trim()) settings.rememberFindTerm('query', findState.query)
  }

  function rememberReplacement(): void {
    rememberQuery()
    if (findState.replacement.trim()) {
      settings.rememberFindTerm('replacement', findState.replacement)
    }
  }

  function onQueryKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      rememberQuery()
      if (event.shiftKey) findPrevious()
      else findNext()
    }
  }

  function onReplaceKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      rememberReplacement()
      replaceFindCurrent()
    }
  }

  function onBarKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key !== 'Escape') return
    // Keep menus and other window-level handlers out of it.
    event.preventDefault()
    event.stopPropagation()
    // Esc closes the popover first; the bar itself is the second Esc.
    if (historyField) {
      historyField = null
      return
    }
    closeFind()
  }

  function toggleHistory(field: FindHistoryField): void {
    historyDraft = ''
    historyField = historyField === field ? null : field
  }

  /** A history row fills its field and runs the search/replace preview at once. */
  function applyHistory(text: string): void {
    if (!historyField) return
    if (historyField === 'query') {
      setFindQuery(text)
      queryInput?.focus()
      queryInput?.select()
    } else {
      findState.replacement = text
      replaceInput?.focus()
    }
    settings.rememberFindTerm(historyField, text)
    historyField = null
  }

  function pinEntry(entry: FindHistoryEntry): void {
    if (!historyField) return
    settings.toggleFindPin(historyField, entry.text)
  }

  function forgetEntry(entry: FindHistoryEntry): void {
    if (!historyField) return
    settings.forgetFindTerm(historyField, entry.text)
  }

  function addDraft(): void {
    if (!historyField) return
    const text = historyDraft.trim()
    if (!text) return
    settings.addFindTerm(historyField, text)
    historyDraft = ''
  }

  function onDraftKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      addDraft()
    }
  }

  function clearHistory(): void {
    if (historyField) settings.clearFindHistory(historyField)
  }

  /**
   * Clicking anywhere else closes the popover. The toggle button is exempt,
   * because its own click runs after this pointerdown and must be able to close
   * the panel it opened.
   */
  function onWindowPointerDown(event: PointerEvent): void {
    if (!historyField) return
    const target = event.target as Element | null
    if (!target) return
    if (historyPanel?.contains(target)) return
    if (target.closest?.('.find-history-toggle')) return
    historyField = null
  }
</script>

<svelte:window onpointerdown={onWindowPointerDown} />

{#if findState.open && tabs.active}
  <!-- Escape is handled at the container so it works from any of the fields. -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div class="find-bar" role="search" onkeydown={onBarKeydown}>
    <div class="find-row">
      <div class="find-field">
        <input
          class="find-input"
          type="text"
          bind:this={queryInput}
          value={findState.query}
          placeholder={t('find.placeholder')}
          aria-label={t('find.placeholder')}
          oninput={(event) => setFindQuery(event.currentTarget.value)}
          onkeydown={onQueryKeydown}
        />
        <span class="find-count" aria-live="polite">{counter}</span>
        <button
          class="find-history-toggle"
          class:active={historyField === 'query'}
          title={t('find.history')}
          aria-label={t('find.historyQuery')}
          aria-expanded={historyField === 'query'}
          onclick={() => toggleHistory('query')}>▾</button
        >
      </div>
      <button
        class="icon-btn find-nav"
        title={t('find.previous')}
        aria-label={t('find.previous')}
        disabled={findState.count === 0}
        onclick={findPrevious}>↑</button
      >
      <button
        class="icon-btn find-nav"
        title={t('find.next')}
        aria-label={t('find.next')}
        disabled={findState.count === 0}
        onclick={findNext}>↓</button
      >
      <button
        class="icon-btn find-case"
        class:active={findState.caseSensitive}
        title={t('find.caseSensitive')}
        aria-label={t('find.caseSensitive')}
        aria-pressed={findState.caseSensitive}
        onclick={() => setFindCaseSensitive(!findState.caseSensitive)}>Aa</button
      >
      <button
        class="icon-btn"
        class:active={findState.showReplace}
        title={t('find.toggleReplace')}
        aria-label={t('find.toggleReplace')}
        aria-expanded={findState.showReplace}
        onclick={toggleReplace}>⇄</button
      >
      <button
        class="icon-btn find-close"
        title={t('find.close')}
        aria-label={t('find.close')}
        onclick={closeFind}>×</button
      >
    </div>
    {#if findState.showReplace}
      <div class="find-row">
        <div class="find-field">
          <input
            class="find-input"
            type="text"
            bind:this={replaceInput}
            value={findState.replacement}
            placeholder={t('find.replacePlaceholder')}
            aria-label={t('find.replacePlaceholder')}
            oninput={(event) => (findState.replacement = event.currentTarget.value)}
            onkeydown={onReplaceKeydown}
          />
          <button
            class="find-history-toggle"
            class:active={historyField === 'replacement'}
            title={t('find.history')}
            aria-label={t('find.historyReplace')}
            aria-expanded={historyField === 'replacement'}
            onclick={() => toggleHistory('replacement')}>▾</button
          >
        </div>
        <div class="find-actions">
          <button
            class="button find-action"
            disabled={findState.count === 0}
            onclick={() => {
              rememberReplacement()
              replaceFindCurrent()
            }}>{t('find.replaceOne')}</button
          >
          <button
            class="button find-action"
            disabled={findState.count === 0}
            onclick={() => {
              rememberReplacement()
              replaceFindAll()
            }}>{t('find.replaceAll')}</button
          >
        </div>
      </div>
    {/if}
    {#if historyField}
      <div
        class="find-history"
        bind:this={historyPanel}
        role="group"
        aria-label={historyField === 'query' ? t('find.historyQuery') : t('find.historyReplace')}
      >
        <div class="find-history-head">
          <span class="find-history-title">
            {historyField === 'query' ? t('find.historyQuery') : t('find.historyReplace')}
          </span>
          <button
            class="icon-btn find-close"
            title={t('common.close')}
            onclick={() => (historyField = null)}>×</button
          >
        </div>
        {#if historyEntries.length === 0}
          <p class="find-history-empty">{t('find.historyEmpty')}</p>
        {:else}
          <ul class="find-history-list">
            {#each historyEntries as entry (entry.text)}
              <li class="find-history-row">
                <button
                  class="find-history-text"
                  title={entry.text}
                  onclick={() => applyHistory(entry.text)}>{entry.text}</button
                >
                <button
                  class="icon-btn find-history-pin"
                  class:active={entry.pinned}
                  title={entry.pinned ? t('find.historyUnpin') : t('find.historyPin')}
                  aria-pressed={entry.pinned}
                  onclick={() => pinEntry(entry)}>{entry.pinned ? '★' : '☆'}</button
                >
                <button
                  class="icon-btn find-history-remove"
                  title={t('find.historyDelete')}
                  onclick={() => forgetEntry(entry)}>×</button
                >
              </li>
            {/each}
          </ul>
        {/if}
        <div class="find-history-foot">
          <input
            class="find-history-draft"
            type="text"
            placeholder={t('find.historyAddPlaceholder')}
            aria-label={t('find.historyAddPlaceholder')}
            bind:value={historyDraft}
            onkeydown={onDraftKeydown}
          />
          <button class="button find-history-action" disabled={!historyDraft.trim()} onclick={addDraft}
            >{t('find.historyAdd')}</button
          >
          <button
            class="button find-history-action"
            disabled={unpinnedFindCount(historyEntries) === 0}
            title={t('find.historyClearTip')}
            onclick={clearHistory}>{t('find.historyClear')}</button
          >
        </div>
      </div>
    {/if}
  </div>
{/if}
