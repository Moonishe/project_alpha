<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    deletedMediaUrl,
    messageFileUrl,
    messageImageUrl,
    formatDuration,
    type Message,
  } from "./ipc";
  import { skipsPosterFetch } from "./mediaPoster";

  let {
    message,
    active = false,
    onstart,
    onopen,
  }: {
    message: Message;
    active?: boolean;
    onstart?: () => void;
    onopen?: (message: Message) => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let video = $state<HTMLVideoElement>();
  let poster = $state<string | null>(null);
  let src = $state<string | null>(null);
  let loading = $state(false);
  let error = $state("");
  let playing = $state(false);
  let position = $state(0);
  let duration = $state(0);

  const preserved = $derived(message.deleted && !!message.mediaPath);
  const total = $derived(duration || message.duration);
  const progress = $derived(total > 0 ? Math.min(1, position / total) : 0);
  // r=48 → circumference ≈ 301.6, used for the progress ring dash offset.
  const CIRC = 301.6;

  // Poster (thumbnail) loads lazily near the viewport; a preserved video file
  // is not worth fetching just to draw a poster (the viewer loads it on play).
  $effect(() => {
    if (!box || skipsPosterFetch(message)) return;
    let current = true;
    const load = () => {
      if (poster) return;
      const fn = preserved ? deletedMediaUrl : messageImageUrl;
      fn(message.peerId, message.id).then(
        (url) => {
          if (current) poster = url;
        },
        () => {},
      );
    };
    const near = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) load();
      },
      { rootMargin: "400px" },
    );
    near.observe(box);
    return () => {
      current = false;
      near.disconnect();
    };
  });

  // Release the full file well off-screen so a long scrollback does not retain
  // every decoded video; the poster stays and re-entry reloads on play.
  $effect(() => {
    if (!box) return;
    const far = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) {
          video?.pause();
          src = null;
          playing = false;
        }
      },
      { rootMargin: "600px" },
    );
    far.observe(box);
    return () => far.disconnect();
  });

  // Only one round plays at a time: a different active round pauses this one.
  $effect(() => {
    if (!active && playing) video?.pause();
  });
  $effect(() => {
    const update = () => {
      if (document.visibilityState !== "visible") video?.pause();
    };
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  });
  onDestroy(() => video?.pause());

  async function start() {
    onstart?.();
    if (src) {
      video?.play().catch(() => {});
      return;
    }
    if (loading) return;
    loading = true;
    error = "";
    try {
      src = preserved
        ? await deletedMediaUrl(message.peerId, message.id)
        : await messageFileUrl(message.peerId, message.id);
    } catch {
      error = "Не удалось загрузить";
    } finally {
      loading = false;
    }
  }

  function toggle() {
    if (video && src) {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    } else {
      void start();
    }
  }

  function seek(seconds: number) {
    position = seconds;
    if (video && src) video.currentTime = seconds;
    else void start();
  }
</script>

<div class="round-player" bind:this={box} class:playing>
  {#if src}
    <!-- svelte-ignore a11y_media_has_caption -->
    <video
      bind:this={video}
      {src}
      poster={poster ?? undefined}
      playsinline
      preload="metadata"
      onclick={toggle}
      ontimeupdate={() => {
        if (video) position = video.currentTime;
      }}
      onloadedmetadata={() => {
        if (video) {
          duration = video.duration || message.duration;
          if (video.currentTime === 0 && position > 0) video.currentTime = position;
          // Only play if still the active round (another may have taken over
          // while the file loaded).
          if (active) video.play().catch(() => {});
        }
      }}
      onerror={() => {
        error = "Не удалось воспроизвести";
        src = null;
        playing = false;
      }}
      onplay={() => {
        playing = true;
      }}
      onpause={() => {
        playing = false;
      }}
      onended={() => {
        playing = false;
        position = 0;
        if (video) video.currentTime = 0;
      }}
    ></video>
  {:else if poster}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <img src={poster} alt="" draggable="false" decoding="async" onclick={toggle} />
  {:else}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="round-empty" onclick={toggle}></div>
  {/if}

  <svg class="ring" viewBox="0 0 100 100" aria-hidden="true">
    <circle cx="50" cy="50" r="48" style:stroke-dashoffset={CIRC * (1 - progress)} />
  </svg>

  <button
    class="center"
    aria-label={playing ? "Пауза" : "Воспроизвести"}
    onclick={toggle}
  >
    {#if loading}
      <span class="spin"></span>
    {:else if playing}
      <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="currentColor" d="M7 5h4v14H7zM13 5h4v14h-4z" /></svg>
    {:else}
      <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="currentColor" d="M8 5v14l11-7L8 5z" /></svg>
    {/if}
  </button>

  <div class="scrub">
    <input
      type="range"
      min="0"
      max={Math.max(1, total)}
      step="0.05"
      value={position}
      disabled={total <= 0}
      aria-label="Перемотка"
      oninput={(e) => seek(Number(e.currentTarget.value))}
    />
  </div>
  <span class="time">{formatDuration(position)}</span>
  {#if error}<span class="err">{error}</span>{/if}
  {#if onopen}
    <button class="expand" aria-label="Развернуть" onclick={() => onopen?.(message)}>⤢</button>
  {/if}
</div>

<style>
  .round-player {
    position: relative;
    width: min(240px, 62vw);
    aspect-ratio: 1;
    border-radius: 50%;
    overflow: hidden;
    background: #000;
    cursor: pointer;
  }
  video,
  img,
  .round-empty {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .ring {
    position: absolute;
    inset: 2px;
    width: calc(100% - 4px);
    height: calc(100% - 4px);
    transform: rotate(-90deg);
    pointer-events: none;
  }
  .ring circle {
    fill: none;
    stroke: var(--accent);
    stroke-width: 3;
    stroke-dasharray: 301.6;
    stroke-linecap: round;
  }
  .center {
    position: absolute;
    inset: 0;
    margin: auto;
    width: 56px;
    height: 56px;
    border-radius: 50%;
    background: rgb(0 0 0 / 0.45);
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
    border: none;
    opacity: 1;
    transition: opacity 0.15s;
  }
  .playing .center {
    opacity: 0;
  }
  .round-player:hover .center {
    opacity: 1;
  }
  .scrub {
    position: absolute;
    left: 14%;
    right: 14%;
    bottom: 12%;
    height: 14px;
    opacity: 0.4;
    transition: opacity 0.15s;
  }
  .round-player:hover .scrub,
  .round-player:not(.playing) .scrub {
    opacity: 1;
  }
  .scrub input {
    width: 100%;
    margin: 0;
    cursor: pointer;
    accent-color: var(--accent);
  }
  .time {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 4%;
    text-align: center;
    font-size: 11px;
    color: #fff;
    text-shadow: 0 1px 2px #000;
    pointer-events: none;
  }
  .err {
    position: absolute;
    inset: auto 0 30% 0;
    text-align: center;
    font-size: 11px;
    color: #fff;
  }
  .expand {
    position: absolute;
    top: 6%;
    right: 6%;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: rgb(0 0 0 / 0.45);
    color: #fff;
    border: none;
    opacity: 0;
    transition: opacity 0.15s;
  }
  .round-player:hover .expand,
  .expand:focus-visible {
    opacity: 1;
  }
  .spin {
    width: 22px;
    height: 22px;
    border: 2.5px solid rgb(255 255 255 / 0.4);
    border-top-color: #fff;
    border-radius: 50%;
    animation: roundspin 0.8s linear infinite;
  }
  @keyframes roundspin {
    to {
      transform: rotate(360deg);
    }
  }
</style>