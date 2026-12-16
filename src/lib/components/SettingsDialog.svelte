<script lang="ts">
  // MARK#EZVE.COM
  import { errorMessage, t, LOCALES, localeLabel, type Language, type MessageKey } from '../i18n'
  import { fileAssociationStatus, isTauri, setFileAssociation, syncAssociationLanguage } from '../api/tauri'
  import { settingsDataDir, type DataDirInfo } from '../api/settings-file'
  import {
    settings,
    type AppTheme,
    type SettingsState
  } from '../stores/settings.svelte'
  import { themes } from '../stores/themes.svelte'
  import type { AssociationStatus } from '../types'
  import { modalFocus, holdDialogFocus } from '../ui/modal-focus'

  let { open, onclose }: { open: boolean; onclose: () => void } = $props()

  const s = $derived(settings.value)

  /**
   * The registry is the source of truth (the installer may have registered the
   * association), so the switch is read from the backend whenever the dialog
   * opens instead of being persisted in localStorage.
   */
  let association = $state<AssociationStatus | null>(null)
  let associationBusy = $state(false)
  /** Focus parks here while `associationBusy` disables the switch just pressed. */
  let panelEl = $state<HTMLElement | null>(null)
  let associationError = $state<string | null>(null)
  /** Resolved app data directory, shown so users know where settings live. */
  let dataDir = $state<DataDirInfo | null>(null)

  async function loadAssociation(): Promise<void> {
    if (!isTauri) return
    try {
      association = await fileAssociationStatus()
      associationError = null
    } catch (reason) {
      associationError = t('settings.associationFailed', { error: errorMessage(reason) })
    }
  }

  async function toggleAssociation(target: 'preview' | 'source'): Promise<void> {
    if (!isTauri || !association || associationBusy) return
    associationBusy = true
    holdDialogFocus(panelEl)
    associationError = null
    try {
      await setFileAssociation(
        target,
        !association[target].registered,
        settings.resolvedLanguage
      )
      await loadAssociation()
    } catch (reason) {
      associationError = t('settings.associationFailed', { error: errorMessage(reason) })
    } finally {
      associationBusy = false
    }
  }

  $effect(() => {
    if (open) {
      void loadAssociation()
      void settingsDataDir().then((info) => (dataDir = info))
    }
  })

  /** Autosave interval presets, in seconds: 10 s … 1 h. */
  const INTERVAL_PRESETS: { seconds: number; labelKey: MessageKey }[] = [
    { seconds: 10, labelKey: 'settings.interval10s' },
    { seconds: 30, labelKey: 'settings.interval30s' },
    { seconds: 60, labelKey: 'settings.interval1m' },
    { seconds: 300, labelKey: 'settings.interval5m' },
    { seconds: 900, labelKey: 'settings.interval15m' },
    { seconds: 1800, labelKey: 'settings.interval30m' },
    { seconds: 3600, labelKey: 'settings.interval1h' }
  ]

  // A value stored by the old slider (10–300 s, step 5) may not match a preset;
  // keep it selectable instead of silently snapping it to a neighbour.
  const intervalOptions = $derived.by(() => {
    const list = INTERVAL_PRESETS.map((preset) => ({
      seconds: preset.seconds,
      label: t(preset.labelKey)
    }))
    if (!list.some((option) => option.seconds === s.autosaveInterval)) {
      list.push({
        seconds: s.autosaveInterval,
        label: t('settings.intervalCustom', { seconds: s.autosaveInterval })
      })
      list.sort((a, b) => a.seconds - b.seconds)
    }
    return list
  })

  function update<K extends keyof SettingsState>(key: K, value: SettingsState[K]): void {
    settings.update({ [key]: value } as Partial<SettingsState>)
  }

  function changeDocTheme(value: string): void {
    themes.selectDocumentTheme(value)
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
      aria-label={t('settings.title')}
      tabindex="-1"
      bind:this={panelEl}
      use:modalFocus={{ onEscape: onclose }}
    >
      <div class="modal-head">
        <h2>{t('settings.title')}</h2>
        <button class="icon-btn" title={t('common.close')} onclick={onclose}>×</button>
      </div>

      <!--
        One collapsible group per topic, most-used first. Native <details> keeps
        the keyboard and screen-reader behaviour; the state is deliberately not
        persisted, so every open starts from the same two expanded groups.
      -->
      <div class="modal-body settings-body">
        <details class="settings-group">
          <summary>{t('settings.general')}</summary>
          <div class="settings-group-body">
            <div class="field">
              <label for="language">{t('settings.language')}</label>
              <select
                id="language"
                value={s.language}
                onchange={(event) => {
                  update('language', event.currentTarget.value as Language)
                  // Explorer menu labels are stored in the registry, not rendered
                  // by the app, so an existing registration has to be re-labelled.
                  void syncAssociationLanguage(settings.resolvedLanguage).catch(() => {})
                }}
              >
                {#each LOCALES as locale (locale)}
                  <option value={locale}>{localeLabel(locale)}</option>
                {/each}
              </select>
              <span class="hint">{t('settings.languageHint')}</span>
            </div>
          </div>
        </details>

        <details class="settings-group">
          <summary>{t('settings.groupAppearance')}</summary>
          <div class="settings-group-body">
            <div class="field">
              <label for="theme">{t('settings.appearance')}</label>
              <select
                id="theme"
                value={s.theme}
                onchange={(event) => settings.setTheme(event.currentTarget.value as AppTheme)}
              >
                <option value="system">{t('settings.system')}</option>
                <option value="light">{t('settings.light')}</option>
                <option value="dark">{t('settings.dark')}</option>
              </select>
              <span class="hint">{t('settings.appearanceHint')}</span>
            </div>

            <div class="field">
              <label for="doc-theme">{t('settings.palette')}</label>
              <select
                id="doc-theme"
                value={s.documentTheme}
                onchange={(event) => changeDocTheme(event.currentTarget.value)}
              >
                <option value="one">{t('settings.one')}</option>
                {#each themes.items as theme (theme.path)}
                  <option value={`theme:${theme.path}`}>{theme.name}</option>
                {/each}
              </select>
              <span class="hint">
                {#if themes.loading}
                  {t('settings.paletteLoading')}
                {:else if themes.items.length === 0}
                  {t('settings.paletteEmpty')}
                {:else}
                  {t('settings.paletteLoaded', { count: themes.items.length })}
                {/if}
              </span>
              {#if themes.selectedItem && !themes.selectedItem.hasDark}
                <span class="hint">{t('settings.paletteNoDark')}</span>
              {/if}
              <button
                class="button"
                style="align-self:flex-start;margin-top:6px;height:28px"
                onclick={() => void themes.load()}
              >
                {t('settings.refreshThemes')}
              </button>
            </div>

            <div class="field">
              <label for="font-size">{t('settings.fontSize', { size: s.editorFontSize })}</label>
              <input
                id="font-size"
                type="range"
                min="13"
                max="22"
                step="1"
                value={s.editorFontSize}
                oninput={(event) => update('editorFontSize', Number(event.currentTarget.value))}
              />
            </div>
          </div>
        </details>

        <details class="settings-group">
          <summary>{t('settings.editor')}</summary>
          <div class="settings-group-body">
            <div class="switch-row">
              <div class="switch-label">
                <strong>{t('settings.spellcheck')}</strong>
                <span>{t('settings.spellcheckHint')}</span>
              </div>
              <button
                class="switch"
                class:on={s.spellcheck}
                role="switch"
                aria-checked={s.spellcheck}
                aria-label={t('settings.spellcheck')}
                onclick={() => update('spellcheck', !s.spellcheck)}
              ></button>
            </div>
            <div class="switch-row">
              <div class="switch-label">
                <strong>{t('settings.selectionToolbar')}</strong>
                <span>{t('settings.selectionToolbarHint')}</span>
              </div>
              <button
                class="switch"
                class:on={s.selectionToolbar}
                role="switch"
                aria-checked={s.selectionToolbar}
                aria-label={t('settings.selectionToolbar')}
                onclick={() => update('selectionToolbar', !s.selectionToolbar)}
              ></button>
            </div>
            <div class="switch-row">
              <div class="switch-label">
                <strong>{t('settings.mermaid')}</strong>
                <span>{t('settings.mermaidHint')}</span>
              </div>
              <button
                class="switch"
                class:on={s.renderMermaid}
                role="switch"
                aria-checked={s.renderMermaid}
                aria-label={t('settings.mermaid')}
                onclick={() => update('renderMermaid', !s.renderMermaid)}
              ></button>
            </div>
            <div class="switch-row">
              <div class="switch-label">
                <strong>{t('settings.chunked')}</strong>
                <span>{t('settings.chunkedHint')}</span>
              </div>
              <button
                class="switch"
                class:on={s.chunkedRendering}
                role="switch"
                aria-checked={s.chunkedRendering}
                aria-label={t('settings.chunked')}
                onclick={() => update('chunkedRendering', !s.chunkedRendering)}
              ></button>
            </div>
          </div>
        </details>

        <details class="settings-group">
          <summary>{t('settings.autosave')}</summary>
          <div class="settings-group-body">
            <!-- Interval on the left, switch on the right: one row, no layout jump. -->
            <div class="switch-row">
              <div class="switch-label">
                <strong>{t('settings.intervalLabel')}</strong>
                <select
                  id="interval"
                  value={String(s.autosaveInterval)}
                  disabled={!s.autosaveTimer}
                  aria-label={t('settings.intervalLabel')}
                  style="margin-top:6px;max-width:220px"
                  onchange={(event) => update('autosaveInterval', Number(event.currentTarget.value))}
                >
                  {#each intervalOptions as option (option.seconds)}
                    <option value={String(option.seconds)}>{option.label}</option>
                  {/each}
                </select>
              </div>
              <button
                class="switch"
                class:on={s.autosaveTimer}
                role="switch"
                aria-checked={s.autosaveTimer}
                aria-label={t('settings.timer')}
                title={t('settings.timerHint')}
                onclick={() => update('autosaveTimer', !s.autosaveTimer)}
              ></button>
            </div>
            <div class="switch-row">
              <div class="switch-label">
                <strong>{t('settings.blur')}</strong>
                <span>{t('settings.blurHint')}</span>
              </div>
              <button
                class="switch"
                class:on={s.autosaveBlur}
                role="switch"
                aria-checked={s.autosaveBlur}
                aria-label={t('settings.blur')}
                onclick={() => update('autosaveBlur', !s.autosaveBlur)}
              ></button>
            </div>
          </div>
        </details>

        {#if isTauri}
          <details class="settings-group">
            <summary>{t('settings.windowFiles')}</summary>
            <div class="settings-group-body">
              <h3 class="settings-subhead">{t('settings.subWindow')}</h3>
              <div class="switch-row">
                <div class="switch-label">
                  <strong>{t('settings.closeToTray')}</strong>
                  <span>{t('settings.closeToTrayHint')}</span>
                </div>
                <button
                  class="switch"
                  class:on={s.closeToTray}
                  role="switch"
                  aria-checked={s.closeToTray}
                  aria-label={t('settings.closeToTray')}
                  onclick={() => update('closeToTray', !s.closeToTray)}
                ></button>
              </div>
              <div class="switch-row">
                <div class="switch-label">
                  <strong>{t('settings.restoreTabs')}</strong>
                  <span>{t('settings.restoreTabsHint')}</span>
                </div>
                <button
                  class="switch"
                  class:on={s.restoreTabs}
                  role="switch"
                  aria-checked={s.restoreTabs}
                  aria-label={t('settings.restoreTabs')}
                  onclick={() => update('restoreTabs', !s.restoreTabs)}
                ></button>
              </div>

              <h3 class="settings-subhead">{t('settings.history')}</h3>
              <div class="switch-row">
                <div class="switch-label">
                  <strong>{t('settings.recentFilesEnabled')}</strong>
                  <span>{t('settings.recentFilesEnabledHint')}</span>
                </div>
                <button
                  class="switch"
                  class:on={s.recentFilesEnabled}
                  role="switch"
                  aria-checked={s.recentFilesEnabled}
                  aria-label={t('settings.recentFilesEnabled')}
                  onclick={() => update('recentFilesEnabled', !s.recentFilesEnabled)}
                ></button>
              </div>
              <div class="field settings-field-inline">
                <label for="recent-limit">{t('settings.recentFilesLimit')}</label>
                <input
                  id="recent-limit"
                  type="number"
                  min="1"
                  max="50"
                  value={s.recentFilesLimit}
                  onchange={(event) =>
                    settings.setRecentFilesLimit(Number(event.currentTarget.value))}
                />
              </div>
              <p class="hint">{t('settings.recentFilesLimitHint')}</p>

              <h3 class="settings-subhead">{t('settings.explorer')}</h3>
              {#if association?.supported}
                <div class="switch-row">
                  <div class="switch-label">
                    <strong>{t('settings.associationPreview')}</strong>
                    <span>{t('settings.associationPreviewHint')}</span>
                  </div>
                  <button
                    class="switch"
                    class:on={association.preview.registered}
                    role="switch"
                    aria-checked={association.preview.registered}
                    aria-label={t('settings.associationPreview')}
                    disabled={associationBusy}
                    onclick={() => void toggleAssociation('preview')}
                  ></button>
                </div>
                {#if association.preview.registered && !association.preview.pointsToCurrentExe}
                  <p class="hint" style="color:var(--warning)">{t('settings.associationStale')}</p>
                {/if}

                <div class="switch-row">
                  <div class="switch-label">
                    <strong>{t('settings.associationSource')}</strong>
                    <span>{t('settings.associationSourceHint')}</span>
                  </div>
                  <button
                    class="switch"
                    class:on={association.source.registered}
                    role="switch"
                    aria-checked={association.source.registered}
                    aria-label={t('settings.associationSource')}
                    disabled={associationBusy}
                    onclick={() => void toggleAssociation('source')}
                  ></button>
                </div>
                {#if association.source.registered && !association.source.pointsToCurrentExe}
                  <p class="hint" style="color:var(--warning)">{t('settings.associationStale')}</p>
                {/if}
              {/if}
              {#if associationError}
                <p class="hint" style="color:var(--danger)">{associationError}</p>
              {/if}
            </div>
          </details>
        {/if}

        <details class="settings-group">
          <summary>{t('settings.exportPrint')}</summary>
          <div class="settings-group-body">
            <div class="form-grid">
              <div class="field">
                <label for="html-mode">{t('settings.htmlMode')}</label>
                <select
                  id="html-mode"
                  value={s.defaultHtmlMode}
                  onchange={(event) =>
                    update('defaultHtmlMode', event.currentTarget.value as 'folder' | 'single')}
                >
                  <option value="single">{t('export.single')}</option>
                  <option value="folder">{t('export.folder')}</option>
                </select>
              </div>
            </div>
          </div>
        </details>

        {#if dataDir}
          <details class="settings-group">
            <summary>{t('settings.dataDir')}</summary>
            <div class="settings-group-body">
              <p class="hint" title={dataDir.executableDir}>
                {t('settings.dataDirExecutable', { path: dataDir.executableDir })}
              </p>
              <p class="hint" title={dataDir.primaryPath}>
                {t('settings.dataDirPrimary', { path: dataDir.primaryPath })}
              </p>
              {#if dataDir.fallbackPath}
                <p class="hint" title={dataDir.fallbackPath}>
                  {t('settings.dataDirFallbackPath', { path: dataDir.fallbackPath })}
                </p>
              {/if}
              <p class="hint">{t('settings.dataDirPortableHint')}</p>
              <p
                class="hint"
                style={dataDir.active === 'unavailable' ? 'color:var(--danger)' : 'color:var(--accent)'}
              >
                {dataDir.active === 'primary'
                  ? t('settings.dataDirActivePrimary')
                  : dataDir.active === 'fallback'
                    ? t('settings.dataDirActiveFallback')
                    : t('settings.dataDirUnavailable')}
              </p>
              {#if settings.saveFailed}
                <p class="hint" style="color:var(--danger)">{t('settings.dataDirSaveFailed')}</p>
              {/if}
              {#if settings.readFailed}
                <p class="hint" style="color:var(--danger)">{t('settings.dataDirReadFailed')}</p>
              {/if}
              {#if settings.fileInvalid}
                <p class="hint" style="color:var(--danger)" title={settings.fileInvalid.preserved ?? ''}>
                  {settings.fileInvalid.preserved
                    ? t('settings.dataDirFileInvalidPreserved', {
                        path: settings.fileInvalid.preserved
                      })
                    : t('settings.dataDirFileInvalid')}
                </p>
              {/if}
            </div>
          </details>
        {/if}
      </div>

      <div class="modal-foot">
        <span class="spacer"></span>
        <button class="button primary" onclick={onclose}>{t('settings.done')}</button>
      </div>
    </div>
  </div>
{/if}
