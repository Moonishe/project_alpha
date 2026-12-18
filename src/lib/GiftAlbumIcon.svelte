<script lang="ts">
  import type { ProfileGiftCollection } from "./ipc";
  import { renderGift, snapshotGift } from "./giftAnimation";
  import { observeInViewport, pageVisible } from "./viewport.svelte";
  import Icon from "./Icon.svelte";

  let { item, loadArtwork, current }: {
    item: ProfileGiftCollection;
    loadArtwork: (id: string, animation?: boolean) => Promise<string | null>;
    current: () => boolean;
  } = $props();

  let host = $state<HTMLSpanElement>();
  let near = $state(typeof IntersectionObserver === "undefined");
  let image = $state<string | null>(null);
  let broken = $state<string | null>(null);
  function observe(el: HTMLElement) {
    return { destroy: observeInViewport(el, "0px", entry => { near = entry.isIntersecting; }) };
  }

  // Album tabs stay still, including when the only source is a TGS or WebM.
  $effect(() => {
    const id = item.icon, kind = item.animation, target = host;
    image = null;
    if (!id || !near || !target || !current() || !pageVisible()) return;
    const ctl = new AbortController();
    const valid = () => !ctl.signal.aborted && current();
    const useFrame = broken === id;
    void (async () => {
      const thumb = useFrame ? null : await loadArtwork(id).catch(() => null);
      if (!valid()) return;
      if (thumb) { image = thumb; return; }
      if (!kind) return;
      const url = await loadArtwork(id, true);
      if (!url || !valid()) return;
      await renderGift(target, url, kind, false, ctl.signal, frame => {
        try { if (valid()) image = snapshotGift(frame, 48); }
        finally { ctl.abort(); }
      }, () => ctl.abort());
    })().catch(() => ctl.abort());
    return () => ctl.abort();
  });
</script>

<span class="album-icon" use:observe aria-hidden="true">
  <span class="frame" bind:this={host}></span>
  {#if image}
    <img alt="" src={image} draggable="false" decoding="async" onerror={() => { image = null; broken = item.icon; }} />
  {:else}
    <Icon name="gift" size={15} tone="solid" animate={false} />
  {/if}
</span>

<style>
  .album-icon { display: grid; place-items: center; position: relative; width: 19px; height: 19px; flex: none; margin-left: -3px; }
  .frame { position: absolute; visibility: hidden; inset: 0; overflow: hidden; }
  img { display: block; width: 19px; height: 19px; object-fit: contain; }
</style>
