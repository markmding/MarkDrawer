<script lang="ts">
  // MARK#EZVE.COM
  import LazySourceView from './LazySourceView.svelte'
  import { settings } from '../stores/settings.svelte'
  import { tabs, type Tab } from '../stores/tabs.svelte'

  let { tab, active = true }: { tab: Tab; active?: boolean } = $props()
</script>

<!-- Plain-text files (css/js/txt/…) always use the source editor. -->
<div class="text-host">
  <LazySourceView
    value={tab.content}
    filename={tab.path}
    {active}
    onchange={(next) => tabs.update(tab.id, next)}
    onblur={() => {
      if (settings.value.autosaveBlur) void tabs.save(tab.id)
    }}
  />
</div>
