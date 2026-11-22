<script lang="ts">
  import { onDestroy } from "svelte";
  import { deletedMediaUrl, formatDuration, messageFileUrl, messageImageUrl, sizedImageUrl, type Message } from "./ipc";
  import { settings } from "./settings.svelte";
  import { strippedBytes, strippedToJpegUrl } from "./stripped";
  import { skipsPosterFetch } from "./mediaPoster";

  let {
    message,
    cover = false,
    onopen,
  }: {
    message: Message;
    /** Fill the parent cell (album grid) instead of keeping the aspect ratio. */
    cover?: boolean;
    onopen?: (src: string) => void;
  } = $props();

  let box = $state<HTMLElement>();
  let src = $state<string | null>(null);
  /** The un-resized asset URL, handed to the viewer so it shows the full
   * thumbnail rather than the downscaled bubble re-encode. */
  let originalSrc = $state<string | null>(null);
  let failed = $state(false);

  // The photo effect re-runs whenever the row object is replaced (a reaction /
  // edit / mediaPreserved patch), so its teardown must NOT revoke the live blob
  // (the bubble and viewer still point at it). Revoke only on destroy; the
  // far-off-screen release() revokes when it actually clears src.
  onDestroy(() => {
    if (src?.startsWith("blob:")) URL.revokeObjectURL(src);
  });

  // The stripped thumbnail is already in the message row: assemble its JPEG
  // and show it instantly while the real picture downloads (zero network).
  let placeholder = $state<string | null>(null);
  $effect(() => {
    placeholder = null;
    if (!message.stripped) return;
    const bytes = strippedBytes(message.stripped);
    if (!bytes) return;
    const url = strippedToJpegUrl(bytes);
    placeholder = url;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  });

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
  let pageVisible = $state(true);

  // IntersectionObserver alone keeps reporting "visible" while the window is
  // hidden, so looping media would keep decoding off-screen. Follow the page
  // visibility too and pause everything when the window is hidden.
  $effect(() => {
    const update = () => (pageVisible = document.visibilityState === "visible");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  });

  $effect(() => {
    if (!loops) {
      // Disabling autoplay must also release the already playing element.
      visible = false;
      loopSrc = null;
      return;
    }
    if (!box) return;
    const { peerId, id } = message;
    let current = true;
    let pending = false;
    const load = () => {
      if (loopSrc || pending) return;
      pending = true;
      const fn = message.deleted && message.mediaPath ? deletedMediaUrl : messageFileUrl;
      fn(peerId, id).then(
        (url) => {
          pending = false;
          // Apply only while still within the load margin (a far-release fired
          // mid-fetch must not resurrect a released loop).
          if (current && visible) loopSrc = url;
        },
        () => {
          pending = false;
        },
      );
    };
    const near = new IntersectionObserver(
      (entries) => {
        visible = entries.some((entry) => entry.isIntersecting);
        if (visible) load();
      },
      { rootMargin: "100px" },
    );
    // A paused <video> still holds its decoded buffer, so release it once the
    // bubble is well off-screen (hysteresis: load at 100px, release at 300px).
    // The poster stays; re-entering the near margin reloads the loop.
    const far = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) loopSrc = null;
      },
      { rootMargin: "300px" },
    );
    near.observe(box);
    far.observe(box);
    return () => {
      current = false;
      near.disconnect();
      far.disconnect();
    };
  });

  $effect(() => {
    if (!video) return;
    if (loops && visible && pageVisible) video.play().catch(() => {});
    else video.pause();
  });

  /** With automatic loading switched off, a picture waits for a click. */
  let asked = $state(false);
  let retry = $state(0);
  const wanted = $derived(settings.autoloadImages || asked);

  // Download only when the picture scrolls near the viewport, and release it
  // again well off-screen so a long scrollback does not retain every decoded
  // picture. The stripped placeholder shows instantly; re-entry reloads from
  // the disk cache (hysteresis: load at 400px, release at 800px).
  $effect(() => {
    if (!box || !wanted) return;
    const generation = retry;
    const { peerId, id } = message;
    let current = true;
    let nearState = false;
    let pending = false;
    const load = () => {
      if (src || failed || pending) return;
      // The preserved copy is a video file: fetching it for a poster spends
      // tens of MB and cannot decode. Show the placeholder; the loop effect /
      // viewer loads the file when actually needed.
      if (skipsPoster) return;
      pending = true;
      const fn = message.deleted && message.mediaPath ? deletedMediaUrl : messageImageUrl;
      const dpr = typeof devicePixelRatio === "number" ? devicePixelRatio : 1;
      fn(peerId, id)
        .then((url) => {
          if (current && generation === retry) originalSrc = url;
          return sizedImageUrl(url, width * dpr);
        })
        .then(
          (url) => {
            pending = false;
            // Apply only while still within the load margin: a far-release that
            // fired while the fetch was in flight must not leave the bubble
            // disabled with a src that then gets cleared again.
            if (current && generation === retry && nearState) src = url;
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
    };
    const release = () => {
      if (src?.startsWith("blob:")) URL.revokeObjectURL(src);
      src = null;
      originalSrc = null;
    };
    const near = new IntersectionObserver(
      (entries) => {
        nearState = entries.some((entry) => entry.isIntersecting);
        if (nearState) load();
      },
      { rootMargin: "400px" },
    );
    const far = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) release();
      },
      { rootMargin: "800px" },
    );
    near.observe(box);
    far.observe(box);
    return () => {
      current = false;
      near.disconnect();
      far.disconnect();
    };
  });

  /** Tallest a single picture is drawn, in CSS pixels. */
  const MAX_HEIGHT = 420;
  /** Narrow pictures are not drawn thinner than this (unless smaller already). */
  const MIN_WIDTH = 160;

  /**
   * The drawn width, decided up front: limiting the height afterwards would
   * shrink the picture but not the bubble around it.
   */
  const width = $derived.by(() => {
    const w = message.imageW || 320;
    const h = message.imageH || 240;
    const fitted = Math.min(w, (MAX_HEIGHT * w) / h);
    return Math.round(Math.max(fitted, Math.min(MIN_WIDTH, w)));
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
  style:aspect-ratio={cover ? undefined : `${message.imageW || 320} / ${message.imageH || 240}`}
  style:width={cover ? undefined : `${width}px`}
  disabled={wanted && !failed && !onopen && !src && !playable}
  onclick={() => {
    if (failed) {
      // A failed preview no longer blocks opening: a playable file opens in the
      // viewer (which fetches it itself); a photo retries its thumbnail in place.
      if (playable && onopen) {
        onopen(originalSrc ?? src ?? "");
      } else {
        failed = false;
        src = null;
        originalSrc = null;
        asked = true;
        retry += 1;
      }
    } else if (!wanted) asked = true;
    else if (onopen) onopen(originalSrc ?? src ?? "");
  }}
>
  {#if loops && loopSrc}
    <!-- svelte-ignore a11y_media_has_caption -->
    <video bind:this={video} src={loopSrc} muted loop playsinline preload="auto" poster={src ?? undefined}></video>
  {:else if src}
    <img {src} alt="" draggable="false" decoding="async" />
  {:else if placeholder}
    <img src={placeholder} alt="" draggable="false" decoding="async" />
  {:else if failed}
    <span class="state">Не удалось загрузить</span>
  {:else if !wanted}
    <span class="state">Показать</span>
  {/if}
  {#if playable && !loopSrc && wanted}
    <span class="play" aria-hidden="true">▶</span>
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
    border-radius: 10px;
    overflow: hidden;
    /* Reserved before the file arrives, so the chat does not jump. */
    background: var(--bg-input);
    cursor: zoom-in;
  }

  .image:disabled {
    opacity: 1;
    cursor: default;
  }

  .image.cover {
    width: 100%;
    height: 100%;
    border-radius: 0;
  }

  .image.round {
    border-radius: 50%;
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
    border-radius: 9px;
    background: rgb(0 0 0 / 50%);
    color: #fff;
    font-size: 12px;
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
    font-size: 12px;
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
    padding-left: 3px;
    border-radius: 50%;
    background: rgb(0 0 0 / 55%);
    color: #fff;
    font-size: 16px;
  }
</style>
