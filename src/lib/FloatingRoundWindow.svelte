<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import type { RoundWindowCommand, RoundWindowSession } from "./generated-types";
  import { api, formatDuration } from "./ipc";

  type RoundApiExt = {
    roundWindowCommand?: (command: RoundWindowCommand) => Promise<void>;
  };

  const CIRC = 301.6;
  const PROGRESS_THROTTLE_MS = 250;

  let session = $state<RoundWindowSession | null>(null);
  let video = $state<HTMLVideoElement>();
  let playing = $state(false);
  let position = $state(0);
  let duration = $state(0);
  let error = $state(false);
  let lastProgressSentAt = 0;
  let lastSentMediaKey = "";
  let destroyed = false;

  const total = $derived(duration || session?.durationSec || 0);
  const progress = $derived(total > 0 ? Math.min(1, position / total) : 0);
  const safeSrc = $derived(isSafeMediaUrl(session?.src) ? session!.src : null);

  function isSafeMediaUrl(raw: string | null | undefined): raw is string {
    if (!raw || typeof raw !== "string") return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (
      trimmed.startsWith("asset:") ||
      trimmed.startsWith("blob:") ||
      trimmed.startsWith("tauri:")
    ) {
      return true;
    }
    try {
      const parsed = new URL(trimmed);
      return (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        (parsed.hostname === "asset.localhost" ||
          parsed.hostname === "localhost" ||
          parsed.hostname === "127.0.0.1")
      );
    } catch {
      return false;
    }
  }

  function sendCommand(command: string, value: number | null = null): void {
    const payload: RoundWindowCommand = { command, value };
    const fn = (api as unknown as RoundApiExt).roundWindowCommand;
    const req = fn
      ? fn(payload)
      : invoke<void>("round_window_command", { command: payload });
    req.catch(() => {});
  }

  function applySession(next: RoundWindowSession): void {
    if (!next || typeof next !== "object" || !isSafeMediaUrl(next.src)) {
      error = true;
      playing = false;
      sendCommand("error", null);
      return;
    }

    const mediaKey = `${next.peerId}:${next.messageId}:${next.src}`;
    const sameMedia = mediaKey === lastSentMediaKey;
    lastSentMediaKey = mediaKey;

    session = next;
    error = false;
    duration = next.durationSec > 0 ? next.durationSec : duration;
    if (!sameMedia && Number.isFinite(next.positionSec) && next.positionSec >= 0) {
      position = next.positionSec;
    }

    const el = video;
    if (!el) return;

    el.muted = Boolean(next.muted);
    el.playbackRate =
      Number.isFinite(next.playbackRate) && next.playbackRate > 0 ? next.playbackRate : 1;

    if (
      Number.isFinite(next.positionSec) &&
      next.positionSec >= 0 &&
      (!sameMedia || Math.abs(el.currentTime - next.positionSec) > 0.75)
    ) {
      el.currentTime = next.positionSec;
      position = next.positionSec;
    }

    if (next.playing) {
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  }

  function togglePlay(event?: MouseEvent): void {
    event?.stopPropagation();
    const el = video;
    if (!el || !safeSrc || error) return;
    if (el.paused) {
      el.play().catch(() => {});
      sendCommand("play", Number.isFinite(el.currentTime) ? el.currentTime : position);
    } else {
      el.pause();
      sendCommand("pause", Number.isFinite(el.currentTime) ? el.currentTime : position);
    }
  }

  function returnToChat(event: MouseEvent): void {
    event.stopPropagation();
    const current = video && Number.isFinite(video.currentTime) ? video.currentTime : position;
    sendCommand("return", current);
  }

  function closeFloating(event: MouseEvent): void {
    event.stopPropagation();
    const current = video && Number.isFinite(video.currentTime) ? video.currentTime : position;
    video?.pause();
    playing = false;
    sendCommand("close", current);
  }

  onMount(() => {
    const prevHtmlBg = document.documentElement.style.background;
    const prevBodyBg = document.body.style.background;
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";

    let unlisten: (() => void) | null = null;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<RoundWindowSession>("round:session", (event) => {
          if (destroyed) return;
          applySession(event.payload);
        }),
      )
      .then((fn) => {
        if (destroyed) {
          fn();
        } else {
          unlisten = fn;
          sendCommand("ready", null);
        }
      })
      .catch(() => {});

    return () => {
      unlisten?.();
      document.documentElement.style.background = prevHtmlBg;
      document.body.style.background = prevBodyBg;
    };
  });

  onDestroy(() => {
    destroyed = true;
    video?.pause();
  });
