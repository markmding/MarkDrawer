<script lang="ts">
  // MARK#EZVE.COM
  // The export pipeline + paginator are only needed on demand, so the print
  // dialog loads with the same lazy wrapper the export dialog uses.
  import type { Tab } from '../stores/tabs.svelte'

  let {
    open,
    tab,
    onclose
  }: { open: boolean; tab: Tab | undefined; onclose: () => void } = $props()

  let Loaded = $state<any>(null)

  $effect(() => {
    if (!open || Loaded) return
    let cancelled = false
    void import('./PrintDialog.svelte').then((module) => {
      if (!cancelled) Loaded = module.default
    })
    return () => {
      cancelled = true
    }
  })
</script>

{#if open && Loaded}
  <Loaded {open} {tab} {onclose} />
{/if}
