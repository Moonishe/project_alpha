<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import type { RoundWindowCommand, RoundWindowSession } from "./generated-types";
  import { api, formatDuration } from "./ipc";
  import Icon from "./Icon.svelte";
  import { rangeFill } from "./rangeFill";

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
  let volume = $state(1);
  let lastNonZeroVolume = 1;
  let volumeHud = $state<number | null>(null);
  let volumeHudTimer: ReturnType<typeof setTimeout> | null = null;
  let error = $state(false);
  let lastProgressSentAt = 0;
  let lastSentMediaKey = "";
  let mediaGeneration = $state(0);
  let lastAppliedPositionSec: number | null = null;
  let autoplayMutedFallback = $state(false);
  let playGen = 0;
  let destroyed = false;

  function clampVolume(v: unknown): number {
    return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
  }

  function showVolumeHud(nextVol: number): void {
    volumeHud = Math.round(nextVol * 100);
    if (volumeHudTimer !== null) clearTimeout(volumeHudTimer);
    volumeHudTimer = setTimeout(() => {
      volumeHud = null;
      volumeHudTimer = null;
    }, 900);
  }

  function applyVolume(next: number, showHud = true): void {
    if (!session || !safeSrc || error) return;
    const nextVol = Math.round(Math.max(0, Math.min(1, next)) * 100) / 100;
    if (nextVol > 0) lastNonZeroVolume = nextVol;
    volume = nextVol;
    if (nextVol > 0) autoplayMutedFallback = false;
    session = {
      ...session,
      volume: nextVol,
      muted: nextVol === 0,
    };
    if (video) {
      video.volume = nextVol;
      video.muted = nextVol === 0;
    }
    if (showHud) showVolumeHud(nextVol);
    sendCommand("volume", nextVol);
  }

  function onWheelVolume(event: WheelEvent): void {
    if (!session || !safeSrc || error) return;
    event.preventDefault();
    const delta = event.deltaY < 0 ? 0.08 : -0.08;
    applyVolume(effectiveVolume + delta, true);
  }

  function toggleMute(event?: MouseEvent): void {
    event?.stopPropagation();
    if (!session || !safeSrc || error) return;
    if (isMuted) {
      applyVolume(lastNonZeroVolume > 0 ? lastNonZeroVolume : 0.5, true);
    } else {
      applyVolume(0, true);
    }
  }

  function onRootKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
    if (!session || !safeSrc || error) return;
    if (event.code === "KeyM" || event.key === "m" || event.key === "M") {
      event.preventDefault();
      toggleMute();
      return;
    }
    if (event.target instanceof HTMLInputElement) return;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      applyVolume(effectiveVolume + 0.1, true);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      applyVolume(effectiveVolume - 0.1, true);
    }
  }

  function retryPlayback(event?: MouseEvent): void {
    event?.stopPropagation();
    if (!session) return;
    if (safeSrc) {
      playGen += 1;
      error = false;
      playing = false;
      reportedPlaying = false;
      autoplayMutedFallback = false;
      mediaGeneration += 1;
      session = { ...session, playing: true };
    } else {
      error = false;
      sendCommand("ready", null);
    }
  }

  let reportedPlaying = false;
  function requestPlay(el: HTMLVideoElement, allowMutedRetry = true): void {
    const reqGen = ++playGen;
    const current = () => reqGen === playGen && isCurrentVideo(el) && session?.playing;
    el.muted = Boolean(session?.muted) || volume === 0 || autoplayMutedFallback;
    const failed = () => {
      if (!current() || !session) return;
      playing = false;
      reportedPlaying = false;
      autoplayMutedFallback = false;
      session = { ...session, playing: false };
      sendCommand("pause", Number.isFinite(el.currentTime) ? el.currentTime : position);
    };
    el.play().catch((err) => {
      if (!current()) return;
      if (allowMutedRetry && !el.muted && err?.name === "NotAllowedError") {
        autoplayMutedFallback = true;
        el.muted = true;
        void el.play().catch(failed);
      } else {
        failed();
      }
    });
  }

  const total = $derived(duration || session?.durationSec || 0);
  const progress = $derived(total > 0 ? Math.min(1, position / total) : 0);
  const safeSrc = $derived(isSafeMediaUrl(session?.src) ? session!.src : null);
  const needsUnmute = $derived(playing && autoplayMutedFallback && !session?.muted);
  const isMuted = $derived(Boolean(session?.muted) || volume === 0 || autoplayMutedFallback);
  const effectiveVolume = $derived(isMuted ? 0 : volume);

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

  function isCurrentVideo(el: Element): boolean {
    return !destroyed && !error && video === el && video.dataset.generation === String(mediaGeneration);
  }

  function videoLifecycle(el: HTMLVideoElement) {
    return {
      destroy() {
        el.pause();
        el.removeAttribute("src");
        el.load();
      },
    };
  }

  function applySession(next: RoundWindowSession): void {
    if (!next || typeof next !== "object" || !isSafeMediaUrl(next.src)) {
      playGen += 1;
      lastSentMediaKey = "";
      error = true;
      playing = false;
      video?.pause();
      sendCommand("error", null, next ?? session);
      return;
    }

    const mediaKey = JSON.stringify([next.slot, next.sessionId, next.peerId, next.messageId, next.src]);
    const sameMedia = mediaKey === lastSentMediaKey;
    lastSentMediaKey = mediaKey;

    if (!sameMedia) {
      playGen += 1;
      mediaGeneration += 1;
      playing = false;
      reportedPlaying = false;
      volumeHud = null;
      lastProgressSentAt = 0;
      autoplayMutedFallback = false;
      lastAppliedPositionSec = null;
      video?.pause();
    }

    session = next;
    error = false;
    volume = clampVolume(next.volume);
    if (volume > 0) lastNonZeroVolume = volume;
    duration = next.durationSec > 0 ? next.durationSec : sameMedia ? duration : 0;
    if (!sameMedia) {
      position = Number.isFinite(next.positionSec) && next.positionSec >= 0 ? next.positionSec : 0;
      // Wait for the keyed <video> element to mount for the new media instead of playing the old one.
      return;
    }

    const el = video;
    // Multiple IPC updates can arrive before Svelte replaces the old video.
    if (!el || !isCurrentVideo(el)) return;

    el.volume = volume;
    el.muted = Boolean(next.muted) || volume === 0;
    el.playbackRate =
      Number.isFinite(next.playbackRate) && next.playbackRate > 0 ? next.playbackRate : 1;

    const explicitPosChange =
      lastAppliedPositionSec === null || Math.abs(next.positionSec - lastAppliedPositionSec) > 0.01;
    if (
      Number.isFinite(next.positionSec) &&
      next.positionSec >= 0 &&
      ((explicitPosChange && Math.abs(el.currentTime - next.positionSec) > 0.04) ||
        Math.abs(el.currentTime - next.positionSec) > 0.75)
    ) {
      el.currentTime = next.positionSec;
      position = next.positionSec;
      lastAppliedPositionSec = next.positionSec;
    } else if (Number.isFinite(next.positionSec) && next.positionSec >= 0) {
      lastAppliedPositionSec = next.positionSec;
    }

    if (next.playing) {
      requestPlay(el);
    } else {
      playGen += 1;
      reportedPlaying = false;
      el.pause();
    }
  }

  function togglePlay(event?: MouseEvent): void {
    event?.stopPropagation();
    const el = video;
    if (!el || !session || !safeSrc || !isCurrentVideo(el)) return;
    if (el.paused) {
      autoplayMutedFallback = false;
      el.volume = volume;
      session = { ...session, playing: true };
      requestPlay(el, false);
    } else if (autoplayMutedFallback && el.muted && !session?.muted) {
      autoplayMutedFallback = false;
      if (volume === 0) volume = 0.5;
      el.volume = volume;
      el.muted = false;
    } else {
      playGen += 1;
      reportedPlaying = false;
      session = { ...session, playing: false };
      el.pause();
      sendCommand("pause", Number.isFinite(el.currentTime) ? el.currentTime : position);
    }
  }

  function returnToChat(event: MouseEvent): void {
    event.stopPropagation();
    const current = video && Number.isFinite(video.currentTime) ? video.currentTime : position;
    // Navigation can take time or fail. Let confirmed playback continue until
    // the controller closes this window, but cancel a pending autoplay retry.
    playGen += 1;
    if (!playing && session) {
      reportedPlaying = false;
      session = { ...session, playing: false };
      video?.pause();
    }
    sendCommand("return", current);
  }

  function closeFloating(event: MouseEvent): void {
    event.stopPropagation();
    const current = video && Number.isFinite(video.currentTime) ? video.currentTime : position;
    playGen += 1;
    if (session) session = { ...session, playing: false };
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
              if (!destroyed && !session && !error && initial) {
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
    if (volumeHudTimer !== null) {
      clearTimeout(volumeHudTimer);
      volumeHudTimer = null;
    }
  });
