<script lang="ts">
  // Tabler outline glyphs are drawn with `currentColor` so the icon inherits the
  // row colour (including the accent tint of the selected row).
  import { FILE_ICON_PATHS, type FileIconName } from '../icons/file-icons'

  let { name, size = 14 }: { name: FileIconName; size?: number } = $props()
  const paths = $derived(FILE_ICON_PATHS[name])
</script>

<svg
  viewBox="0 0 24 24"
  width={size}
  height={size}
  fill="none"
  stroke="currentColor"
  stroke-width="2"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
  focusable="false"
>
  {#each paths as d}<path {d} />{/each}
</svg>
