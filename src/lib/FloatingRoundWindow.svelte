<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import type { RoundWindowCommand, RoundWindowSession } from "./generated-types";
  import { api, formatDuration } from "./ipc";
  import Icon from "./Icon.svelte";

  type RoundApiExt = {
    roundWindowCommand?: (command: RoundWindowCommand) => Promise<void>;
    roundWindowSession?: () => Promise<RoundWindowSession | null>;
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
  let lastSentMediaKey = $state("");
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
      trimmed.startsWith("tauri:") ||
      trimmed.startsWith("oximedia:")
    ) {
      return true;
    }
    try {
      const parsed = new URL(trimmed);
      return (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        (parsed.hostname === "asset.localhost" ||
          parsed.hostname === "oximedia.localhost" ||
          parsed.hostname === "localhost" ||
          parsed.hostname === "127.0.0.1")
      );
    } catch {
      return false;
    }
  }

  function sendCommand(
    command: string,
    value: number | null = null,
    origin: RoundWindowSession | null = session,
  ): void {
    const payload: RoundWindowCommand = {
      command,
      value,
      sessionId: origin?.sessionId ?? null,
      slot: origin?.slot ?? null,
    };
    const fn = (api as unknown as RoundApiExt).roundWindowCommand;
    const req = fn
      ? fn(payload)
      : invoke<void>("round_window_command", { command: payload });
    req.catch(() => {});
  }

  function applySession(next: RoundWindowSession): void {
    if (!next || typeof next !== "object" || !isSafeMediaUrl(next.src)) {
      video?.pause();
      error = true;
      playing = false;
      sendCommand("error", null, next ?? session);
      return;
    }

    const mediaKey = `${next.sessionId ?? ""}:${next.peerId}:${next.messageId}:${next.src}`;
    const sameMedia = mediaKey === lastSentMediaKey;
    lastSentMediaKey = mediaKey;

    if (!sameMedia) {
      video?.pause();
    }

    session = next;
    error = false;
    duration = next.durationSec > 0 ? next.durationSec : sameMedia ? duration : 0;
    if (!sameMedia && Number.isFinite(next.positionSec) && next.positionSec >= 0) {
      position = next.positionSec;
    }

    if (!sameMedia) {
      // Wait for the keyed <video> element to mount for the new media instead of playing the old one.
      return;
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
          const fetchInitial = (api as unknown as RoundApiExt).roundWindowSession;
          const req = fetchInitial
            ? fetchInitial()
            : invoke<RoundWindowSession | null>("round_window_session");
          void req
            .then((initial) => {
              if (!destroyed && !session && initial) {
                applySession(initial);
              }
            })
            .catch(() => {});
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
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
  });
</script>

<div class="floating-round-root">
  <div
    class="floating-round"
    class:playing
    class:has-error={error}
    data-tauri-drag-region
    role="region"
    aria-label={session?.title || "Видеосообщение"}
  >
    {#if safeSrc && !error}
      {#key lastSentMediaKey}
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
      {/key}
    {:else if error}
      <div class="empty-state" data-tauri-drag-region>
        <span>Ошибка видео</span>
      </div>
    {:else}
      <div class="empty-state" data-tauri-drag-region role="status" aria-label="Загрузка кружка">
        <Icon name="loading-ring" size={24} strokeWidth={2.2} tone="solid" />
      </div>
    {/if}

    <svg class="ring" viewBox="0 0 100 100" aria-hidden="true">
      <circle class="ring-track" cx="50" cy="50" r="48" />
      <circle class="ring-progress" cx="50" cy="50" r="48" style:stroke-dashoffset={CIRC * (1 - progress)} />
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
        <Icon name="back" size={16} tone="solid" />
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
          <Icon name="pause" size={16} tone="solid" />
        {:else}
          <Icon name="play" size={16} tone="solid" />
        {/if}
      </button>

      <button
        type="button"
        class="ctrl-btn"
        aria-label="Закрыть"
        title="Закрыть"
        onclick={closeFloating}
      >
        <Icon name="close" size={16} tone="solid" />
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
    isolation: isolate;
    width: 100%;
    height: 100%;
    aspect-ratio: 1;
    border-radius: 50%;
    overflow: hidden;
    background: color-mix(in srgb, var(--bg, #0e1420) 82%, transparent);
    box-shadow: 0 2px 6px rgb(0 0 0 / 0.28), 0 0 0 0.5px rgb(0 0 0 / 0.38);
    cursor: grab;
  }

  :global(:root[data-theme="light"]) .floating-round {
    background: var(--glass-panel-solid);
    box-shadow: 0 2px 6px rgb(15 28 46 / 0.12), 0 0 0 0.5px rgb(15 25 40 / 0.14);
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
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    background: var(--glass-panel-solid);
  }

  :global(:root[data-theme="light"]) .empty-state {
    background: var(--glass-panel-solid);
    color: var(--text);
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
    stroke-width: 3;
    stroke-linecap: round;
  }

  .ring .ring-track {
    stroke: rgb(255 255 255 / 30%);
    filter: drop-shadow(0 0 1px rgb(0 0 0 / 55%));
  }

  .ring .ring-progress {
    stroke: var(--accent);
    stroke-dasharray: 301.6;
  }

  .edge-rim {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    pointer-events: none;
    z-index: 3;
    box-shadow:
      inset 0 1px 1.5px rgb(255 255 255 / 0.34),
      inset 0 -1px 1.5px rgb(0 0 0 / 0.2);
  }

  :global(:root[data-theme="light"]) .edge-rim {
    box-shadow:
      inset 0 0 0 1px rgb(15 23 42 / 0.14),
      inset 0 1px 1.5px rgb(255 255 255 / 0.65);
  }

  :global(:root[data-hq="true"]:not([data-eco="true"]):not([data-theme="light"])) .edge-rim {
    box-shadow:
      inset 0 1px 1.5px rgb(255 255 255 / 0.38),
      inset 0 -1px 1.5px rgb(0 0 0 / 0.22);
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
    /* Keep the backdrop pass-through so dragging the floating round video still works on hover. */
    pointer-events: none;
  }

  .ctrl-btn {
    pointer-events: auto;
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
    box-shadow: inset 0 0 0 0.5px rgb(255 255 255 / 18%);
    color: #fff;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1.3;
    pointer-events: none;
    z-index: 4;
  }

  :global([data-eco="true"]) .ctrl-btn,
  :global([data-hq="false"]) .ctrl-btn {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
    background: rgb(18 25 36 / 0.9);
  }

  @media (prefers-reduced-transparency: reduce) {
    .ctrl-btn {
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
      background: rgb(18 25 36 / 0.9);
    }
  }

  :global(:root[data-reduced-motion="true"]) .controls,
  :global(:root[data-reduced-motion="true"]) .ctrl-btn {
    transition: none;
  }

  :global(:root[data-reduced-motion="true"]) .ctrl-btn:hover:not(:disabled),
  :global(:root[data-reduced-motion="true"]) .ctrl-btn:active:not(:disabled) {
    transform: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .controls,
    .ctrl-btn {
      transition: none;
    }
    .ctrl-btn:hover:not(:disabled),
    .ctrl-btn:active:not(:disabled) {
      transform: none;
    }
  }
</style>
