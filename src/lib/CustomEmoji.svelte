<script lang="ts">
  import { acquireSharedSizedImage, customEmojiUrl, type SizedAvatar } from "./ipc";

  /** A custom (premium) emoji drawn as a still picture; a sparkle until it loads. */
  let { id, size = 18, slot = undefined }: { id: string; size?: number; slot?: string } = $props();

  let src = $state<string | null>(null);

  $effect(() => {
    src = null;
    let current = true;
    let handle: SizedAvatar | null = null;
    const dpr = typeof devicePixelRatio === "number" ? devicePixelRatio : 1;
    const targetPx = Math.max(16, Math.round(size * dpr));
    customEmojiUrl(id, slot)
      .then((url) => (current ? acquireSharedSizedImage(url, targetPx, slot) : null))
      .then(
        (acquired) => {
          if (!acquired) return;
          if (current) {
            handle = acquired;
            src = acquired.url;
          } else {
            acquired.release();
          }
        },
        () => {},
      );
    return () => {
      current = false;
      handle?.release();
      handle = null;
    };
  });
</script>

<span class="ce-wrap" style:width="{size}px" style:height="{size}px"
  >{#if src}<img
      {src}
      alt=""
      width={size}
      height={size}
      draggable="false"
      decoding="async"
      onerror={() => (src = null)}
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
  }

  .ce-fallback {
    font-size: 0.85em;
    line-height: 1;
  }
</style>