</script>

<div class="floating-round-root">
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    class="floating-round"
    class:playing
    class:has-error={error}
    data-tauri-drag-region
    role="region"
    aria-label={session?.title || "Видеосообщение"}
    onwheel={onWheelVolume}
    onkeydown={onRootKeydown}
  >
    {#if safeSrc && !error}
      {#key mediaGeneration}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video
        bind:this={video}
        use:videoLifecycle
        data-generation={mediaGeneration}
        src={safeSrc}
        playsinline
        preload="metadata"
        data-tauri-drag-region
        onloadedmetadata={(e) => {
          if (!isCurrentVideo(e.currentTarget)) return;
          if (!video || !session) return;
          duration = video.duration || session.durationSec || 0;
          const nextVol = clampVolume(session.volume);
          volume = nextVol;
          video.volume = nextVol;
          video.muted = Boolean(session.muted) || nextVol === 0;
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
            requestPlay(video);
          }
        }}
        ontimeupdate={(e) => {
          if (!isCurrentVideo(e.currentTarget)) return;
          if (!video) return;
          position = video.currentTime;
          const now = Date.now();
          if (now - lastProgressSentAt >= PROGRESS_THROTTLE_MS) {
            lastProgressSentAt = now;
            sendCommand("progress", position);
          }
        }}
        onplaying={(e) => {
          const el = e.currentTarget;
          if (!isCurrentVideo(el)) return;
          if (!session?.playing) return el.pause();
          if (el.paused) return;
          playing = true;
          if (!reportedPlaying) {
            reportedPlaying = true;
            sendCommand("play", Number.isFinite(el.currentTime) ? el.currentTime : position);
          }
        }}
        onpause={(e) => {
          const el = e.currentTarget;
          if (!isCurrentVideo(el) || !el.paused) return;
          playing = false;
          // Native playback can stop without a button click. Avoid echoing
          // pauses already requested by this window or by the controller.
          if (!session?.playing || el.ended) return;
          playGen += 1;
          reportedPlaying = false;
          session = { ...session, playing: false };
          sendCommand("pause", Number.isFinite(el.currentTime) ? el.currentTime : position);
        }}
        onended={(e) => {
          if (!isCurrentVideo(e.currentTarget)) return;
          playing = false;
          playGen += 1;
          position = 0;
          reportedPlaying = false;
          if (session) session = { ...session, playing: false };
          if (video) video.currentTime = 0;
          sendCommand("ended", 0);
        }}
        onerror={(e) => {
          if (!isCurrentVideo(e.currentTarget)) return;
          playGen += 1;
          error = true;
          playing = false;
          sendCommand("error", null);
        }}
      ></video>
      {/key}
    {:else if error}
      <div class="empty-state" data-tauri-drag-region role="alert">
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
      <div class="controls-row">
        <button
          type="button"
          class="ctrl-btn ui-hit-target"
          aria-label="Вернуться в чат"
          title="Вернуться в чат"
          onclick={returnToChat}
        >
          <Icon name="back" size={16} tone="solid" />
        </button>

        {#if error}
          <button
            type="button"
            class="ctrl-btn primary ui-hit-target"
            aria-label="Повторить воспроизведение"
            title="Повторить"
            disabled={!session}
            onclick={retryPlayback}
          >
            <Icon name="refresh" size={16} tone="solid" />
          </button>
        {:else}
          <button
            type="button"
            class="ctrl-btn primary ui-hit-target"
            aria-label={needsUnmute ? "Включить звук" : playing ? "Пауза" : "Воспроизвести"}
            title={needsUnmute ? "Включить звук" : playing ? "Пауза" : "Воспроизвести"}
            disabled={!safeSrc}
            onclick={togglePlay}
          >
            {#if needsUnmute}
              <Icon name="volume" size={16} tone="solid" />
            {:else if playing}
              <Icon name="pause" size={16} tone="solid" />
            {:else}
              <Icon name="play" size={16} tone="solid" />
            {/if}
          </button>
        {/if}

        <button
          type="button"
          class="ctrl-btn ui-hit-target"
          aria-label="Закрыть"
          title="Закрыть"
          onclick={closeFloating}
        >
          <Icon name="close" size={16} tone="solid" />
        </button>
      </div>

      {#if safeSrc && !error}
        <div class="volume-bar">
          <button
            type="button"
            class="ctrl-btn vol-btn ui-hit-target"
            aria-label={isMuted ? "Включить звук" : "Выключить звук"}
            aria-pressed={isMuted}
            title={isMuted ? "Включить звук (M)" : `Выключить звук (${Math.round(effectiveVolume * 100)}%, M)`}
            onfocus={() => showVolumeHud(effectiveVolume)}
            onclick={toggleMute}
          >
            <Icon name={isMuted ? "mute" : "volume"} size={14} tone="solid" />
          </button>
          <input
            type="range"
            class="os-range vol-range"
            min="0"
            max="1"
            step="0.05"
            value={effectiveVolume}
            aria-label="Громкость"
            aria-valuetext={`${Math.round(effectiveVolume * 100)}%`}
            use:rangeFill={[effectiveVolume, 1]}
            onfocus={() => showVolumeHud(effectiveVolume)}
            onclick={(e) => e.stopPropagation()}
            oninput={(e) => applyVolume(e.currentTarget.valueAsNumber, true)}
          />
        </div>
      {/if}
    </div>

    {#if volumeHud !== null && !error}
      <span class="vol-pill" role="status" aria-live="polite">{volumeHud}%</span>
    {/if}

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
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    background: radial-gradient(circle, rgb(0 0 0 / 0.36) 0%, rgb(0 0 0 / 0.16) 72%);
    opacity: 0;
    transition: opacity 0.16s ease;
    pointer-events: none;
    z-index: 4;
  }

  .controls-row {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    pointer-events: none;
  }

  .volume-bar {
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: 6px;
    width: min(132px, 64%);
    padding: 2px 8px 2px 3px;
    border-radius: 9999px;
    background: rgb(14 20 30 / 0.72);
    border: 1px solid rgb(255 255 255 / 0.2);
    box-shadow: 0 4px 12px rgb(0 0 0 / 0.24);
  }

  .vol-btn {
    width: 24px;
    height: 24px;
    flex: none;
    border: none;
    background: transparent;
    box-shadow: none;
  }

  .vol-range {
    flex: 1;
    min-width: 0;
    --range-thumb: 12px;
    --range-rest: rgb(255 255 255 / 28%);
    height: 22px;
  }

  .vol-range::-webkit-slider-runnable-track {
    height: 4px;
  }

  .vol-range::-webkit-slider-thumb {
    height: 12px;
    margin-top: -4px;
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
    -webkit-backdrop-filter: blur(12px) saturate(1.5);
    backdrop-filter: blur(12px) saturate(1.5);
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

  .vol-pill {
    position: absolute;
    left: 50%;
    top: 10px;
    transform: translateX(-50%);
    padding: 2px 8px;
    border-radius: 9999px;
    background: rgb(10 16 24 / 0.78);
    box-shadow: inset 0 0 0 0.5px rgb(255 255 255 / 22%);
    color: #fff;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1.3;
    pointer-events: none;
    z-index: 4;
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
    -webkit-backdrop-filter: none !important;
    backdrop-filter: none !important;
    background: rgb(18 25 36 / 0.9);
  }

  @media (prefers-reduced-transparency: reduce) {
    .ctrl-btn {
      -webkit-backdrop-filter: none !important;
      backdrop-filter: none !important;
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
