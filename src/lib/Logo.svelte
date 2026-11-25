<script lang="ts">
  import mark from "../../src-tauri/icons/128x128@2x.png";
  import animation from "./assets/oxigram-loading.gif";

  let { size = 96, animated = false }: { size?: number; animated?: boolean } = $props();
</script>

<picture>
  {#if animated}
    <source media="(prefers-reduced-motion: no-preference)" srcset={animation} />
  {/if}
  <img src={mark} alt="" width={size} height={size} />
</picture>

<style>
  picture, img {
    display: block;
  }
</style>
