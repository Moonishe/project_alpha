<script lang="ts">
  import { onMount } from "svelte";
  import { api, formatDuration } from "./ipc";
  import { liquidGlass, squish } from "./liquidGlass";
  import Icon from "./Icon.svelte";
  import { mediaKeyBlocked } from "./mediaOverlay";
  import { rangeFill } from "./rangeFill";

  /**
   * The voice-note panel that replaces the chat footer while recording.
   * Records webm/opus with `MediaRecorder`, pulses with the microphone's
   * live level (`AnalyserNode`), and at 10:00 stops by itself into a
   * ready-to-send state — Telegram's own limit for one note.
   */
  let {
    onsend,
    ondictate,
    oncancel,
    noiseSuppression = true,
    echoCancellation = true,
    autoGainControl = true,
  }: {
    /** The user wants the accumulated recording sent. */
    onsend: (blob: Blob) => void;
    /** Optional cloud Groq speech-to-text dictation callback (inserts into draft). */
    ondictate?: (blob: Blob) => void;
    oncancel: () => void;
    noiseSuppression?: boolean;
    echoCancellation?: boolean;
    autoGainControl?: boolean;
  } = $props();

  /** Telegram cuts a voice note at 10 minutes; stop there on our own. */
  const MAX_SECONDS = 10 * 60;
  const WAVE_BARS = 28;
  const RESTING_BARS = Array.from(
    { length: WAVE_BARS },
    (_, i) => 0.28 + 0.16 * Math.abs(Math.sin(i * 0.65 + 0.4)),
  );
  /** The mime the recorder settled on, remembered for the final Blob. */
  let type = "audio/webm";
  /** Set by «Отправить» / «Текст»: the blob is handed over once `onstop` fired. */
  let pending: "send" | "dictate" | null = null;
  /** Guards against a double click sending the note twice. */
  let sent = $state(false);

  let recording = $state(true);
  let paused = $state(false);
  let seconds = $state(0);
  let elapsedMs = 0;
  let segmentBeganAt = 0;
  /** 0..1, the current loudness, for the pulsing icon. */
  let level = $state(0);
  // The meter has a fixed number of bars. Update their heights in place so
  // unchanged bars keep their styles without reconciling a new array.
  const bars = $state(RESTING_BARS.slice());
  let error = $state("");

  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let audio: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let disposed = false;
  let ready = $state(false);
  const micState = $derived(!ready ? "waiting" : recording ? paused ? "paused" : "recording" : "ready");
  let frame = 0;
  let timer = 0;
  const chunks: Blob[] = [];
  let reviewBlob: Blob | null = null;
  let reviewUrl = $state<string | null>(null);
  let reviewAudio = $state<HTMLAudioElement>();
  let reviewPlaying = $state(false);
  let reviewPosition = $state(0);
  let reviewDuration = $state(0);
  let reviewError = $state("");
  const effectiveReviewDuration = $derived(reviewDuration > 0 ? reviewDuration : seconds);

  function releaseReviewAudio() {
    if (reviewAudio) {
      try { reviewAudio.pause(); } catch { /* ignore */ }
      reviewAudio.removeAttribute("src");
      try { reviewAudio.load(); } catch { /* ignore */ }
    }
    if (reviewUrl?.startsWith("blob:")) {
      URL.revokeObjectURL(reviewUrl);
    }
    reviewUrl = null;
    reviewBlob = null;
    reviewPlaying = false;
    reviewPosition = 0;
    reviewDuration = 0;
    reviewError = "";
  }

  function toggleReviewPlayback() {
    if (!reviewAudio || !reviewUrl) return;
    reviewError = "";
    if (reviewAudio.paused) {
      void reviewAudio.play().catch(() => {
        reviewPlaying = false;
        reviewError = "Не удалось прослушать запись";
      });
    } else {
      reviewAudio.pause();
    }
  }

  function seekReview(nextSec: number) {
    if (!Number.isFinite(nextSec)) return;
    const clamped = Math.max(0, nextSec);
    reviewPosition = clamped;
    if (reviewAudio) {
      reviewAudio.currentTime = clamped;
    }
  }

  function stopPulse() {
    cancelAnimationFrame(frame);
    // AnalyserNode keeps the input alive; drop it so the mic light goes out.
    try { analyser?.disconnect(); } catch { /* The graph may already be detached. */ }
    try { void audio?.close().catch(() => {}); } catch { /* Device was lost. */ }
    analyser = null;
    audio = null;
    level = 0;
    for (let i = 0; i < WAVE_BARS; i++) bars[i] = RESTING_BARS[i];
  }

  function releaseStream() {
    const tracks = stream?.getTracks() ?? [];
    stream = null;
    for (const track of tracks) {
      track.onended = null;
      try { track.stop(); } catch { /* Continue releasing other tracks. */ }
    }
  }

  /** Releases the microphone and timers. Does NOT mark the panel disposed:
   * the 10-minute auto-stop lands here too, and its ready-to-send state must
   * keep working. Only unmount (or a fatal start error) sets `disposed`. */
  function teardown() {
    clearInterval(timer);
    stopPulse();
    if (recorder) {
      // Detach even when a stop is already in flight: its queued onstop must
      // not reach a cancelled/unmounted panel (a send after unmount).
      recorder.onstop = null;
      recorder.ondataavailable = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch { /* Even a failed encoder must release the microphone below. */ }
    }
    recorder = null;
    releaseStream();
  }

  function cancel() {
    disposed = true;
    pending = null;
    teardown();
    releaseReviewAudio();
    chunks.length = 0;
    oncancel();
  }

  function recordingFailed() {
    pending = null;
    sent = false;
    recording = false;
    paused = false;
    error = "Запись голосового прервана.";
    disposed = true;
    teardown();
    releaseReviewAudio();
    chunks.length = 0;
  }

  /** Stops the recording, leaving the ready-to-send state behind. */
  function stop() {
    // `recording` only flips in onstop, which lags behind stop(): the 10-minute
    // tick can land in that window after a submit already stopped the recorder.
    // requestData/stop on an inactive recorder throw InvalidStateError.
    if (!recorder || !recording || recorder.state === "inactive") return;
    // Requesting data first flushes the tail a plain stop would miss.
    try {
      recorder.requestData();
    } catch {
      /* recorder may transition mid-flush */
    }
    try {
      recorder.stop();
    } catch {
      recordingFailed();
    }
  }

  function pauseRecording() {
    if (!recorder || !recording || paused || recorder.state !== "recording") return;
    try {
      recorder.pause();
      elapsedMs += Math.max(0, performance.now() - segmentBeganAt);
      seconds = Math.floor(elapsedMs / 1000);
      paused = true;
    } catch {
      recordingFailed();
    }
  }

  function resumeRecording() {
    if (!recorder || !recording || !paused || recorder.state !== "paused") return;
    try {
      recorder.resume();
      segmentBeganAt = performance.now();
      paused = false;
    } catch {
      recordingFailed();
    }
  }

  /** «Отправить»: stops first if still recording, then hands over the blob. */
  function submit() {
    if (sent || disposed || (recording && !ready)) return;
    sent = true;
    if (recording) {
      pending = "send";
      stop();
    } else {
      const blob = reviewBlob ?? new Blob(chunks, { type });
      releaseReviewAudio();
      onsend(blob);
    }
  }

  /** «Текст»: stops recording and hands over the blob for cloud Groq dictation. */
  function dictate() {
    if (!ondictate || sent || disposed || (recording && !ready)) return;
    sent = true;
    if (recording) {
      pending = "dictate";
      stop();
    } else {
      const blob = reviewBlob ?? new Blob(chunks, { type });
      releaseReviewAudio();
      ondictate(blob);
    }
  }

  async function start() {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation,
          noiseSuppression,
          autoGainControl,
          channelCount: 1,
        },
      });
    } catch (err) {
      if (disposed) return;
      // A refused permission is the one failure the user can fix themselves.
      error =
        err instanceof DOMException && err.name === "NotAllowedError"
          ? "Доступ к микрофону запрещён."
          : "Микрофон недоступен.";
      return;
    }
    // The panel may have been closed while the permission prompt was open.
    // Stop the late stream immediately instead of starting a hidden recorder.
    if (disposed) {
      releaseStream();
      return;
    }
    try {
      let candidates: string[] = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/ogg;codecs=opus",
        "audio/ogg",
      ];
      try {
        const backendMimes = await api.supportedVoiceMimeTypes();
        if (Array.isArray(backendMimes) && backendMimes.length > 0) {
          candidates = backendMimes;
        }
      } catch {
        // Fallback keeps strictly WebM/OGG (never audio/mp4 without backend confirmation).
      }
      if (disposed) {
        releaseStream();
        return;
      }
      const supported = candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate));
      if (!supported) throw new DOMException("No supported recording format", "NotSupportedError");
      type = supported;
      recorder = new MediaRecorder(stream, { mimeType: type });
      // Chunks are small (~4 KB/s); keeping them all costs kilobytes.
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onstop = () => {
        recording = false;
        paused = false;
        teardown();
        if (disposed) return;
        if (chunks.length === 0) {
          pending = null;
          error = "Запись пуста. Попробуйте ещё раз.";
          return;
        }
        if (pending === "send") onsend(new Blob(chunks, { type }));
        else if (pending === "dictate" && ondictate) ondictate(new Blob(chunks, { type }));
        else {
          releaseReviewAudio();
          reviewBlob = new Blob(chunks, { type });
          reviewDuration = seconds;
          reviewPosition = 0;
          if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
            reviewUrl = URL.createObjectURL(reviewBlob);
          }
        }
      };
      // An encoder failure mid-recording is fatal: surface it like a start
      // error instead of pulsing forever against a dead recorder.
      recorder.onerror = recordingFailed;
      recorder.start(1000);
      ready = true;

      // The track ends when the mic is unplugged or the OS revokes it: stop
      // gracefully so everything recorded so far stays sendable.
      for (const track of stream.getTracks()) {
        track.onended = () => stop();
      }

      // When motion is disabled, leave the recorder at rest and skip audio
      // analysis. The microphone still records the original stream.
      // Isolate optional level-meter setup so AudioContext errors never abort
      // an active MediaRecorder capture.
      try {
        if (
          !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
          document.documentElement.dataset.reducedMotion !== "true" &&
          document.documentElement.dataset.eco !== "true" &&
          document.documentElement.dataset.hq !== "false"
        ) {
          audio = new AudioContext();
          if (audio.state === "suspended") {
            void audio.resume().catch(() => {});
          }
          const node = audio.createAnalyser();
          node.fftSize = 256;
          audio.createMediaStreamSource(stream).connect(node);
          analyser = node;
          const data = new Uint8Array(node.fftSize);
          const freq =
            typeof node.getByteFrequencyData === "function"
              ? new Uint8Array(node.frequencyBinCount)
              : null;
          const samples = freq ?? data;
          const usable = freq ? Math.max(WAVE_BARS, Math.floor(freq.length * 0.25)) : data.length;
          const step = Math.max(1, Math.floor(usable / WAVE_BARS));
          const divisor = freq ? 200 : 60;
          let lastPulseMs = 0;
          const pulse = () => {
            const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (lastPulseMs !== 0 && nowMs - lastPulseMs < 45) {
              frame = requestAnimationFrame(pulse);
              return;
            }
            lastPulseMs = nowMs;
            if (paused) {
              level = 0;
              for (let i = 0; i < WAVE_BARS; i++) bars[i] = RESTING_BARS[i];
              frame = requestAnimationFrame(pulse);
              return;
            }
            node.getByteTimeDomainData(data);
            // RMS of the signal (its 0..255 bytes centered at 128) as 0..1.
            let sum = 0;
            for (const byte of data) {
              const centered = byte - 128;
              sum += centered * centered;
            }
            level = Math.min(1, Math.sqrt(sum / data.length) / 64);
            if (freq) node.getByteFrequencyData(freq);
            for (let i = 0; i < WAVE_BARS; i++) {
              let peak = 0;
              const start = i * step;
              const end = Math.min(samples.length, start + step);
              for (let j = start; j < end; j++) {
                const amp = freq ? samples[j] : Math.abs(samples[j] - 128);
                if (amp > peak) peak = amp;
              }
              // The decorative floor never exceeds 0.36.
              const height = Math.min(1, peak / divisor);
              bars[i] = height >= 0.36 ? height :
                Math.max(height, 0.24 + 0.12 * Math.abs(Math.sin(nowMs * 0.005 + i * 0.55)));
            }
            frame = requestAnimationFrame(pulse);
          };
          frame = requestAnimationFrame(pulse);
        }
      } catch {
        stopPulse();
      }

      segmentBeganAt = performance.now();
      timer = window.setInterval(() => {
        seconds = Math.floor((elapsedMs + (paused ? 0 : performance.now() - segmentBeganAt)) / 1000);
        if (seconds >= MAX_SECONDS) stop();
      }, 250);
    } catch {
      // Constructor/AudioContext failures must not leave a live microphone.
      error = "Запись голосового не поддерживается в этом WebView.";
      disposed = true;
      teardown();
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key !== "Escape" || mediaKeyBlocked(event)) return;
    event.stopImmediatePropagation();
    cancel();
  }

  onMount(() => {
    void start();
    return () => {
      disposed = true;
      pending = null;
      teardown();
      releaseReviewAudio();
    };
  });
