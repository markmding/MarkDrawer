<script lang="ts">
  // MARK#EZVE.COM
  let {
    open,
    folder = '',
    root = '',
    onclose,
    oncreate
  }: {
    open: boolean
    folder?: string
    root?: string
    onclose: () => void
    oncreate: (name: string, content: string) => Promise<void> | void
  } = $props()

  let Loaded = $state<any>(null)

  $effect(() => {
    if (!open || Loaded) return
    let cancelled = false
    void import('./NewDocDialog.svelte').then((module) => {
      if (!cancelled) Loaded = module.default
    })
    return () => {
      cancelled = true
    }
  })
</script>

{#if open && Loaded}
  <Loaded {open} {folder} {root} {onclose} {oncreate} />
{/if}
