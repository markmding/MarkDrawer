<script lang="ts">
  // MARK#EZVE.COM
  import { t } from '../i18n'
  import { extractHeadings, requestHeading } from '../markdown/headings'

  let { markdown }: { markdown: string } = $props()

  // Rescanning headings on every keystroke is wasted work while typing; the
  // short delay keeps the panel current without touching the editor path.
  let headings = $state<ReturnType<typeof extractHeadings>>([])
  $effect(() => {
    const source = markdown
    const timer = setTimeout(() => {
      headings = extractHeadings(source)
    }, 120)
    return () => clearTimeout(timer)
  })

  /**
   * The header button folds the list itself down to its shallowest level; it
   * must not close the panel, because the tab bar's ≣ button (and 视图 ▸ 大纲)
   * already owns that. Keeping both would be two controls for one state, and
   * closing the panel is not what "collapsed outline" means here.
   */
  let collapsed = $state(false)

  const topLevel = $derived(
    headings.reduce((min, heading) => Math.min(min, heading.level), Number.POSITIVE_INFINITY)
  )
  const foldable = $derived(headings.some((heading) => heading.level > topLevel))
  const visible = $derived(
    collapsed && foldable ? headings.filter((heading) => heading.level === topLevel) : headings
  )
</script>

<aside class="outline" aria-label={t('outline.title')}>
  <div class="outline-head">
    <span class="outline-title">{t('outline.title')}</span>
    {#if foldable}
      <button
        class="icon-btn outline-fold"
        title={collapsed ? t('outline.expand') : t('outline.collapse')}
        aria-label={collapsed ? t('outline.expand') : t('outline.collapse')}
        aria-expanded={!collapsed}
        onclick={() => (collapsed = !collapsed)}
      >
        {collapsed ? '▸' : '▾'}
      </button>
    {/if}
  </div>

  {#if visible.length}
    <nav class="outline-list">
      {#each visible as heading (heading.index)}
        <button
          class="outline-item"
          class:level-1={heading.level === 1 || heading.level === topLevel}
          style={`padding-left:${(heading.level - 1) * 12 + 10}px`}
          title={heading.text}
          onclick={() => requestHeading(heading.index)}
        >
          {heading.text}
        </button>
      {/each}
    </nav>
  {:else}
    <p class="outline-empty">{t('outline.empty')}</p>
  {/if}
</aside>
