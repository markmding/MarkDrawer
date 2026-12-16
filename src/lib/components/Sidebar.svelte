<script lang="ts">
  // MARK#EZVE.COM
  import { tick, untrack } from 'svelte'
  import { createEntry, deleteEntry, renameEntry, searchDrawer } from '../api/drawer'
  import { flattenTree } from '../filetree'
  import FileIcon from './FileIcon.svelte'
  import { fileIconName } from '../icons/file-icons'
  import { errorMessage, t } from '../i18n'
  import { basename, dirname, isTextFile, joinPath, samePath, withDefaultExtension } from '../paths'
  import { tabs, tabId } from '../stores/tabs.svelte'
  import { drawer } from '../stores/drawer.svelte'
  import { ask, askText } from '../ui/ask.svelte'
  import { notify } from '../ui/notify'
  import { clearDrawerFind } from '../editor/find.svelte'
  import type { DrawerEntry, SearchHit } from '../types'

  let {
    onnew,
    ontrash,
    onopenhit
  }: {
    onnew: (folder?: string) => void
    ontrash: () => void
    onopenhit: (path: string, query: string, offset: number, matchText: string) => void
  } = $props()

  let query = $state('')
  let dragPath = $state<string | null>(null)
  let dropTarget = $state<string | null>(null)
  let hits = $state<SearchHit[]>([])
  let searchBusy = $state(false)
  let searchError = $state<string | null>(null)
  /** True when the backend fell back to a linear scan (index unavailable). */
  let searchDegraded = $state(false)
  /** Bumped per query so a slow response cannot overwrite a newer one. */
  let searchSeq = 0
  /** Hit the “next match” button jumped to last; -1 means the list is untouched. */
  let hitIndex = $state(-1)

  const trimmedQuery = $derived(query.trim())
  const fullTextMode = $derived(trimmedQuery.length >= 2)
  /**
   * The tree never narrows while searching. Filtering it by name meant the
   * whole list emptied on the first keystroke and refilled on the second, and
   * filename matches already arrive as `path` hits in the result list above.
   */
  const rows = $derived(flattenTree(drawer.entries, drawer.expanded))

  /**
   * The tree is one tab stop, not one per row (a drawer holds thousands): the
   * row that owns it is the last one focused, else the note that is open, else
   * the first row. Everything else is reachable with the arrow keys.
   */
  let focusedPath = $state<string | null>(null)
  const tabStopIndex = $derived.by(() => {
    if (rows.length === 0) return -1
    const focused = focusedPath
      ? rows.findIndex((row) => row.entry.path === focusedPath)
      : -1
    if (focused >= 0) return focused
    const active = rows.findIndex((row) => isActive(row.entry.path))
    return active >= 0 ? active : 0
  })

  /**
   * Focuses row `index`, scrolling it into view first.
   *
   * Only the visible window of rows is in the DOM, so a row that is off-screen
   * has no element to focus yet: move the scroller, let `range` re-render, then
   * look the node up by its row index (paths can contain quotes, indices cannot).
   */
  async function focusRowAt(index: number): Promise<void> {
    if (index < 0 || index >= rows.length) return
    const el = treeEl
    if (el) {
      const top = rowsTop + index * ROW_HEIGHT
      const bottom = top + ROW_HEIGHT
      if (top < el.scrollTop) el.scrollTop = top
      else if (bottom > el.scrollTop + viewportHeight) el.scrollTop = bottom - viewportHeight
      scrollTop = el.scrollTop
    }
    await tick()
    rowsEl?.querySelector<HTMLElement>(`.tree-row[data-index="${index}"]`)?.focus()
  }

  /**
   * Tree navigation, attached to the row itself (rows are the interactive
   * elements). The inline ＋ / ✎ / ✕ buttons inside a row keep their own keys,
   * so only the row is navigated here.
   */
  async function onTreeKeydown(event: KeyboardEvent): Promise<void> {
    const row = event.target as HTMLElement
    if (!row.classList?.contains('tree-row')) return
    const index = Number(row.dataset.index)
    const node = rows[index]
    if (!node) return
    const entry = node.entry
    const isDir = entry.kind === 'dir'
    const expanded = isDir && drawer.isExpanded(entry.path)

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        await focusRowAt(index + 1)
        return
      case 'ArrowUp':
        event.preventDefault()
        await focusRowAt(index - 1)
        return
      case 'ArrowRight':
        event.preventDefault()
        if (!isDir) return
        if (!expanded) await drawer.toggle(entry.path)
        else await focusRowAt(index + 1)
        return
      case 'ArrowLeft': {
        event.preventDefault()
        if (expanded) {
          await drawer.toggle(entry.path)
          return
        }
        // Step out to the parent: the nearest earlier row one level shallower.
        for (let i = index - 1; i >= 0; i--) {
          if (rows[i].depth < node.depth) {
            await focusRowAt(i)
            return
          }
        }
        return
      }
      case 'Home':
        event.preventDefault()
        await focusRowAt(0)
        return
      case 'End':
        event.preventDefault()
        await focusRowAt(rows.length - 1)
        return
      case 'Enter':
      case ' ':
        event.preventDefault()
        if (isDir) await drawer.toggle(entry.path)
        else await openEntry(entry.path)
        return
    }
  }

  /**
   * The scroller keeps its own tab stop (it owns the scroll position). An arrow
   * pressed there enters the tree at the row that owns the roving tab stop
   * instead of doing nothing.
   */
  async function onTreeContainerKeydown(event: KeyboardEvent): Promise<void> {
    if (event.target !== treeEl) return
    if (event.key === 'ArrowDown' || event.key === 'Home') {
      event.preventDefault()
      await focusRowAt(Math.max(0, tabStopIndex))
    } else if (event.key === 'ArrowUp' || event.key === 'End') {
      event.preventDefault()
      await focusRowAt(rows.length - 1)
    }
  }

  /*
   * Virtual scrolling. A 5 000-file drawer flattened to ~5 500 rows and cost
   * ~1.2 s of first paint plus 39 k DOM nodes; 20 000 files reached ~15 万
   * nodes and ~5 s (docs/TASKS.md E10). Every row is exactly ROW_HEIGHT tall,
   * so rendering only the visible window (plus a small overscan) keeps the
   * scrollbar honest with two spacer divs and makes paint independent of size.
   */
  const ROW_HEIGHT = 26
  const OVERSCAN = 8

  let treeEl = $state<HTMLDivElement | null>(null)
  let rowsEl = $state<HTMLDivElement | null>(null)
  let searchEl = $state<HTMLInputElement | null>(null)
  let scrollTop = $state(0)
  let viewportHeight = $state(0)
  /** Content offset of the rows block; the search results sit above it. */
  let rowsTop = $state(0)

  const range = $derived.by(() => {
    const total = rows.length
    const first = Math.floor(Math.max(0, scrollTop - rowsTop) / ROW_HEIGHT)
    const count = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2
    const start = Math.max(0, Math.min(total, first - OVERSCAN))
    return { start, end: Math.min(total, start + Math.max(count, 0)) }
  })
  const visibleRows = $derived(rows.slice(range.start, range.end))

  /**
   * Reads the scroller's geometry straight from the DOM. Called after any
   * render that can move the rows (search results appear/disappear, drawer
   * switches, window resize), never from inside a derived value.
   */
  function measureTree(): void {
    const el = treeEl
    if (!el) return
    viewportHeight = el.clientHeight
    scrollTop = el.scrollTop
    const block = rowsEl
    if (block) {
      rowsTop = block.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
    } else {
      rowsTop = 0
    }
  }

  $effect(() => {
    // Re-measure when the row list or the search block above it changes size.
    void rows.length
    void fullTextMode
    void hits.length
    void searchBusy
    void searchError
    void searchDegraded
    measureTree()
  })

  $effect(() => {
    const el = treeEl
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measureTree())
    observer.observe(el)
    return () => observer.disconnect()
  })

  $effect(() => {
    const text = trimmedQuery
    const root = drawer.root
    // Invalidate anything still in flight: its result belongs to a query the
    // user has already moved past.
    searchSeq += 1
    // A different query restarts the “next match” cycle from the beginning.
    hitIndex = -1
    // The document highlight belongs to the hit that was last jumped to. Once
    // the box no longer holds that query the underline has to go, or it reads
    // like the document itself is marked up.
    //
    // `untrack` is load-bearing: `clearDrawerFind` reads find state, and a plain
    // call would make this effect depend on it. Opening a jump sets that flag,
    // which would re-run the effect and close the bar it had just opened.
    untrack(() => clearDrawerFind())
    if (!root || text.length < 2) {
      hits = []
      searchBusy = false
      searchError = null
      searchDegraded = false
      return
    }
    const seq = searchSeq
    const timer = setTimeout(() => {
      if (seq !== searchSeq) return
      searchBusy = true
      searchError = null
      void searchDrawer(root, text, 30)
        .then((result) => {
          // Keep the previous list on screen until this one arrives; clearing it
          // first is what produced the flash between keystrokes.
          if (seq !== searchSeq) return
          hits = result.hits
          hitIndex = -1
          searchDegraded = result.degraded
          searchError = null
        })
        .catch((error) => {
          if (seq !== searchSeq) return
          searchError = errorMessage(error)
          searchDegraded = false
          hits = []
        })
        .finally(() => {
          if (seq === searchSeq) searchBusy = false
        })
    }, 250)
    return () => clearTimeout(timer)
  })

  /** Splits a snippet into highlighted / plain parts for the current query. */
  function highlightParts(
    text: string,
    query: string
  ): { text: string; hit: boolean }[] {
    const needle = query.trim().toLowerCase()
    if (!needle) return [{ text, hit: false }]
    const lower = text.toLowerCase()
    const parts: { text: string; hit: boolean }[] = []
    let cursor = 0
    while (cursor < text.length) {
      const at = lower.indexOf(needle, cursor)
      if (at < 0) {
        parts.push({ text: text.slice(cursor), hit: false })
        break
      }
      if (at > cursor) parts.push({ text: text.slice(cursor, at), hit: false })
      parts.push({ text: text.slice(at, at + needle.length), hit: true })
      cursor = at + needle.length
    }
    return parts
  }

  /**
   * Empties the box from our own ✕.
   *
   * The native `type="search"` cancel glyph is about 10 px in WebView2 and hard
   * to hit, so it is hidden in CSS and drawn as a real button. Focus goes back
   * to the field: clearing is usually a prelude to typing again.
   */
  function clearQuery(): void {
    query = ''
    searchEl?.focus()
  }

  /**
   * Moves the “next match” cycle forward. Wrapping at the end is deliberate: the
   * button is meant to be clicked repeatedly without watching the counter.
   */
  function nextMatch(): void {
    if (!hits.length) return
    openHit((hitIndex + 1) % hits.length)
  }

  /** Single entry point for jumping to a hit, shared by the button and the list. */
  function openHit(index: number): void {
    const hit = hits[index]
    if (!hit) return
    hitIndex = index
    onopenhit(hit.path, trimmedQuery, hit.offset, hit.matchText)
  }

  /** Double-clicking the drawer name scrolls the tree back to the top. */
  function scrollToTop(): void {
    const el = treeEl
    if (!el) return
    el.scrollTop = 0
    scrollTop = 0
  }

  async function openEntry(path: string): Promise<void> {
    if (!drawer.root) return
    if (!isTextFile(path)) {
      await notify(t('drawer.unsupported'))
      return
    }
    try {
      await tabs.open(drawer.root, path)
    } catch (error) {
      await notify(errorMessage(error))
    }
  }

  /**
   * Whether a drawer-relative path is the active tab.
   *
   * `samePath`, not `===`: the tab may have been created from an OS-supplied path
   * whose case differs from the tree's, and the store compares through `pathKey`.
   */
  function isActive(path: string): boolean {
    if (drawer.root === null) return false
    return !!tabs.activeId && samePath(tabs.activeId, tabId(drawer.root, path))
  }

  function activeFolder(): string {
    if (!tabs.active || !drawer.root || tabs.active.root !== drawer.root) return ''
    return dirname(tabs.active.path)
  }

  async function newFolder(parent = activeFolder()): Promise<void> {
    if (!drawer.root) return
    const name = await askText({
      title: t('ask.newFolderTitle'),
      message: t('drawer.promptNewFolder'),
      confirmLabel: t('ask.create'),
      cancelLabel: t('common.cancel')
    })
    if (!name?.trim()) return
    try {
      await createEntry(drawer.root, joinPath(parent, name.trim()), 'dir')
      await drawer.refresh()
    } catch (error) {
      await notify(errorMessage(error))
    }
  }

  async function rename(entryPath: string, isDir = false): Promise<void> {
    if (!drawer.root) return
    const current = basename(entryPath)
    const next = await askText({
      title: t('ask.renameTitle'),
      message: t('drawer.promptRename'),
      detail: current,
      value: current,
      confirmLabel: t('ask.rename'),
      cancelLabel: t('common.cancel')
    })
    if (!next?.trim() || next.trim() === current) return
    const target = joinPath(
      dirname(entryPath),
      isDir ? next.trim() : withDefaultExtension(next.trim(), entryPath)
    )
    try {
      await renameEntry(drawer.root, entryPath, target)
      tabs.renameInRoot(drawer.root, entryPath, target)
      await drawer.refresh()
    } catch (error) {
      await notify(errorMessage(error))
    }
  }

  async function remove(entryPath: string): Promise<void> {
    if (!drawer.root) return
    // Deleting closes the tab below it; warn explicitly when that would throw
    // away unsaved edits instead of silently forcing the tab closed.
    const dirty = tabs.hasDirtyUnder(drawer.root, entryPath)
    const entry = drawer.findEntry(entryPath)
    const name = basename(entryPath)
    /**
     * A folder prompt has to say that everything inside it goes too — a bare
     * “move「name」to the trash?” reads like the empty shell is deleted and the
     * contents stay. The count comes from the already-loaded tree, no extra IO.
     */
    const count = entry?.kind === 'dir' ? countItems(entry) : 0
    const promptText =
      entry?.kind === 'dir'
        ? dirty
          ? t('drawer.confirmDeleteDirDirty', { name, count })
          : count === 0
            ? t('drawer.confirmDeleteEmptyDir', { name })
            : t('drawer.confirmDeleteDir', { name, count })
        : dirty
          ? t('drawer.confirmDeleteDirty', { name })
          : t('drawer.confirmDelete', { name })
    const choice = await ask({
      title: t('ask.deleteTitle'),
      message: promptText,
      detail: entryPath,
      buttons: [
        { id: 'delete', label: t('ask.moveToTrash'), kind: 'danger' },
        { id: 'cancel', label: t('common.cancel'), kind: 'ghost' }
      ],
      cancelId: 'cancel'
    })
    if (choice !== 'delete') return
    try {
      await deleteEntry(drawer.root, entryPath)
      tabs.closeByPath(drawer.root, entryPath, true)
      await drawer.refresh()
    } catch (error) {
      await notify(errorMessage(error))
    }
  }

  /** Entries below a directory; only used to spell out the delete prompt. */
  function countItems(entry: DrawerEntry): number {
    if (!entry.children) return 0
    return entry.children.reduce((total, child) => total + 1 + countItems(child), 0)
  }

  async function moveInto(targetDir: string): Promise<void> {
    const source = dragPath
    dragPath = null
    dropTarget = null
    if (!drawer.root || !source) return
    if (dirname(source) === targetDir) return
    if (targetDir === source || targetDir.startsWith(`${source}/`)) return
    const target = joinPath(targetDir, basename(source))
    try {
      await renameEntry(drawer.root, source, target)
      tabs.renameInRoot(drawer.root, source, target)
      await drawer.refresh()
    } catch (error) {
      await notify(errorMessage(error))
    }
  }

  function handleDrop(event: DragEvent, targetDir: string): void {
    event.preventDefault()
    event.stopPropagation()
    void moveInto(targetDir)
  }
