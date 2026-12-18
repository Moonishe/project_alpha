<script lang="ts">
  import {
    acquireSizedAvatar,
    avatarUrl,
    getCurrentAccountSlot,
    invalidateAvatar,
    subscribeMediaInvalidation,
  } from "./ipc";
  import { settings } from "./settings.svelte";
  import { pageVisible } from "./viewport.svelte";
  import { safeInitial } from "./textSanitize";
  import Icon from "./Icon.svelte";
  import { screenMask } from "./streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());


  let {
    peerId,
    photoId,
    title,
    saved = false,
    size = 42,
    slot = undefined,
  }: {
    peerId: number;
    photoId: string | null;
    title: string;
    /** The chat with oneself gets a bookmark instead of a photo. */
    saved?: boolean;
    size?: number;
    slot?: string;
  } = $props();

  // AA-readable avatar fills (>= 4.5:1 against white initials)
  const COLORS = ["#c74a51", "#2f7d2c", "#946d0d", "#2f78b3", "#6f5cc7", "#bf437c", "#1d757a"];

  let rootEl = $state<HTMLSpanElement>();
  let src = $state<string | null>(null);
  let reloadTick = $state(0);
  let retriedError = false;
  let lastSourceKey = "";
  let lastAssetUrl: string | undefined;
  const showPhoto = $derived(!masked && !saved && !!photoId && settings.avatars);
  // Keep mounted photos in place across minimize/restore. Only pending or
  // newly mounted rows need to observe window visibility.
  const deferLoad = $derived(!src && !pageVisible());

  $effect(() => {
    if (!showPhoto) return;
    const effectiveSlot = slot ?? getCurrentAccountSlot();
    return subscribeMediaInvalidation((invSlot) => {
      if (rootEl && !rootEl.isConnected) return;
      if (invSlot === null || invSlot === effectiveSlot) {
        retriedError = false;
        reloadTick += 1;
      }
    });
  });

  function handleImgError(event: Event) {
    if (!(event.currentTarget instanceof HTMLImageElement) || event.currentTarget.parentElement !== rootEl) return;
    if (retriedError) {
      src = null;
      return;
    }
    retriedError = true;
    src = null;
    if (photoId) {
      invalidateAvatar(peerId, photoId, slot ?? getCurrentAccountSlot(), lastAssetUrl);
    }
    reloadTick += 1;
  }

  // Rows are virtualized, so being mounted means being on screen: the photo
  // is requested only for chats the user actually sees. The sized blob is
  // shared (refcounted) with every other Avatar showing the same photo, so
  // unmounting this one must only release its reference, never revoke the
  // blob while the chat header still displays it.
  $effect(() => {
    void reloadTick;
    const effectiveSlot = slot ?? getCurrentAccountSlot();
    const sourceKey = `${effectiveSlot}|${peerId}|${photoId ?? ""}|${size}|${saved}|${settings.avatars}|${masked}`;
    if (sourceKey !== lastSourceKey) {
      lastSourceKey = sourceKey;
      retriedError = false;
      lastAssetUrl = undefined;
    }
    src = null;
    if (!showPhoto || !photoId || deferLoad) return;
    const controller = new AbortController();
    const { signal } = controller;
    const dpr = typeof devicePixelRatio === "number" ? devicePixelRatio : 1;
    let release: (() => void) | undefined;
    void avatarUrl(peerId, photoId, effectiveSlot).then(async (url) => {
      if (signal.aborted) return;
      lastAssetUrl = url;
      const avatar = await acquireSizedAvatar(url, size * dpr, effectiveSlot, signal);
      if (signal.aborted) return avatar.release();
      release = avatar.release;
      src = avatar.url;
    }).catch(() => {});
    return () => {
      if (release) release();
      else controller.abort();
    };
  });

  const initial = $derived(safeInitial(title));
  const color = $derived(masked ? "#4b627b" : saved ? "#4c9ffe" : COLORS[Math.abs(peerId) % COLORS.length]);
</script>

<span class="avatar" bind:this={rootEl} style:width="{size}px" style:height="{size}px" style:background={color}>
  {#if masked}
    <Icon name="chat" size={Math.round(size * 0.5)} tone="solid" animate={false} />
  {:else if src}
    <img {src} alt="" draggable="false" decoding="async" onerror={handleImgError} />
  {:else if saved}
    <Icon name="bookmark" size={Math.round(size * 0.46)} filled tone="solid" />
  {:else}
    <span style:font-size="{size * 0.4}px">{initial}</span>
  {/if}
</span>

<style>
  .avatar {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--avatar-radius, 50%);
    overflow: hidden;
    color: #fff;
    font-weight: 600;
  }

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
</style>
