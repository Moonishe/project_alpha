<script module lang="ts">
  const MAX_ACTIVE_LOOPS = 4;
  const activeLoops = new Set<symbol>();
  const waitQueue = new Set<() => void>();

  function requestLoopSlot(token: symbol, onGrant: () => void): boolean {
    if (activeLoops.has(token)) return true;
    if (activeLoops.size < MAX_ACTIVE_LOOPS) {
      activeLoops.add(token);
      return true;
    }
    waitQueue.add(onGrant);
    return false;
  }

  function releaseLoopSlot(token: symbol, onGrant?: () => void): void {
    if (onGrant) waitQueue.delete(onGrant);
    if (!activeLoops.delete(token)) return;
    while (activeLoops.size < MAX_ACTIVE_LOOPS && waitQueue.size > 0) {
      const next = waitQueue.values().next().value;
      if (!next) break;
      waitQueue.delete(next);
      next();
    }
  }
</script>

<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import {
    acquireMessageFileUrl,
    acquireSharedSizedImage,
    deletedMediaUrl,
    formatDuration,
    getCurrentAccountSlot,
    invalidateMessageMedia,
    messageImageUrl,
    sizedImageUrl,
    stickerContentKey,
    stickerFileUrl,
    stickerImageUrl,
    subscribeMediaInvalidation,
    type Message,
    type SizedAvatar,
  } from "./ipc";
  import { settings } from "./settings.svelte";
  import { allowMessageCacheLoad, messageCacheState } from "./messageMediaCache.svelte";
  import { strippedBytes, strippedToJpegUrl } from "./stripped";
  import { skipsPosterFetch } from "./mediaPoster";
  import { observeInViewport, pageVisible } from "./viewport.svelte";
  import Icon from "./Icon.svelte";

  let {
    message,
    cover = false,
    slot = undefined,
    targetWidth = undefined,
    onopen,
  }: {
    message: Message;
    /** Fill the parent cell (album grid) instead of keeping the aspect ratio. */
    cover?: boolean;
    slot?: string;
    /** Optional max width cap (e.g., compact media grids) to avoid oversized decode. */
    targetWidth?: number;
    onopen?: (src: string, resumeAt?: number) => void;
  } = $props();

  let box = $state<HTMLElement>();
  let src = $state<string | null>(null);
  let nearViewport = $state(false);
  /** The un-resized asset URL, handed to the viewer so it shows the full
   * thumbnail rather than the downscaled bubble re-encode. */
  let originalSrc = $state<string | null>(null);
  let failed = $state(false);
  let lastIdentity = "";
  let hadMediaPath = false;
  let sharedHandle: SizedAvatar | null = null;
  let assetRetryCount = 0;
  const cacheSlot = $derived(slot ?? getCurrentAccountSlot());
  const cacheState = $derived(message.deleted && message.mediaPath
    ? null
    : messageCacheState(cacheSlot, message.peerId, message.id));

  function releaseVideo(el: HTMLVideoElement | undefined) {
    if (!el) return;
    el.pause();
    el.removeAttribute("src");
    el.load();
  }

  function videoLifecycle(node: HTMLVideoElement) {
    return {
      destroy() {
        releaseVideo(node);
      },
    };
  }

  function releaseSrc() {
    if (sharedHandle) {
      sharedHandle.release();
      sharedHandle = null;
    } else if (src?.startsWith("blob:")) {
      URL.revokeObjectURL(src);
    }
    src = null;
    originalSrc = null;
  }

  function handleImgError() {
    if (!src) return;
    releaseSrc();
    if (assetRetryCount < 1) {
      assetRetryCount += 1;
      invalidateMessageMedia(message.peerId, message.id, slot);
      retry += 1;
    } else {
      failed = true;
    }
  }

  $effect(() => {
    if (cacheState !== "evicted") return;
    untrack(() => {
      releaseSrc();
      releaseVideo(video);
      loopSrc = null;
      failed = false;
      assetRetryCount = 0;
      asked = false;
    });
  });

  $effect(() => {
    const identity = `${cacheSlot}:${message.peerId}:${message.id}`;
    const hasPath = Boolean(message.mediaPath);
    if (lastIdentity && lastIdentity !== identity) {
      releaseSrc();
      loopSrc = null;
      failed = false;
      assetRetryCount = 0;
      asked = false;
    } else if (!hadMediaPath && hasPath) {
      failed = false;
    }
    lastIdentity = identity;
    hadMediaPath = hasPath;
  });

  $effect(() => {
    const activeSlot = cacheSlot;
    return subscribeMediaInvalidation((invSlot) => {
      if (invSlot === null || invSlot === activeSlot) {
        releaseSrc();
        loopSrc = null;
        failed = false;
        retry += 1;
      }
    });
  });

  // The photo effect re-runs whenever the row object is replaced (a reaction /
  // edit / mediaPreserved patch), so its teardown must NOT revoke the live blob
  // (the bubble and viewer still point at it). Revoke only on destroy; the
  // far-off-screen release() revokes when it actually clears src.
  onDestroy(() => {
    releaseVideo(video);
    releaseSrc();
  });

  // The stripped thumbnail is already in the message row: assemble its JPEG
  // and show it instantly while the real picture downloads (zero network).
  let placeholder = $state<string | null>(null);
  $effect(() => {
    placeholder = null;
    if (src || !nearViewport || cacheState === "evicted" || !message.stripped) return;
    const bytes = strippedBytes(message.stripped);
    if (!bytes) return;
    const url = strippedToJpegUrl(bytes);
    placeholder = url;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  });

  const stickerKey = $derived(stickerContentKey(message, slot));

  /**
   * GIFs and video stickers loop silently in place, but only while on
   * screen: off-screen ones are paused so they cost no decoding.
   */
  const loops = $derived(
    settings.autoplayGifs &&
      message.playable &&
      (message.kind === "gif" || message.kind === "sticker"),
  );
  let loopSrc = $state<string | null>(null);
  let video = $state<HTMLVideoElement>();
  let visible = $state(false);
  let hasLoopSlot = $state(false);

  $effect(() => {
    void retry;
    if (!loops || cacheState) {
      // Disabling autoplay must also release the already playing element.
      visible = false;
      hasLoopSlot = false;
      loopSrc = null;
      return;
    }
    if (!box) return;
    const el = box;
    const { peerId, id } = message;
    const stkKey = stickerKey;
    const activeSlot = cacheSlot;
    const loopToken = Symbol("loop");
    let current = true;
    let pending = false;
    let fileHandle: { promise: Promise<string>; release: () => void } | null = null;
    const releaseLoopFile = () => {
      fileHandle?.release();
      fileHandle = null;
    };

    const load = () => {
      if (loopSrc || pending || !hasLoopSlot) return;
      pending = true;
      if (message.deleted && message.mediaPath) {
        deletedMediaUrl(peerId, id, activeSlot).then(
          (url) => {
            if (!current) return;
            pending = false;
            if (visible && hasLoopSlot) loopSrc = url;
          },
          () => {
            if (!current) return;
            pending = false;
            if (hasLoopSlot) {
              hasLoopSlot = false;
              releaseLoopSlot(loopToken);
            }
          },
        );
      } else if (stkKey) {
        stickerFileUrl(peerId, id, stkKey, activeSlot).then(
          (url) => {
            if (!current) return;
            pending = false;
            if (visible && hasLoopSlot) loopSrc = url;
          },
          () => {
            if (!current) return;
            pending = false;
            if (hasLoopSlot) {
              hasLoopSlot = false;
              releaseLoopSlot(loopToken);
            }
          },
        );
      } else {
        releaseLoopFile();
        const handle = acquireMessageFileUrl(peerId, id, undefined, activeSlot, true);
        fileHandle = handle;
        handle.promise.then(
          (url) => {
            if (!current) return;
            pending = false;
            if (visible && hasLoopSlot) loopSrc = url;
          },
          () => {
            if (!current) return;
            pending = false;
            if (hasLoopSlot) {
              hasLoopSlot = false;
              releaseLoopSlot(loopToken);
            }
          },
        );
      }
    };

    const onGrant = () => {
      if (!current || !visible) return;
      if (requestLoopSlot(loopToken, onGrant)) {
        hasLoopSlot = true;
        load();
      }
    };

    const stopNear = observeInViewport(el, "100px", (entry) => {
      visible = entry.isIntersecting;
      if (visible) {
        if (requestLoopSlot(loopToken, onGrant)) {
          hasLoopSlot = true;
          load();
        }
      } else {
        hasLoopSlot = false;
        releaseLoopSlot(loopToken, onGrant);
      }
    });
    // A paused <video> still holds its decoded buffer, so release it once the
    // bubble is well off-screen (hysteresis: load at 100px, release at 300px).
    // The poster stays; re-entering the near margin reloads the loop.
    const stopFar = observeInViewport(el, "300px", (entry) => {
      if (!entry.isIntersecting) {
        hasLoopSlot = false;
        releaseLoopFile();
        releaseVideo(video);
        loopSrc = null;
        releaseLoopSlot(loopToken, onGrant);
      }
    });
    untrack(() => {
      if (visible && requestLoopSlot(loopToken, onGrant)) {
        hasLoopSlot = true;
        load();
      }
    });
    return () => {
      current = false;
      hasLoopSlot = false;
      releaseLoopFile();
      releaseLoopSlot(loopToken, onGrant);
      stopNear();
      stopFar();
    };
  });

  $effect(() => {
    if (!video) return;
    if (loops && visible && hasLoopSlot && pageVisible()) video.play().catch(() => {});
    else video.pause();
  });

  /** With automatic loading switched off, a picture waits for a click. */
  let asked = $state(false);
  let retry = $state(0);
  const wanted = $derived(!cacheState && (settings.autoloadImages || asked));

  // Download only when the picture scrolls near the viewport, and release it
  // again well off-screen so a long scrollback does not retain every decoded
  // picture. The stripped placeholder shows instantly; re-entry reloads from
  // the disk cache (hysteresis: load at 400px, release at 800px).
  $effect(() => {
    const canLoad = wanted;
    const needsPlaceholder = cacheState !== "evicted" && Boolean(message.stripped);
    if (!box) return;
    if (!canLoad && !needsPlaceholder) {
      nearViewport = false;
      return;
    }
    const el = box;
    const generation = retry;
    const { peerId, id } = message;
    const stkKey = stickerKey;
    const activeSlot = cacheSlot;
    let current = true;
    let nearState = untrack(() => nearViewport);
    let pending = false;
    const load = () => {
      if (src || failed || pending) return;
      // The preserved copy is a video file: fetching it for a poster spends
      // tens of MB and cannot decode. Show the placeholder; the loop effect /
      // viewer loads the file when actually needed.
      if (skipsPoster) return;
      pending = true;
      const dpr = typeof devicePixelRatio === "number" ? devicePixelRatio : 1;
      if (stkKey && !(message.deleted && message.mediaPath)) {
        stickerImageUrl(peerId, id, stkKey, activeSlot)
          .then((url) => {
            if (!current || generation !== retry || !nearState) return null;
            originalSrc = url;
            return acquireSharedSizedImage(url, width * dpr, activeSlot);
          })
          .then(
            (handle) => {
              pending = false;
              if (!handle) return;
              if (current && generation === retry && nearState) {
                if (sharedHandle && sharedHandle !== handle) sharedHandle.release();
                sharedHandle = handle;
                src = handle.url;
              } else {
                handle.release();
              }
            },
            () => {
              pending = false;
              if (current && generation === retry) failed = true;
            },
          );
      } else {
        const fn = message.deleted && message.mediaPath ? deletedMediaUrl : messageImageUrl;
        fn(peerId, id, activeSlot)
          .then((url) => {
            if (!current || generation !== retry || !nearState) return null;
            originalSrc = url;
            return sizedImageUrl(url, width * dpr);
          })
          .then(
            (url) => {
              pending = false;
              if (!url) return;
              // Apply only while still within the load margin: a far-release that
              // fired while the fetch was in flight must not leave the bubble
              // disabled with a src that then gets cleared again.
              if (current && generation === retry && nearState) {
                const original = originalSrc;
                releaseSrc();
                src = url;
                originalSrc = original;
              }
              // A late re-encode (unmount, far-release, row replacement) produced
              // a blob URL nobody will ever display or revoke — release it here.
              // Asset URLs fall through: they belong to the shared ipc cache.
              else if (url.startsWith("blob:")) URL.revokeObjectURL(url);
            },
            () => {
              pending = false;
              if (current && generation === retry) failed = true;
            },
          );
      }
    };
    const release = () => {
      nearViewport = false;
      nearState = false;
      releaseSrc();
    };
    const stopNear = observeInViewport(el, "400px", (entry) => {
      nearViewport = entry.isIntersecting;
      nearState = nearViewport;
      if (nearState && canLoad) untrack(load);
    });
    const stopFar = observeInViewport(el, "800px", (entry) => {
      if (!entry.isIntersecting) release();
    });
    if (nearState && canLoad) untrack(load);
    return () => {
      current = false;
      stopNear();
      stopFar();
    };
  });

  /** Tallest a single picture is drawn, in CSS pixels. */
  const MAX_HEIGHT = 420;
  /** Widest a single picture is drawn, in CSS pixels. */
  const MAX_WIDTH = 420;
  /** Narrow stickers stay compact while portrait photos/videos keep readable width. */
  const MIN_STICKER_WIDTH = 160;
  const MIN_MEDIA_WIDTH = 220;

  /**
   * The drawn width, decided up front: limiting the height afterwards would
   * shrink the picture but not the bubble around it.
   */
  const width = $derived.by(() => {
    const w = message.imageW || 320;
    const h = message.imageH || 240;
    const minW = message.kind === "sticker" ? MIN_STICKER_WIDTH : MIN_MEDIA_WIDTH;
    const fitted = Math.min(w, MAX_WIDTH, (MAX_HEIGHT * w) / h);
    const naturalWidth = Math.round(Math.max(fitted, minW));
    return targetWidth && targetWidth > 0
      ? Math.round(Math.min(naturalWidth, targetWidth))
      : naturalWidth;
  });

  const playable = $derived(
    message.kind === "video" || message.kind === "gif" || message.kind === "round",
  );

  /** A preserved copy that is a real video file is not worth fetching only to
   * draw a poster (see skipsPosterFetch): the placeholder shows and the viewer
   * loads the file on click. */
  const skipsPoster = $derived(skipsPosterFetch(message));