</script>

<aside class="sidebar">
  <div class="sidebar-head">
    <button
      class="sidebar-title"
      type="button"
      title={`${drawer.name || t('drawer.notOpen')}\n${t('drawer.scrollTopTip')}`}
      ondblclick={scrollToTop}
      onkeydown={(event) => {
        // A double click has no keyboard equivalent; Enter does the same job.
        if (event.key !== 'Enter') return
        event.preventDefault()
        scrollToTop()
      }}
    >{drawer.name || t('drawer.notOpen')}</button>
    <button
      class="icon-btn"
      title={t('drawer.newNoteTitle')}
      aria-label={t('drawer.newNoteTitle')}
      onclick={() => onnew()}>＋</button>
    <button
      class="icon-btn"
      title={t('drawer.refresh')}
      aria-label={t('drawer.refresh')}
      onclick={() => void drawer.refresh()}>↻</button>
  </div>

  <div class="sidebar-search">
    <div class="search-box">
      <div class="search-field">
        <input
          type="search"
          placeholder={t('drawer.searchPlaceholder')}
          bind:this={searchEl}
          bind:value={query}
          aria-label={t('drawer.searchAria')}
          onkeydown={(event) => {
            // Enter is the keyboard version of the button: search results are
            // already on screen, and a form submit would reload the app.
            // During IME composition Enter picks a candidate, not the next hit.
            if (event.isComposing || event.keyCode === 229) return
            if (event.key !== 'Enter') return
            event.preventDefault()
            nextMatch()
          }}
        />
        {#if query}
          <button
            class="search-clear"
            title={t('drawer.clearSearch')}
            aria-label={t('drawer.clearSearch')}
            onclick={clearQuery}
          >✕</button>
        {/if}
      </div>
      <button
        class="search-next"
        title={t('drawer.nextMatch')}
        aria-label={t('drawer.nextMatch')}
        disabled={hits.length === 0}
        onclick={nextMatch}
      >
        ↓{#if hitIndex >= 0 && hits.length}<span class="search-next-count"
            >{hitIndex + 1}/{hits.length}</span
          >{/if}
      </button>
    </div>
  </div>

  <div
    class="file-tree"
    role="tree"
    tabindex="0"
    bind:this={treeEl}
    onscroll={() => (scrollTop = treeEl?.scrollTop ?? 0)}
    onkeydown={(event) => void onTreeContainerKeydown(event)}
    ondragover={(event) => {
      event.preventDefault()
      dropTarget = ''
    }}
    ondragleave={() => (dropTarget = null)}
    ondrop={(event) => handleDrop(event, '')}
    class:drop-root={dropTarget === ''}
  >
    {#if fullTextMode}
      <div class="search-section-title" aria-busy={searchBusy}>
        <span>{t('drawer.contentMatches')}{hits.length ? ` · ${hits.length}` : ''}</span>
        {#if searchBusy}
          <span class="search-spinner" role="status" aria-label={t('drawer.searching')}></span>
        {/if}
      </div>
      {#if searchError}
        <div class="empty">{searchError}</div>
      {:else if !searchBusy && hits.length === 0}
        <div class="empty">{t('drawer.noContentMatch')}</div>
      {/if}
      {#if searchDegraded && !searchError}
        <div class="empty">{t('drawer.searchDegraded')}</div>
      {/if}
      {#each hits as hit, index (hit.path)}
        <button
          class="search-hit"
          class:stale={searchBusy}
          class:current={index === hitIndex}
          title={hit.path}
          onclick={() => openHit(index)}
        >
          <span class="search-hit-title">{hit.title}</span>
          <span class="search-hit-path">
            <span class="match-kind">{hit.matchKind === 'path' ? t('drawer.matchPath') : t('drawer.matchContent')}</span>
            {hit.path}
          </span>
          <span class="search-hit-snippet">
            {#each highlightParts(hit.snippet, trimmedQuery) as part}
              {#if part.hit}<mark>{part.text}</mark>{:else}{part.text}{/if}
            {/each}
          </span>
        </button>
      {/each}
      <div class="search-section-title">{t('drawer.files')}</div>
    {/if}

    {#if rows.length === 0}
      <div class="empty">
        {drawer.isOpen ? t('drawer.noMatch') : t('drawer.emptyHint')}
      </div>
    {:else}
      <div class="tree-rows" bind:this={rowsEl}>
        {#if range.start > 0}
          <div class="tree-spacer" style={`height: ${range.start * ROW_HEIGHT}px`}></div>
        {/if}
        {#each visibleRows as row, index (row.entry.path)}
          {@const entry = row.entry}
          {@const position = range.start + index}
          <div
            class="tree-row"
            class:selected={isActive(entry.path)}
            class:drag-over={dropTarget === entry.path}
            role="treeitem"
            data-index={position}
            tabindex={position === tabStopIndex ? 0 : -1}
            aria-selected={isActive(entry.path)}
            aria-posinset={position + 1}
            aria-setsize={rows.length}
            aria-expanded={entry.kind === 'dir' ? drawer.isExpanded(entry.path) : undefined}
            style={`padding-left: ${6 + row.depth * 14}px`}
            draggable={entry.kind === 'file'}
            onfocus={() => (focusedPath = entry.path)}
            onkeydown={(event) => void onTreeKeydown(event)}
            onclick={() =>
              entry.kind === 'dir' ? void drawer.toggle(entry.path) : void openEntry(entry.path)}
            ondragstart={(event) => {
              dragPath = entry.path
              event.dataTransfer?.setData('text/plain', entry.path)
              if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
            }}
            ondragend={() => {
              dragPath = null
              dropTarget = null
            }}
            ondragover={(event) => {
              if (entry.kind !== 'dir') return
              event.preventDefault()
              event.stopPropagation()
              dropTarget = entry.path
            }}
            ondrop={(event) => entry.kind === 'dir' && handleDrop(event, entry.path)}
          >
            <span class="tree-caret" class:open={entry.kind === 'dir' && drawer.isExpanded(entry.path)}>
              {entry.kind === 'dir' ? '▶' : ''}
            </span>
            <span class="tree-icon">
              <FileIcon
                name={entry.kind === 'dir'
                  ? drawer.isExpanded(entry.path)
                    ? 'folderOpen'
                    : 'folder'
                  : fileIconName(entry.name)}
              />
            </span>
            <span class="tree-label" title={entry.path}>{entry.name}</span>
            <span class="tree-actions">
              {#if entry.kind === 'dir'}
                <button
                  title={t('drawer.newNoteHere')}
                  aria-label={t('drawer.newNoteHere')}
                  onclick={(event) => {
                    event.stopPropagation()
                    onnew(entry.path)
                  }}>＋</button>
              {/if}
              <button
                title={t('drawer.rename')}
                aria-label={t('drawer.rename')}
                onclick={(event) => {
                  event.stopPropagation()
                  void rename(entry.path, entry.kind === 'dir')
                }}>✎</button>
              <button
                title={t('drawer.delete')}
                aria-label={t('drawer.delete')}
                onclick={(event) => {
                  event.stopPropagation()
                  void remove(entry.path)
                }}>✕</button>
            </span>
          </div>
        {/each}
        {#if range.end < rows.length}
          <div class="tree-spacer" style={`height: ${(rows.length - range.end) * ROW_HEIGHT}px`}></div>
        {/if}
      </div>
    {/if}
  </div>

  <div class="sidebar-foot">
    <button
      class="icon-btn"
      title={t('drawer.newFolderTitle')}
      aria-label={t('drawer.newFolderTitle')}
      onclick={() => void newFolder()}>📁＋</button>
    <button class="icon-btn" title={t('drawer.expandAll')} onclick={() => drawer.expandAll(true)}>
      {t('drawer.expandAll')}
    </button>
    <button class="icon-btn" title={t('drawer.collapseAll')} onclick={() => drawer.expandAll(false)}>
      {t('drawer.collapseAll')}
    </button>
    {#if !drawer.isDemo}
      <button class="icon-btn" title={t('trash.open')} aria-label={t('trash.open')} onclick={ontrash}>
        🗑
      </button>
    {/if}
    <span class="spacer" style="flex:1"></span>
    {#if drawer.isDemo}
      <span class="faint" style="font-size:11px">{t('drawer.demoBadge')}</span>
    {/if}
  </div>
</aside>
