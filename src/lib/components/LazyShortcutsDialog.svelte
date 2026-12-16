<script lang="ts">
  // MARK#EZVE.COM
  let {
    open,
    onclose
  }: {
    open: boolean
    onclose: () => void
  } = $props()

  let Loaded = $state<any>(null)

  $effect(() => {
    if (!open || Loaded) return
    let cancelled = false
    void import('./ShortcutsDialog.svelte').then((module) => {
      if (!cancelled) Loaded = module.default
    })
    return () => {
      cancelled = true
    }
  })
</script>

{#if open && Loaded}
  <Loaded {open} {onclose} />
{/if}