</script>

<button
  class="image"
  class:cover
  class:round={message.kind === "round"}
  bind:this={box}
  aria-label={onopen ? "Открыть медиа" : "Загрузить изображение"}
  style:aspect-ratio={cover ? undefined : `${message.imageW || 320} / ${message.imageH || 240}`}
  style:width={cover ? undefined : `${width}px`}
  disabled={cacheState === "pending" || (wanted && !failed && !onopen && !src && !playable)}
  onclick={() => {
    if (!cacheState && !failed && wanted && !onopen) return;
    if (cacheState) {
      if (!allowMessageCacheLoad(cacheSlot, message.peerId, message.id)) return;
      asked = true;
      if (playable) onopen?.("");
      return;
    }
    // The preview may have been released while scrolled away. Capture only
    // the video mounted for this GIF at the instant the viewer is opened.
    if (onopen && message.kind === "gif" && loops && hasLoopSlot && video?.isConnected) {
      const time = video.currentTime;
      const thumbnail = originalSrc ?? src ?? "";
      if (Number.isFinite(time) && time > 0) onopen(thumbnail, time);
      else onopen(thumbnail);
      return;
    }
    if (failed) {
      // A failed preview no longer blocks opening: a playable file opens in the
      // viewer (which fetches it itself); a photo retries its thumbnail in place.
      if (playable && onopen) {
        onopen(originalSrc ?? src ?? "");
      } else {
        failed = false;
        assetRetryCount = 0;
        src = null;
        originalSrc = null;
        asked = true;
        retry += 1;
      }
    } else if (!wanted) asked = true;
    else if (onopen) onopen(originalSrc ?? src ?? "");
  }}
