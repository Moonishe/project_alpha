<script lang="ts">
  import { api } from "./ipc";
  import Icon from "./Icon.svelte";
  import { observeInViewport, pageVisible } from "./viewport.svelte";

  let { slot, peerId, id, current, onready }: {
    slot: string;
    peerId: number;
    id: string | null;
    current: () => boolean;
    onready?: (url: string) => void;
  } = $props();

  let url = $state<string | null>(null);
  let near = $state(typeof IntersectionObserver === "undefined");
  function observe(el: HTMLElement) {
    return { destroy: observeInViewport(el, "100px", (entry) => { near = entry.isIntersecting; }) };
  }

  // A thumb may land after the user opened a different profile or replaced the
  // track. Keep the result local to this keyed item and this account visit.
  $effect(() => {
    const doc = id;
    url = null;
    if (!doc || !near || !pageVisible() || !current()) return;
    let alive = true;
    void api.profileArtwork(peerId, slot, doc).then((src) => {
      if (alive && src && current()) url = src;
    }).catch(() => {}); // The icon stays available without a thumbnail.
    return () => { alive = false; };
  });
</script>

<span class="artwork" use:observe aria-hidden="true">
  {#if url}
    <img src={url} alt="" draggable="false" decoding="async"
      onload={() => { if (url && current()) onready?.(url); }}
      onerror={() => { url = null; }} />
  {:else}
    <Icon name="music" size={23} tone="solid" animate={false} />
  {/if}
</span>

<style>
  .artwork {
    display: grid;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    place-items: center;
    min-width: 0;
    min-height: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    border-radius: inherit;
    pointer-events: none;
  }
  img { display: block; min-width: 0; min-height: 0; width: 100%; height: 100%; object-fit: cover; }
</style>