</script>

<div class="floating-round-root">
  <div
    class="floating-round glass-surface"
    class:playing
    class:has-error={error}
    data-tauri-drag-region
    role="region"
    aria-label={session?.title || "Видеосообщение"}
  >
    {#if safeSrc && !error}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video
        bind:this={video}
        src={safeSrc}
        playsinline
        preload="auto"
        data-tauri-drag-region
        onloadedmetadata={() => {
          if (!video || !session) return;
          duration = video.duration || session.durationSec || 0;
          video.muted = Boolean(session.muted);
          video.playbackRate =
            Number.isFinite(session.playbackRate) && session.playbackRate > 0
              ? session.playbackRate
              : 1;
          if (
            Number.isFinite(session.positionSec) &&
            session.positionSec >= 0 &&
            Math.abs(video.currentTime - session.positionSec) > 0.35
          ) {
            video.currentTime = session.positionSec;
            position = session.positionSec;
          }
          if (session.playing) {
            video.play().catch(() => {});
          }
        }}
        ontimeupdate={() => {
          if (!video) return;
          position = video.currentTime;
          const now = Date.now();
          if (now - lastProgressSentAt >= PROGRESS_THROTTLE_MS) {
            lastProgressSentAt = now;
            sendCommand("progress", position);
          }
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
          sendCommand("ended", 0);
        }}
        onerror={() => {
          error = true;
          playing = false;
          sendCommand("error", null);
        }}
      ></video>
    {:else if error}
      <div class="empty-state" data-tauri-drag-region>
        <span>Ошибка видео</span>
      </div>
    {:else}
      <div class="empty-state" data-tauri-drag-region>
        <span class="spin"></span>
      </div>
    {/if}

    <svg class="ring" viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="48" style:stroke-dashoffset={CIRC * (1 - progress)} />
    </svg>

    <div class="edge-rim" aria-hidden="true"></div>

    <div class="controls">
      <button
        type="button"
        class="ctrl-btn"
        aria-label="Вернуться в чат"
        title="Вернуться в чат"
        onclick={returnToChat}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            fill="currentColor"
            d="M19 7v4H5.83l3.58-3.59L8 6l-6 6 6 6 1.41-1.41L5.83 13H21V7z"
          />
        </svg>
      </button>

      <button
        type="button"
        class="ctrl-btn primary"
        aria-label={playing ? "Пауза" : "Воспроизвести"}
        title={playing ? "Пауза" : "Воспроизвести"}
        disabled={!safeSrc || error}
        onclick={togglePlay}
      >
        {#if playing}
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path fill="currentColor" d="M7 5h4v14H7zM13 5h4v14h-4z" />
          </svg>
        {:else}
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path fill="currentColor" d="M8 5v14l11-7L8 5z" />
          </svg>
        {/if}
      </button>

      <button
        type="button"
        class="ctrl-btn"
        aria-label="Закрыть"
        title="Закрыть"
        onclick={closeFloating}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            fill="currentColor"
            d="M18.3 5.71 12 12l6.3 6.29-1.41 1.42L10.59 13.4 4.29 19.71 2.88 18.29 9.17 12 2.88 5.71 4.29 4.29l6.3 6.3 6.29-6.3z"
          />
        </svg>
      </button>
    </div>

    {#if total > 0 && !error}
      <span class="time-pill">{formatDuration(playing || position > 0 ? position : total)}</span>
    {/if}
  </div>
</div>

<style>
  .floating-round-root {
    width: 100%;
    height: 100%;
    padding: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
  }

  .floating-round {
    position: relative;
    width: 100%;
    height: 100%;
    aspect-ratio: 1;
    border-radius: 50%;
    overflow: hidden;
    background: rgb(14 20 30 / 0.82);
    cursor: grab;
  }

  .floating-round:active {
    cursor: grabbing;
  }

  video {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    border-radius: 50%;
  }

  .empty-state {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #fff;
    font-size: 12px;
    font-weight: 600;
    background: radial-gradient(circle at 30% 25%, rgb(94 165 232 / 0.2), rgb(10 14 22 / 0.92));
  }

  .ring {
    position: absolute;
    inset: 2px;
    width: calc(100% - 4px);
    height: calc(100% - 4px);
    transform: rotate(-90deg);
    pointer-events: none;
    z-index: 2;
  }

  .ring circle {
    fill: none;
    stroke: var(--accent);
    stroke-width: 3;
    stroke-dasharray: 301.6;
    stroke-linecap: round;
  }

  .edge-rim {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    pointer-events: none;
    z-index: 3;
    box-shadow:
      inset 0 1.5px 1.5px rgb(255 255 255 / 0.5),
      inset 0 -1px 1.5px rgb(255 255 255 / 0.16),
      inset 1px 0 1.5px rgb(110 220 255 / 0.28),
      inset -1px 0 1.5px rgb(186 142 255 / 0.24);
  }

  .controls {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    background: radial-gradient(circle, rgb(0 0 0 / 0.36) 0%, rgb(0 0 0 / 0.16) 72%);
    opacity: 0;
    transition: opacity 0.16s ease;
    pointer-events: none;
    z-index: 4;
  }

  .floating-round:hover .controls,
  .floating-round:focus-within .controls,
  .floating-round:not(.playing) .controls,
  .floating-round.has-error .controls {
    opacity: 1;
    pointer-events: auto;
  }

  .ctrl-btn {
    width: 34px;
    height: 34px;
    padding: 0;
    border: 1px solid rgb(255 255 255 / 0.22);
    border-radius: 50%;
    background: rgb(14 20 30 / 0.66);
    backdrop-filter: blur(12px) saturate(1.5);
    -webkit-backdrop-filter: blur(12px) saturate(1.5);
    color: #fff;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: 0 4px 12px rgb(0 0 0 / 0.28);
    transition: background-color 0.14s ease, transform 0.12s ease;
  }

  .ctrl-btn.primary {
    width: 44px;
    height: 44px;
    background: rgb(14 20 30 / 0.78);
  }

  .ctrl-btn:hover:not(:disabled) {
    background: rgb(28 38 54 / 0.9);
    transform: scale(1.06);
  }

  .ctrl-btn:active:not(:disabled) {
    transform: scale(0.96);
  }

  .time-pill {
    position: absolute;
    left: 50%;
    bottom: 10px;
    transform: translateX(-50%);
    padding: 2px 8px;
    border-radius: 9999px;
    background: rgb(10 16 24 / 0.72);
    color: #fff;
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1.3;
    pointer-events: none;
    z-index: 4;
  }

  .spin {
    width: 24px;
    height: 24px;
    border: 2.5px solid rgb(255 255 255 / 0.35);
    border-top-color: #fff;
    border-radius: 50%;
    animation: floatspin 0.8s linear infinite;
  }

  @keyframes floatspin {
    to {
      transform: rotate(360deg);
    }
  }

  :global([data-eco="true"]) .ctrl-btn,
  :global([data-hq="false"]) .ctrl-btn {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
    background: var(--glass-panel-solid);
  }

  @media (prefers-reduced-transparency: reduce) {
    .ctrl-btn {
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
      background: var(--glass-panel-solid);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .controls,
    .ctrl-btn {
      transition: none;
    }
    .spin {
      animation: none;
      opacity: 0.75;
    }
  }
</style>
