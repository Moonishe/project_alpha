<script lang="ts">
  import MessageImage from "../../lib/MessageImage.svelte";
  import type { Message } from "../../lib/ipc";
  import { albumRows } from "./albumLayout";
  let { pictures, slot, onopen }: { pictures: readonly Message[]; slot: string; onopen: (message: Message, src: string, time?: number) => void } = $props();
  const rows = $derived(albumRows(pictures));
</script>

<div class="album" data-count={pictures.length}>
  {#each rows as row, at (at)}
    <div class="album-row" style:aspect-ratio={row.ratio}>
      {#each row.pictures as picture, index (picture.id)}
        <div class="cell" data-cache-message-id={picture.id} style:flex={row.ratios[index]}>
          <MessageImage message={picture} {slot} cover onopen={(src, time) => onopen(picture, src, time)} />
        </div>
      {/each}
    </div>
  {/each}
</div>

<style>
  .album { width: 420px; max-width: 100%; display: flex; flex-direction: column; gap: 2px; border-radius: 12px; overflow: hidden; }
  .album[data-count="2"], .album[data-count="4"] { width: 380px; }
  .album-row { display: flex; gap: 2px; min-width: 0; overflow: hidden; }
  .cell { position: relative; min-width: 0; overflow: hidden; }
  .cell :global(.image) { width: 100%; height: 100%; }
  :global(.chat.wide-channel) .album { width: min(680px, 100%); }
</style>
