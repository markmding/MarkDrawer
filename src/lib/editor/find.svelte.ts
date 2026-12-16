// MARK#EZVE.COM
import { untrack } from 'svelte'
import { findTextMatches, type FindEngine, type FindResult, type FindSurface } from './find-core'
import { activeText } from './text-ops-engine.svelte'

/**
 * State and routing for the in-document find bar.
 *
 * Exactly one editor surface is registered at a time: the rich editor while
 * 预览 / 分栏 is shown, the editable source view while 源码 is shown (and for
 * plain-text tabs). Components register from an effect, so switching views
 * hands the bar over without the menu or the shortcuts knowing about it.
 */
export const findState = $state({
  open: false,
  showReplace: false,
  query: '',
  replacement: '',
  caseSensitive: false,
  /** Total hits on the active surface. */
  count: 0,
  /** Zero-based index of the highlighted hit; -1 when there is none. */
  active: -1,
  surface: 'prose' as FindSurface,
  /** Bumped by `openFind`, so a repeated Ctrl+Alt+F refocuses the input. */
  focusToken: 0,
  /**
   * True while the bar exists only because a drawer-search hit was opened.
   *
   * Such a bar carries a highlight the user never asked for, so it must also
   * disappear with the drawer search that created it. Opening the bar from the
   * menu/shortcut, typing in it or toggling case sensitivity hands it to the
   * user, and from then on the drawer search leaves it alone.
   */
  fromDrawerSearch: false
})

let engine: FindEngine | null = null

/**
 * Reactive readiness signal. Editor surfaces register asynchronously (Crepe
 * initialisation can take well over a second on first open), so callers must
 * wait for the next registration instead of polling a fixed number of frames.
 * `token` increments on every registration, which lets a jump request ignore a
 * stale engine left over from a previous tab.
 */
export const findEngineState = $state({ ready: false, token: 0 })

function apply(result: FindResult): void {
  findState.count = result.count
  findState.active = result.active
}

function idle(): void {
  findState.count = 0
  findState.active = -1
}

/** Recomputes the current query; used after the query, options or document change. */
export function searchFind(): void {
  if (!engine) {
    idle()
    return
  }
  findState.surface = engine.surface
  apply(engine.search(findState.query, findState.caseSensitive))
}

/**
 * Refreshes the counter without moving the caret. Called while the user keeps
 * editing under an open bar, where jumping on every keystroke would be hostile.
 */
export function refreshFind(): void {
  if (!engine) {
    idle()
    return
  }
  findState.surface = engine.surface
  apply(engine.search(findState.query, findState.caseSensitive, false))
}

/** Whether an editor surface is ready to receive a find query. */
export function hasFindEngine(): boolean {
  return engine !== null
}

/**
 * Opens a drawer search hit. This is the ONLY place that should run a jump:
 * the caller must not also call `setFindQuery`, because two searches on the
 * same engine overwrite each other's reveal state.
 *
 * `matchText` is the exact substring reported by the backend. Prefer it over
 * the raw query so ngram/tokenizer fuzziness can never leave zero find hits.
 */
export function requestJumpToMatch(
  query: string,
  offset: number,
  matchText = ''
): void {
  const needle = matchText || query
  findState.query = needle
  // Make the result obvious: the find bar shows the 1/N counter and the active
  // highlight, even when the dialog was never opened by the user.
  findState.open = true
  findState.fromDrawerSearch = true
  findState.focusToken += 1
  if (!engine) return

  const result = engine.search(needle, findState.caseSensitive, false)
  apply(result)
  if (!result.count) {
    // Fallback for the case where only the filename matched and the query is
    // absent from the body: keep the bar visible but do not fake a selection.
    apply(engine.search(needle, findState.caseSensitive, true))
    return
  }

  // Count occurrences before the reported character offset in the full text.
  // YAML front matter is included here but never contains the matched body
  // text in practice, so the ordinal matches the editor's own hit list.
  const before = findTextMatches(activeText(), needle, findState.caseSensitive).filter(
    (match) => match.start < offset
  ).length
  if (before === 0) {
    apply(engine.search(needle, findState.caseSensitive, true))
    return
  }
  for (let index = 0; index < before && index < result.count; index += 1) {
    apply(engine.step(1))
  }
}

export function registerFindEngine(next: FindEngine): void {
  engine = next
  findEngineState.ready = true
  // `registerFindEngine` is called from editor effects. Reading `token` inside
  // that effect and writing it back would make the effect depend on its own
  // write, so Svelte re-runs it forever: every editor creation used to spin
  // 1000 flush iterations and then abort the batch (frozen UI, blank pane).
  // `untrack` keeps the increment out of the caller's dependency set.
  findEngineState.token = untrack(() => findEngineState.token) + 1
  findState.surface = next.surface
  if (findState.open && findState.query) {
    apply(next.search(findState.query, findState.caseSensitive))
  } else {
    idle()
  }
}

export function unregisterFindEngine(current: FindEngine): void {
  current.clear()
  if (engine !== current) return
  engine = null
  findEngineState.ready = false
  idle()
}

export function openFind(showReplace = false): void {
  findState.open = true
  findState.fromDrawerSearch = false
  // The row follows the entry point in both directions: 编辑 ▸ 查找… collapses a
  // replace row left open by an earlier 替换…, so the item never looks like it
  // did nothing. `openFind(false)` used to leave `showReplace` as it was.
  findState.showReplace = showReplace
  findState.focusToken += 1
  if (findState.query) searchFind()
}

/**
 * Shortcut entry point: a second press closes the bar (0.20.1).
 *
 * The bar is one panel, so either shortcut closes whatever is on screen —
 * pressing 替换 while the plain find bar is up closes it instead of expanding
 * the row (the user's wording: 「再次按相同快捷键关闭」). The menu items keep
 * calling `openFind()`: clicking 编辑 ▸ 查找… must never close what is already
 * visible, which would look like the menu did nothing.
 */
export function toggleFind(showReplace = false): void {
  if (findState.open) {
    closeFind()
    return
  }
  openFind(showReplace)
}

export function closeFind(): void {
  findState.open = false
  findState.fromDrawerSearch = false
  engine?.clear()
  idle()
}

/**
 * Drops the highlight a drawer search left behind. Called whenever the sidebar
 * query changes: the highlight belongs to the last jumped-to hit, so a query
 * that no longer matches it (including an empty one) must clear it instead of
 * leaving underlined text that reads like broken formatting.
 *
 * A bar the user opened or edited is left alone — `fromDrawerSearch` is only
 * true while that bar is still purely a by-product of the sidebar search.
 */
export function clearDrawerFind(): void {
  if (!findState.fromDrawerSearch) return
  closeFind()
}

export function toggleReplace(): void {
  findState.showReplace = !findState.showReplace
}

export function setFindQuery(value: string): void {
  findState.query = value
  findState.fromDrawerSearch = false
  searchFind()
}

export function setFindCaseSensitive(value: boolean): void {
  findState.caseSensitive = value
  findState.fromDrawerSearch = false
  searchFind()
}

export function findNext(): void {
  if (engine) apply(engine.step(1))
}

export function findPrevious(): void {
  if (engine) apply(engine.step(-1))
}

export function replaceFindCurrent(): void {
  if (engine) apply(engine.replace(findState.replacement))
}

export function replaceFindAll(): void {
  if (engine) apply(engine.replaceAll(findState.replacement))
}