</script>

<svelte:window {onkeydown} />

<div
  class="recorder glass-surface"
  role="group"
  aria-label="Запись голосового сообщения"
  use:liquidGlass={{ radius: 26, tier: "bar", chromatic: true }}
>
  {#if error}
    <p class="error" role="alert">{error}</p>
    <span class="spacer"></span>
    <button class="ghost recorder-action" use:squish={{ scale: 0.94 }} onclick={cancel}><Icon name="close" size={15} tone="solid" />Закрыть</button>
  {:else}
    <span
      class="mic"
      class:active={micState === "recording"}
      class:paused={micState === "paused"}
      data-state={micState}
      style:--mic-scale={micState === "recording" ? 1 + level * 0.24 : 1}
      role="img"
      aria-label={micState === "recording" ? "Идёт запись" : micState === "paused" ? "Запись приостановлена" : micState === "ready" ? "Запись готова" : "Запуск микрофона"}
    >
      <Icon name="mic" size={18} tone="solid" animate={false} />
    </span>
    <span class="time">{formatDuration(micState === "ready" && (reviewPlaying || reviewPosition > 0) ? reviewPosition : seconds)}</span>
    {#if micState === "recording"}
      <span class="dot" aria-hidden="true"></span>
    {/if}
    {#if micState === "ready"}
      <div class="review-player">
        <button
          type="button"
          class="ghost recorder-action review-toggle"
          use:squish={{ scale: 0.94 }}
          aria-label={reviewPlaying ? "Пауза" : "Прослушать запись"}
          title={reviewPlaying ? "Пауза" : "Прослушать запись"}
          disabled={!reviewUrl}
          onclick={toggleReviewPlayback}
        >
          <Icon name={reviewPlaying ? "pause" : "play"} size={15} tone="solid" filled />
        </button>
        <input
          type="range"
          class="os-range review-range"
          min="0"
          max={Math.max(0.1, effectiveReviewDuration)}
          step="0.05"
          value={reviewPosition}
          disabled={!reviewUrl}
          aria-label="Перемотка записи"
          aria-valuetext={`${formatDuration(reviewPosition)} из ${formatDuration(effectiveReviewDuration)}`}
          use:rangeFill={[reviewPosition, Math.max(0.1, effectiveReviewDuration)]}
          oninput={(e) => seekReview(e.currentTarget.valueAsNumber)}
        />
        {#if reviewError}
          <span class="review-error" role="status">{reviewError}</span>
        {/if}
        {#if reviewUrl}
          <!-- svelte-ignore a11y_media_has_caption -->
          <audio
            class="review-audio"
            bind:this={reviewAudio}
            src={reviewUrl}
            preload="metadata"
            onloadedmetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) reviewDuration = d;
            }}
            ontimeupdate={(e) => {
              reviewPosition = e.currentTarget.currentTime;
            }}
            onplay={() => {
              reviewPlaying = true;
              reviewError = "";
            }}
            onpause={() => {
              reviewPlaying = false;
            }}
            onended={() => {
              reviewPlaying = false;
              reviewPosition = 0;
              if (reviewAudio) reviewAudio.currentTime = 0;
            }}
            onerror={() => {
              reviewPlaying = false;
              reviewError = "Не удалось прослушать запись";
            }}
          ></audio>
        {/if}
      </div>
    {:else}
      <div class="wave" aria-hidden="true">
        {#each RESTING_BARS as _, i (i)}
          <span class="wave-bar" style:transform="scaleY({bars[i].toFixed(3)})"></span>
        {/each}
      </div>
    {/if}
    <span class="recorder-actions">
      <button type="button" class="ghost recorder-action" use:squish={{ scale: 0.94 }} onclick={cancel}><Icon name="close" size={15} tone="solid" />Отмена</button>
      {#if micState === "recording"}
        <button
          type="button"
          class="ghost recorder-action"
          use:squish={{ scale: 0.94 }}
          disabled={sent || !ready}
          aria-label="Остановить запись"
          title="Остановить запись и прослушать"
          onclick={stop}
        ><span class="stop-glyph" aria-hidden="true"></span>Стоп</button>
      {:else if micState === "paused"}
        <button type="button" class="ghost recorder-action" use:squish={{ scale: 0.94 }} aria-label="Продолжить запись" title="Продолжить запись" onclick={resumeRecording}>
          <Icon name="play" size={15} tone="solid" />Продолжить
        </button>
      {/if}
      {#if micState === "recording"}
        <button type="button" class="ghost recorder-action" use:squish={{ scale: 0.94 }} aria-label="Приостановить запись" title="Приостановить запись" onclick={pauseRecording}>
          <Icon name="pause" size={15} tone="solid" />Пауза
        </button>
      {/if}
      {#if ondictate}
        <button
          type="button"
          class="ghost recorder-action"
          use:squish={{ scale: 0.94 }}
          disabled={sent || (recording && !ready)}
          title="Распознать речь в текст (Groq Cloud)"
          onclick={dictate}
        ><Icon name="transcript" size={15} tone="solid" />Текст</button>
      {/if}
      <button
        type="button"
        class="primary recorder-action"
        use:squish={{ scale: 0.94 }}
        disabled={sent || (recording && !ready)}
        onclick={submit}
      ><Icon name="send" size={16} tone="solid" />Отправить</button>
    </span>
  {/if}
</div>

<style>
  .recorder {
    flex: none;
    width: 100%;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    min-height: 54px;
    padding: 8px 12px;
    border-radius: var(--radius-capsule, 26px);
    background: var(--bg-raised);
    animation: recorder-in 240ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .recorder.glass-surface {
    background-color: rgb(var(--glass-rgb, 18 23 33) / var(--glass-effective-alpha, 0.34));
  }

  :global(:root[data-theme="light"]) .recorder.glass-surface {
    background-color: rgb(var(--glass-rgb, 255 255 255) / var(--glass-effective-alpha, 0.50));
  }

  @keyframes recorder-in {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .mic {
    position: relative;
    flex: none;
    width: 34px;
    height: 34px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--bg-input);
    box-shadow: inset 0 0 0 1px var(--contour-edge);
    color: var(--text-dim);
    transform: scale(var(--mic-scale));
    transition: transform 80ms ease-out, background-color 180ms ease, color 180ms ease;
  }

  .mic.active {
    background: var(--danger);
    color: var(--danger-text);
  }

  .mic.paused { color: var(--text-dim); }

  .mic.active :global(.ox-icon) {
    transform-origin: var(--glyph-origin, center);
    animation: recorder-mic-on calc(var(--glyph-duration, 220ms) * var(--anim-speed-scale, 1)) ease-out;
  }
  @keyframes recorder-mic-on {
    from { transform: var(--glyph-enter, scale(.82)); opacity: var(--glyph-opacity, .7); }
    43% { transform: var(--glyph-accent, scale(1.09)); opacity: 1; }
    76% { transform: var(--glyph-settle, scale(.99)); opacity: 1; }
    to { transform: none; opacity: 1; }
  }

  .mic.active::after {
    content: "";
    position: absolute;
    inset: -3px;
    border-radius: 50%;
    border: 2px solid color-mix(in srgb, var(--danger) 65%, transparent);
    pointer-events: none;
    animation: mic-pulse 1.5s ease-out infinite;
  }

  @keyframes mic-pulse {
    0% {
      transform: scale(0.96);
      opacity: 0.85;
    }
    40% {
      transform: scale(1.13);
      opacity: 0.48;
    }
    76% {
      transform: scale(1.28);
      opacity: 0.15;
    }
    100% {
      transform: scale(1.36);
      opacity: 0;
    }
  }

  .time {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
  }

  .dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--danger);
    animation: blink 1.4s ease-in-out infinite;
  }

  @keyframes blink {
    50% {
      opacity: 0.25;
    }
  }

  .wave {
    flex: 1;
    min-width: 24px;
    height: 28px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    overflow: hidden;
  }

  .wave-bar {
    flex: 0 1 3px;
    width: 3px;
    height: 22px;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--accent) 82%, var(--text));
    transform-origin: center;
    transition: transform 70ms linear;
  }

  .review-player {
    flex: 1 1 120px;
    min-width: 96px;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .review-toggle {
    width: 32px;
    height: 32px;
    padding: 0;
    border-radius: 50%;
  }

  .review-range {
    flex: 1;
    min-width: 48px;
    --range-thumb: 14px;
    height: 26px;
  }

  .review-range::-webkit-slider-runnable-track {
    height: 4px;
  }

  .review-range::-webkit-slider-thumb {
    height: 14px;
    margin-top: -5px;
  }

  .review-audio {
    display: none;
  }

  .review-error {
    color: var(--danger);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    white-space: nowrap;
  }

  .stop-glyph {
    width: 9px;
    height: 9px;
    border-radius: 2px;
    background: var(--danger);
    flex: none;
  }

  .spacer {
    flex: 1;
  }

  .recorder-action {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    gap: 5px;
    white-space: nowrap;
  }

  .recorder-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
    gap: 6px;
    margin-inline-start: auto;
  }

  .recorder-action :global(.ox-icon) { transition: transform 160ms ease-out; }
  .recorder-action:where(.primary:not(:disabled):hover, .primary:focus-visible) :global(.ox-icon) { transform: translate(1px, -1px); }
  .recorder-action:where(.ghost:active) :global(.ox-icon) { transform: scale(.84); }

  .ghost {
    padding: 7px 14px;
    border-radius: var(--radius-pill, 9999px);
    background: color-mix(in srgb, var(--text) 7%, transparent);
    border: 1px solid color-mix(in srgb, var(--contour-edge) 85%, transparent);
    color: var(--text);
    font-weight: 500;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .ghost:hover {
    background: color-mix(in srgb, var(--text) 13%, transparent);
  }

  :global(:root[data-theme="light"]) .ghost {
    background: rgb(255 255 255 / 66%);
    border-color: color-mix(in srgb, var(--contour-edge) 92%, transparent);
    box-shadow: inset 0 1px 0 #ffffff;
  }

  :global(:root[data-theme="light"]) .ghost:hover:not(:disabled) {
    background: rgb(255 255 255 / 90%);
  }

  .primary {
    padding: 7px 16px;
    border-radius: var(--radius-pill, 9999px);
    background: var(--accent);
    color: var(--accent-text);
    transition: filter 140ms ease, opacity 140ms ease;
  }

  .primary:hover:not(:disabled) {
    filter: brightness(1.06);
  }

  .primary:disabled {
    opacity: 0.48;
    cursor: default;
    filter: saturate(0.45);
  }

  .error {
    margin: 0;
    color: var(--danger);
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
  }

  @media (max-width: 520px) {
    .recorder {
      gap: 6px;
      padding: 6px 8px;
    }

    .ghost,
    .primary {
      padding: 6px 10px;
      font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    }
  }

  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .recorder,
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .mic.active::after,
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .mic.active :global(.ox-icon),
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .dot {
    animation: none;
  }

  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .recorder-action :global(.ox-icon) { transition: none; transform: none; }
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .mic { transform: none; transition: none; }
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) :is(.wave-bar, .ghost, .primary) { transition: none; }

  @media (prefers-reduced-motion: reduce) {
    .recorder,
    .mic.active::after,
    .mic.active :global(.ox-icon) {
      animation: none;
    }

    .mic {
      transform: none;
      transition: none;
    }

    .dot {
      animation: none;
    }

    .recorder-action :global(.ox-icon) { transform: none; }

    .recorder-action :global(.ox-icon),
    .wave-bar,
    .ghost,
    .primary {
      transition: none;
    }
  }
</style>
