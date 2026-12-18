<script lang="ts">
  import {
    acquireSharedSizedImage,
    customEmojiUrl,
    getCurrentAccountSlot,
    subscribeMediaInvalidation,
    type SizedAvatar,
  } from "./ipc";
  import { observeInViewport, pageVisible } from "./viewport.svelte";

  /** A custom (premium) emoji drawn as a still picture; a sparkle until it loads. */
  let { id, size = 18, slot = undefined }: { id: string; size?: number; slot?: string } = $props();

  let src = $state<string | null>(null);
  let reloadTick = $state(0);
  let near = $state(typeof IntersectionObserver === "undefined");
  let handle: SizedAvatar | null = null;
  let wrapper: HTMLElement;

  function observe(node: HTMLElement) {
    wrapper = node;
    return { destroy: observeInViewport(node, "400px", (entry) => { near = entry.isIntersecting; }) };
  }

  function release() {
    handle?.release();
    handle = null;
    src = null;
  }

  $effect(() => {
    if (!near || !pageVisible()) return;
    void reloadTick;
    const controller = new AbortController();
    const { signal } = controller;
    const loadSlot = slot ?? getCurrentAccountSlot();
    const unsubscribe = subscribeMediaInvalidation((invalidatedSlot) => {
      if (invalidatedSlot !== null && invalidatedSlot !== loadSlot) return;
      // Stop a late URL from repopulating the freshly cleared decode cache.
      controller.abort();
      reloadTick += 1;
    });
    const dpr = typeof devicePixelRatio === "number" ? devicePixelRatio : 1;
    const targetPx = Math.max(16, Math.round(size * dpr));
    void customEmojiUrl(id, loadSlot).then(async (url) => {
      if (signal.aborted) return;
      const acquired = await acquireSharedSizedImage(url, targetPx, loadSlot, signal);
      if (signal.aborted) return acquired.release();
      handle = acquired;
      src = acquired.url;
    }).catch(() => {});
    return () => {
      unsubscribe();
      if (handle) release();
      else controller.abort();
    };
  });
</script>

<span class="ce-wrap" use:observe style:width="{size}px" style:height="{size}px"
  >{#if src}<img
      {src}
      alt=""
      width={size}
      height={size}
      draggable="false"
      decoding="async"
      onerror={(event) => { if (event.currentTarget.parentElement === wrapper) release(); }}
    />{:else}<span class="ce-fallback" aria-hidden="true">✨</span>{/if}</span
>

<style>
  .ce-wrap {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    vertical-align: -0.2em;
    flex-shrink: 0;
    line-height: 1;
  }

  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    animation: ce-fade-in 110ms ease-out both;
  }

  @keyframes ce-fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  :global(:root[data-reduced-motion="true"]) img,
  :global(:root[data-eco="true"]) img {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    img {
      animation: none;
    }
  }

  .ce-fallback {
    font-size: 0.85em;
    line-height: 1;
  }
</style>
