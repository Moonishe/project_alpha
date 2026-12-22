<script module lang="ts">
  import { subscribeMediaInvalidation } from "./ipc";

  const MAX_ACTIVE_LOOPS = 2;
  const activeLoops = new Set<symbol>();
  const waitQueue = new Set<() => void>();

  const PHOTO_IDLE_MAX_ENTRIES = 24;
  const PHOTO_IDLE_MAX_BYTES = 4 * 1024 * 1024;

  type PhotoIdleEntry = {
    key: string;
    slot: string;
    url: string;
    originalSrc: string;
    bytes: number;
    refs: number;
    idle: boolean;
  };

  export type PhotoIdleHandle = {
    url: string;
    originalSrc: string;
    release: () => void;
  };

  const photoIdleCache = new Map<string, PhotoIdleEntry>();
  let photoIdleBytes = 0;
  let photoIdleCount = 0;

  function revokePhotoBlob(url: string | null) {
    if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
  }

  function trimPhotoIdleCache() {
    if (photoIdleBytes <= PHOTO_IDLE_MAX_BYTES && photoIdleCount <= PHOTO_IDLE_MAX_ENTRIES) return;
    for (const [key, entry] of photoIdleCache) {
      if (photoIdleBytes <= PHOTO_IDLE_MAX_BYTES && photoIdleCount <= PHOTO_IDLE_MAX_ENTRIES) break;
      if (!entry.idle) continue;
      photoIdleCache.delete(key);
      photoIdleBytes -= entry.bytes;
      photoIdleCount -= 1;
      entry.idle = false;
      revokePhotoBlob(entry.url);
    }
  }

  function makePhotoHandle(entry: PhotoIdleEntry): PhotoIdleHandle {
    let released = false;
    return {
      url: entry.url,
      originalSrc: entry.originalSrc,
      release() {
        if (released) return;
        released = true;
        if (entry.refs > 0) entry.refs -= 1;
        if (entry.refs > 0) return;
        if (photoIdleCache.get(entry.key) !== entry) {
          revokePhotoBlob(entry.url);
          return;
        }
        photoIdleCache.delete(entry.key);
        photoIdleCache.set(entry.key, entry);
        entry.idle = true;
        photoIdleBytes += entry.bytes;
        photoIdleCount += 1;
        trimPhotoIdleCache();
      },
    };
  }

  function photoCacheKey(
    slot: string,
    peerId: number,
    messageId: number,
    url: string,
    pixels: number,
    generation: number,
  ): string {
    return `${slot}|${peerId}|${messageId}|${url}|${Math.round(pixels)}|${generation}`;
  }

  function acquirePhotoIdle(key: string): PhotoIdleHandle | null {
    const entry = photoIdleCache.get(key);
    if (!entry) return null;
    if (entry.idle) {
      photoIdleBytes -= entry.bytes;
      photoIdleCount -= 1;
      entry.idle = false;
    }
    photoIdleCache.delete(key);
    photoIdleCache.set(key, entry);
    entry.refs += 1;
    return makePhotoHandle(entry);
  }

  function storePhotoIdle(
    key: string,
    slot: string,
    url: string,
    originalSrc: string,
    bytes: number,
  ): PhotoIdleHandle {
    const existing = photoIdleCache.get(key);
    if (existing) {
      if (existing.url !== url) revokePhotoBlob(url);
      if (existing.idle) {
        photoIdleBytes -= existing.bytes;
        photoIdleCount -= 1;
        existing.idle = false;
      }
      photoIdleCache.delete(key);
      photoIdleCache.set(key, existing);
      existing.refs += 1;
      return makePhotoHandle(existing);
    }
    const entry: PhotoIdleEntry = {
      key,
      slot,
      url,
      originalSrc,
      bytes,
      refs: 1,
      idle: false,
    };
    photoIdleCache.set(key, entry);
    return makePhotoHandle(entry);
  }

  function evictPhotoIdleMessage(slot: string, peerId: number, messageId: number) {
    const prefix = `${slot}|${peerId}|${messageId}|`;
    for (const [key, entry] of photoIdleCache) {
      if (!key.startsWith(prefix)) continue;
      photoIdleCache.delete(key);
      if (entry.idle) {
        photoIdleBytes -= entry.bytes;
        photoIdleCount -= 1;
        entry.idle = false;
      }
      if (entry.refs === 0) revokePhotoBlob(entry.url);
    }
  }

  export function clearPhotoIdleCache(slot: string | null = null) {
    for (const [key, entry] of photoIdleCache) {
      if (slot !== null && entry.slot !== slot) continue;
      photoIdleCache.delete(key);
      if (entry.idle) {
        photoIdleBytes -= entry.bytes;
        photoIdleCount -= 1;
        entry.idle = false;
      }
      if (entry.refs === 0) revokePhotoBlob(entry.url);
    }
  }

  /** Evicts only unreferenced (`refs === 0`) idle photo blobs while keeping mounted photos intact. */
  export function evictIdlePhotos(): number {
    let evicted = 0;
    for (const [key, entry] of photoIdleCache) {
      if (!entry.idle || entry.refs > 0) continue;
      photoIdleCache.delete(key);
      photoIdleBytes -= entry.bytes;
      photoIdleCount -= 1;
      entry.idle = false;
      revokePhotoBlob(entry.url);
      evicted += 1;
    }
    return evicted;
  }

  export function getPhotoIdleCacheStats() {
    return {
      totalEntries: photoIdleCache.size,
      idleEntries: photoIdleCount,
      idleBytes: photoIdleBytes,
      maxEntries: PHOTO_IDLE_MAX_ENTRIES,
      maxBytes: PHOTO_IDLE_MAX_BYTES,
    };
  }

  if (typeof subscribeMediaInvalidation === "function") {
    subscribeMediaInvalidation((invSlot) => clearPhotoIdleCache(invSlot));
  }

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
    type Message,
    type SizedAvatar,
  } from "./ipc";
  import { settings } from "./settings.svelte";
  import { allowMessageCacheLoad, messageCacheState } from "./messageMediaCache.svelte";
  import { strippedBytes, strippedToJpegUrl } from "./stripped";
  import { isVideoContainer, skipsPosterFetch } from "./mediaPoster";
  import { observeInViewport, pageVisible, pauseOutsideViewport } from "./viewport.svelte";
  import { getMotionPolicySnapshot, subscribeMotionPolicy } from "./liquidGlass/motionPolicy";
  import { screenMask } from "./streamer";
  import Icon from "./Icon.svelte";
  import SpoilerOverlay from "./SpoilerOverlay.svelte";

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
  let lastPreservedPath: string | null = null;
  let hadMediaPath = false;
  let sharedHandle: SizedAvatar | null = null;
  let photoHandle: PhotoIdleHandle | null = null;
  let assetRetryCount = 0;
  const cacheSlot = $derived(slot ?? getCurrentAccountSlot());
  // Unrelated row updates (reactions, views) must not restart downloads,
  // observers or video decoders. Track only the relevant scalar values.
  const peer = $derived(message.peerId);
  const messageId = $derived(message.id);
  const spoilerIdentity = $derived(`${cacheSlot}:${peer}:${messageId}`);
  let revealedSpoiler = $state<string | null>(null);
  const spoilerHidden = $derived(Boolean(message.mediaSpoiler) && revealedSpoiler !== spoilerIdentity);
  const hasPath = $derived(Boolean(message.mediaPath));
  // Recovery can replace an empty local file without changing the message id.
  const preservedPath = $derived(message.deleted ? message.mediaPath || null : null);
  const stripped = $derived(message.stripped);
  const cacheState = $derived(preservedPath ? null : messageCacheState(cacheSlot, peer, messageId));

  function releaseVideo(el: HTMLVideoElement | undefined) {
    if (!el?.hasAttribute("src")) return;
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
    } else if (photoHandle) {
      photoHandle.release();
      photoHandle = null;
    } else if (src?.startsWith("blob:")) {
      URL.revokeObjectURL(src);
    }
    src = null;
    originalSrc = null;
  }

  function handleImgError(event: Event) {
    if (!src || !(event.currentTarget instanceof HTMLImageElement) || event.currentTarget.parentElement !== box) return;
    evictPhotoIdleMessage(cacheSlot, message.peerId, message.id);
    releaseSrc();
    if (assetRetryCount < 1) {
      assetRetryCount += 1;
      invalidateMessageMedia(message.peerId, message.id, cacheSlot);
      retry += 1;
    } else {
      failed = true;
    }
  }

  $effect(() => {
    if (cacheState !== "evicted") return;
    untrack(() => {
      evictPhotoIdleMessage(cacheSlot, peer, messageId);
      releaseSrc();
      releaseVideo(video);
      loopSrc = null;
      manualPlay = false;
      failed = false;
      assetRetryCount = 0;
      asked = false;
    });
  });

  $effect(() => {
    const identity = `${cacheSlot}:${peer}:${messageId}`;
    if (lastIdentity && (lastIdentity !== identity || lastPreservedPath !== preservedPath)) {
      // A preserved video (including a WebM sticker) cannot replace its image poster.
      if (lastIdentity !== identity || !preservedPath || !isVideoContainer(preservedPath)) releaseSrc();
      loopSrc = null;
      manualPlay = false;
      failed = false;
      assetRetryCount = 0;
      if (lastIdentity !== identity) asked = false;
    } else if (!hadMediaPath && hasPath) {
      failed = false;
    }
    lastIdentity = identity;
    lastPreservedPath = preservedPath;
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

  $effect(() => {
    if (!spoilerHidden) return;
    untrack(() => {
      releaseSrc();
      releaseVideo(video);
      loopSrc = null;
      manualPlay = false;
    });
  });

  // A live blob outlasts observer changes. Release on removal or a far exit.
  onDestroy(() => {
    releaseVideo(video);
    releaseSrc();
  });

  // The stripped thumbnail is already in the message row: assemble its JPEG
  // and show it instantly while the real picture downloads (zero network).
  let placeholder = $state<string | null>(null);
  $effect(() => {
    placeholder = null;
    if (spoilerHidden || src || !nearViewport || cacheState === "evicted" || !stripped || !pageVisible()) return;
    const bytes = strippedBytes(stripped);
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
   * screen and permitted by the global motion policy (reduced-motion, eco,
   * background-idle): off-screen or restricted ones fall back to their poster
   * while still permitting explicit manual play.
   */
  const mask = screenMask();
  const isLoopMedia = $derived(
    Boolean(message.playable && (message.kind === "gif" || message.kind === "sticker")),
  );
  function isAutoplayMotionBlocked(snapshot = getMotionPolicySnapshot()): boolean {
    return snapshot.reducedMotion || snapshot.eco || snapshot.bgIdle;
  }
  let motionAllowed = $state(!isAutoplayMotionBlocked());
  let manualPlay = $state(false);
  $effect(() => {
    if (!isLoopMedia) {
      motionAllowed = true;
      return;
    }
    motionAllowed = !isAutoplayMotionBlocked();
    return subscribeMotionPolicy((snapshot) => {
      motionAllowed = !isAutoplayMotionBlocked(snapshot);
    });
  });
  $effect(() => {
    if (mask.enabled()) {
      manualPlay = false;
      loopQueued = false;
    }
  });
  const loops = $derived(
    !spoilerHidden && !mask.enabled() &&
      isLoopMedia &&
      ((settings.autoplayGifs && motionAllowed) || manualPlay),
  );
  const canManualLoop = $derived(isLoopMedia && !onopen && !mask.enabled());
  let loopSrc = $state<string | null>(null);
  let video = $state<HTMLVideoElement>();
  let visible = $state(false);
  let hasLoopSlot = $state(false);
  let loopQueued = $state(false);
  let handleLoopError: ((event: Event) => void) | null = null;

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
    const peerId = peer;
    const id = messageId;
    const isPreserved = Boolean(preservedPath);
    const stkKey = stickerKey;
    const activeSlot = cacheSlot;
    const loopToken = Symbol("loop");
    let current = true;
    let pending: Promise<string> | null = null;
    let fileHandle: ReturnType<typeof acquireMessageFileUrl> | null = null;
    const releaseLoopFile = () => {
      pending = null;
      fileHandle?.release();
      fileHandle = null;
    };

    const load = () => {
      if (loopSrc || pending || !hasLoopSlot) return;
      let loading: Promise<string>;
      if (isPreserved) {
        loading = deletedMediaUrl(peerId, id, activeSlot);
      } else if (stkKey) {
        loading = stickerFileUrl(peerId, id, stkKey, activeSlot);
      } else {
        releaseLoopFile();
        fileHandle = acquireMessageFileUrl(peerId, id, undefined, activeSlot, true);
        loading = fileHandle.promise;
      }
      pending = loading;
      loading.then(
        (url) => {
          if (!current || pending !== loading) return;
          pending = null;
          if (visible && hasLoopSlot) loopSrc = url;
        },
        () => {
          if (!current || pending !== loading) return;
          releaseLoopFile();
          if (hasLoopSlot) {
            hasLoopSlot = false;
            releaseLoopSlot(loopToken);
          }
        },
      );
    };

    const onGrant = () => {
      if (!current || !visible || !pageVisible()) return;
      if (requestLoopSlot(loopToken, onGrant)) {
        loopQueued = false;
        hasLoopSlot = true;
        load();
      } else {
        loopQueued = true;
      }
    };
    handleLoopError = (event) => {
      if (!current || event.currentTarget !== video || !video?.isConnected || !loopSrc) return;
      releaseVideo(video);
      releaseLoopFile();
      loopSrc = null;
      failed = true;
      loopQueued = false;
      if (hasLoopSlot) {
        hasLoopSlot = false;
        releaseLoopSlot(loopToken, onGrant);
      }
    };

    const stopNear = observeInViewport(el, "100px", (entry) => {
      visible = entry.isIntersecting;
      if (visible) {
        onGrant();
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
        visible = false;
        hasLoopSlot = false;
        manualPlay = false;
        releaseLoopFile();
        releaseVideo(video);
        loopSrc = null;
        releaseLoopSlot(loopToken, onGrant);
      }
    });
    untrack(() => {
      if (manualPlay) {
        visible = true;
        onGrant();
      }
    });
    // Keep an already mounted player paused at the same frame. Defer new
    // transfers while hidden and resume them even if the row never moved.
    $effect(() => {
      // A pending transfer can outlive a 100px exit until the 300px margin.
      if (!pageVisible()) releaseLoopFile();
      else if (visible) untrack(onGrant);
    });
    return () => {
      current = false;
      hasLoopSlot = false;
      loopQueued = false;
      if (handleLoopError) handleLoopError = null;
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
  const wanted = $derived(!spoilerHidden && !cacheState && (settings.autoloadImages || asked));

  // Download only when the picture scrolls near the viewport, and release it
  // again well off-screen so a long scrollback does not retain every decoded
  // picture. The stripped placeholder shows instantly; re-entry reloads from
  // the disk cache (hysteresis: load at 400px, release at 800px).
  $effect(() => {
    const canLoad = wanted;
    const needsPlaceholder = !spoilerHidden && cacheState !== "evicted" && Boolean(stripped);
    if (!box) return;
    if (!canLoad && !needsPlaceholder) {
      nearViewport = false;
      return;
    }
    const el = box;
    const generation = retry;
    const peerId = peer;
    const id = messageId;
    const isPreserved = Boolean(preservedPath);
    const stkKey = isPreserved ? null : stickerKey;
    const activeSlot = cacheSlot;
    const skip = skipsPoster;
    let nearState = untrack(() => nearViewport);
    let pending: AbortController | null = null;
    const cancelLoad = () => {
      pending?.abort();
      pending = null;
    };
    const load = async () => {
      // A preserved video is never a poster. Its player loads it on demand.
      if (src || failed || pending || skip) return;
      const controller = new AbortController();
      pending = controller;
      const { signal } = controller;
      const active = () => !signal.aborted && generation === retry && nearState;
      try {
        const fetchUrl = isPreserved ? deletedMediaUrl : messageImageUrl;
        const url = await (stkKey
          ? stickerImageUrl(peerId, id, stkKey, activeSlot)
          : fetchUrl(peerId, id, activeSlot));
        if (!active()) return;
        originalSrc = url;
        const pixels = width * (typeof devicePixelRatio === "number" ? devicePixelRatio : 1);
        const cacheKey = stkKey ? null : photoCacheKey(activeSlot, peerId, id, url, pixels, generation);
        const cachedPhoto = cacheKey ? acquirePhotoIdle(cacheKey) : null;
        if (cachedPhoto) {
          photoHandle = cachedPhoto;
          src = cachedPhoto.url;
          return;
        }
        let encodedBytes = 0;
        const handle = stkKey ? await acquireSharedSizedImage(url, pixels, activeSlot, signal) : null;
        const resized = handle
          ? handle.url
          : await sizedImageUrl(url, pixels, signal, (bytes) => {
              encodedBytes = bytes;
            });
        if (!active()) {
          if (handle) handle.release();
          else if (resized.startsWith("blob:")) URL.revokeObjectURL(resized);
          return;
        }
        sharedHandle = handle;
        if (cacheKey && resized.startsWith("blob:") && encodedBytes > 0 && encodedBytes <= PHOTO_IDLE_MAX_BYTES) {
          photoHandle = storePhotoIdle(cacheKey, activeSlot, resized, url, encodedBytes);
          src = photoHandle.url;
        } else {
          src = resized;
        }
      } catch {
        if (active()) failed = true;
      } finally {
        if (pending === controller) pending = null;
      }
    };
    const release = () => {
      nearViewport = false;
      nearState = false;
      cancelLoad();
      releaseSrc();
    };
    const stopNear = observeInViewport(el, "400px", (entry) => {
      nearViewport = entry.isIntersecting;
      nearState = nearViewport;
      if (nearState && canLoad && pageVisible()) untrack(load);
    });
    const stopFar = observeInViewport(el, "800px", (entry) => {
      if (!entry.isIntersecting) release();
    });
    $effect(() => {
      if (!canLoad) return;
      if (!pageVisible()) cancelLoad();
      else if (nearState) untrack(load);
    });
    return () => {
      cancelLoad();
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
  class:sticker={message.kind === "sticker"}
  class:concealed={spoilerHidden}
  bind:this={box}
  aria-expanded={message.mediaSpoiler ? !spoilerHidden : undefined}
  aria-label={spoilerHidden ? "Показать скрытое медиа" : onopen
    ? "Открыть медиа"
    : canManualLoop
      ? (failed ? "Повторить анимацию" : loopQueued ? "Анимация в очереди" : manualPlay ? "Остановить анимацию" : "Воспроизвести анимацию")
      : "Загрузить изображение"}
  style:aspect-ratio={cover ? undefined : `${message.imageW || 320} / ${message.imageH || 240}`}
  style:width={cover ? undefined : `${width}px`}
  disabled={!spoilerHidden && (cacheState === "pending" || (wanted && !failed && !onopen && !src && !playable && !canManualLoop))}
  onclick={() => {
    if (spoilerHidden) {
      revealedSpoiler = spoilerIdentity;
      asked = true;
      return;
    }
    if (!cacheState && !failed && wanted && !onopen) {
      if (canManualLoop) {
        manualPlay = !manualPlay;
      }
      return;
    }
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
        manualPlay = canManualLoop;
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
  {#if spoilerHidden}
    <SpoilerOverlay />
    <span class="spoiler-label"><Icon name="eye-off" size={22} />Скрытое медиа</span>
  {:else if loops && loopSrc && hasLoopSlot}
    <!-- svelte-ignore a11y_media_has_caption -->
    <video use:videoLifecycle bind:this={video} src={loopSrc} muted loop playsinline preload="metadata" poster={src ?? undefined} onerror={(event) => handleLoopError?.(event)}></video>
  {:else if src}
    <img class="loaded-img" {src} alt="" draggable="false" decoding="async" onerror={handleImgError} />
  {:else if placeholder}
    <img src={placeholder} alt="" draggable="false" decoding="async" />
  {:else if failed}
    <span class="state">Не удалось загрузить</span>
  {:else if !wanted}
    <span class="state">Показать</span>
  {:else}
    <span class="img-skeleton" aria-hidden="true" {@attach pauseOutsideViewport}></span>
  {/if}
  {#if (playable || (isLoopMedia && !loops)) && !loopSrc && wanted && !failed}
    <span class="play" aria-hidden="true"><Icon name="play" size={20} filled tone="solid" /></span>
  {/if}
  {#if !spoilerHidden && message.duration > 0 && (message.kind === "video" || message.kind === "round")}
    <span class="duration">{formatDuration(message.duration)}</span>
  {:else if !spoilerHidden && message.kind === "gif"}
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

  .image.concealed { cursor: pointer; }
  .spoiler-label {
    position: absolute;
    inset: 0;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    color: var(--text);
    font-size: 13px;
    font-weight: 500;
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

  :global(:root[data-bg-idle="true"]) .img-skeleton,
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

  .image.sticker {
    background: transparent;
  }

  .image.sticker :is(img, video) {
    object-fit: contain;
  }

  .image.sticker .img-skeleton {
    border-radius: var(--radius-control, 12px);
  }

  .loaded-img {
    animation: img-reveal 140ms ease-out both;
  }

  @keyframes img-reveal {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  :global(:root:is([data-bg-idle="true"], [data-eco="true"], [data-reduced-motion="true"])) .loaded-img {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .loaded-img {
      animation: none;
    }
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