>
  {#if loops && loopSrc && hasLoopSlot}
    <!-- svelte-ignore a11y_media_has_caption -->
    <video use:videoLifecycle bind:this={video} src={loopSrc} muted loop playsinline preload="auto" poster={src ?? undefined}></video>
  {:else if src}
    <img {src} alt="" draggable="false" decoding="async" onerror={handleImgError} />
  {:else if placeholder}
    <img src={placeholder} alt="" draggable="false" decoding="async" />
  {:else if failed}
    <span class="state">Не удалось загрузить</span>
  {:else if !wanted}
    <span class="state">Показать</span>
  {:else}
    <span class="img-skeleton" aria-hidden="true"></span>
  {/if}
  {#if playable && !loopSrc && wanted && !failed}
    <span class="play" aria-hidden="true"><Icon name="play" size={20} filled tone="solid" /></span>
  {/if}
  {#if message.duration > 0 && (message.kind === "video" || message.kind === "round")}
    <span class="duration">{formatDuration(message.duration)}</span>
  {:else if message.kind === "gif"}
    <span class="duration">GIF</span>
  {/if}
</button>

<style>
  .image {
    position: relative;
    display: block;
    max-width: 100%;
    padding: 0;
    border: none;
    border-radius: var(--radius-control, 12px);
    overflow: hidden;
    /* Reserved before the file arrives, so the chat does not jump. */
    background: var(--bg-input);
    cursor: zoom-in;
  }

  .image:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .image:disabled {
    opacity: 1;
    cursor: default;
  }

  .img-skeleton {
    position: absolute;
    inset: 0;
    background: color-mix(in srgb, var(--text) 8%, var(--bg-input));
    animation: img-skel-pulse 1.3s ease-in-out infinite;
    pointer-events: none;
  }

  @keyframes img-skel-pulse {
    0%,
    100% {
      opacity: 0.45;
    }
    50% {
      opacity: 0.85;
    }
  }

  :global(:root[data-eco="true"]) .img-skeleton,
  :global(:root[data-reduced-motion="true"]) .img-skeleton {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .img-skeleton {
      animation: none;
    }
  }

  .image.cover {
    width: 100%;
    height: 100%;
    border-radius: 0;
  }

  .image.round {
    border-radius: 50%;
  }

  .image.round .duration {
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
  }

  video {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .duration {
    position: absolute;
    left: 8px;
    top: 8px;
    padding: 2px 7px;
    border-radius: var(--radius-pill, 9999px);
    background: rgb(10 14 22 / 72%);
    box-shadow: inset 0 0 0 0.5px rgb(255 255 255 / 20%);
    color: #fff;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    pointer-events: none;
  }

  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .state {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 6px;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 400;
    text-align: center;
  }

  .play {
    position: absolute;
    inset: 50% auto auto 50%;
    width: 44px;
    height: 44px;
    transform: translate(-50%, -50%);
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: rgb(10 14 22 / 66%);
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 24%);
    color: #fff;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    pointer-events: none;
  }

  .play:has(:global(.ox-icon-svg)) {
    padding-left: 3px;
  }
</style>
