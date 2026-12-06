<script lang="ts">
  import { api, formatDuration } from "./ipc";
  import { liquidGlass, squish } from "./liquidGlass";
  import Icon from "./Icon.svelte";

  /**
   * The voice-note panel that replaces the chat footer while recording.
   * Records webm/opus with `MediaRecorder`, pulses with the microphone's
   * live level (`AnalyserNode`), and at 10:00 stops by itself into a
   * ready-to-send state — Telegram's own limit for one note.
   */
  let {
    onsend,
    oncancel,
    noiseSuppression = true,
    echoCancellation = true,
    autoGainControl = true,
  }: {
    /** The user wants the accumulated recording sent. */
    onsend: (blob: Blob) => void;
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
  /** Set by «Отправить»: the blob is handed over once `onstop` fired. */
  let pending = false;
  /** Guards against a double click sending the note twice. */
  let sent = $state(false);

  let recording = $state(true);
  let seconds = $state(0);
  /** 0..1, the current loudness, for the pulsing icon. */
  let level = $state(0);
  let bars = $state<number[]>(RESTING_BARS);
  let error = $state("");

  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let audio: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let disposed = false;
  let ready = $state(false);
  let frame = 0;
  let timer = 0;
  const chunks: Blob[] = [];

  function stopPulse() {
    cancelAnimationFrame(frame);
    // AnalyserNode keeps the input alive; drop it so the mic light goes out.
    analyser?.disconnect();
    audio?.close().catch(() => {});
    analyser = null;
    audio = null;
    level = 0;
    bars = RESTING_BARS;
  }

  function releaseStream() {
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
  }

  /** Releases the microphone and timers. Does NOT mark the panel disposed:
   * the 10-minute auto-stop lands here too, and its ready-to-send state must
   * keep working. Only unmount (or a fatal start error) sets `disposed`. */
  function teardown() {
    stopPulse();
    if (recorder) {
      // Detach even when a stop is already in flight: its queued onstop must
      // not reach a cancelled/unmounted panel (a send after unmount).
      recorder.onstop = null;
      recorder.ondataavailable = null;
      if (recorder.state !== "inactive") recorder.stop();
    }
    recorder = null;
    releaseStream();
    clearInterval(timer);
  }

  /** Stops the recording, leaving the ready-to-send state behind. */
  function stop() {
    // `recording` only flips in onstop, which lags behind stop(): the 10-minute
    // tick can land in that window after a submit already stopped the recorder.
    // requestData/stop on an inactive recorder throw InvalidStateError.
    if (!recorder || !recording || recorder.state === "inactive") return;
    // Requesting data first flushes the tail a plain stop would miss.
    recorder.requestData();
    recorder.stop();
  }

  /** «Отправить»: stops first if still recording, then hands over the blob. */
  function submit() {
    if (sent || disposed || (recording && !ready)) return;
    sent = true;
    if (recording) {
      pending = true;
      stop();
    } else {
      onsend(new Blob(chunks, { type }));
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
        teardown();
        if (pending) onsend(new Blob(chunks, { type }));
      };
      // An encoder failure mid-recording is fatal: surface it like a start
      // error instead of pulsing forever against a dead recorder.
      recorder.onerror = () => {
        error = "Запись голосового прервана.";
        disposed = true;
        teardown();
      };
      recorder.start(1000);
      ready = true;

      // The track ends when the mic is unplugged or the OS revokes it: stop
      // gracefully so everything recorded so far stays sendable.
      for (const track of stream.getTracks()) {
        track.onended = () => stop();
      }

      // Reduced motion: the mic's pulse is an inline transform, which no CSS
      // transition guard can stop — skip the analyser loop entirely and keep
      // the icon at rest. The recording itself is unaffected.
      if (
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
        document.documentElement.dataset.eco !== "true"
      ) {
        audio = new AudioContext();
        const node = audio.createAnalyser();
        node.fftSize = 256;
        audio.createMediaStreamSource(stream).connect(node);
        analyser = node;
        const data = new Uint8Array(node.fftSize);
        const freq =
          typeof node.getByteFrequencyData === "function"
            ? new Uint8Array(node.frequencyBinCount)
            : null;
        let lastPulseMs = 0;
        const pulse = () => {
          const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
          if (lastPulseMs !== 0 && nowMs - lastPulseMs < 45) {
            frame = requestAnimationFrame(pulse);
            return;
          }
          lastPulseMs = nowMs;
          node.getByteTimeDomainData(data);
          // RMS of the signal (its 0..255 bytes centered at 128) as 0..1.
          let sum = 0;
          for (const byte of data) {
            const centered = byte - 128;
            sum += centered * centered;
          }
          level = Math.min(1, Math.sqrt(sum / data.length) / 64);
          if (freq) {
            node.getByteFrequencyData(freq);
            const usable = Math.max(WAVE_BARS, Math.floor(freq.length * 0.25));
            const step = Math.max(1, Math.floor(usable / WAVE_BARS));
            const next = new Array<number>(WAVE_BARS);
            for (let i = 0; i < WAVE_BARS; i++) {
              let peak = 0;
              const start = i * step;
              const end = Math.min(freq.length, start + step);
              for (let j = start; j < end; j++) {
                if (freq[j] > peak) peak = freq[j];
              }
              const floor = 0.24 + 0.12 * Math.abs(Math.sin(nowMs * 0.005 + i * 0.55));
              next[i] = Math.max(floor, Math.min(1, peak / 200));
            }
            bars = next;
          } else {
            const step = Math.max(1, Math.floor(data.length / WAVE_BARS));
            const next = new Array<number>(WAVE_BARS);
            for (let i = 0; i < WAVE_BARS; i++) {
              let peak = 0;
              const start = i * step;
              const end = Math.min(data.length, start + step);
              for (let j = start; j < end; j++) {
                const amp = Math.abs(data[j] - 128);
                if (amp > peak) peak = amp;
              }
              const floor = 0.24 + 0.12 * Math.abs(Math.sin(nowMs * 0.005 + i * 0.55));
              next[i] = Math.max(floor, Math.min(1, peak / 60));
            }
            bars = next;
          }
          frame = requestAnimationFrame(pulse);
        };
        frame = requestAnimationFrame(pulse);
      }

      const began = Date.now();
      timer = window.setInterval(() => {
        seconds = Math.floor((Date.now() - began) / 1000);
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
    if (event.key === "Escape") {
      event.stopPropagation();
      oncancel();
    }
  }

  $effect(() => () => {
    disposed = true;
    teardown();
  });

  start();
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
    <button class="ghost" use:squish={{ scale: 0.94 }} onclick={oncancel}>Закрыть</button>
  {:else}
    <span class="mic" class:active={recording} style:transform="scale({1 + level * 0.45})">
      <Icon name="mic" size={18} tone="solid" />
    </span>
    <span class="time">{formatDuration(seconds)}</span>
    {#if recording}
      <span class="dot" aria-hidden="true"></span>
    {/if}
    <div class="wave" aria-hidden="true">
      {#each bars as bar, i (i)}
        <span class="wave-bar" style:transform="scaleY({bar.toFixed(3)})"></span>
      {/each}
    </div>
    <button class="ghost" use:squish={{ scale: 0.94 }} onclick={oncancel}>Отмена</button>
    <button
      class="primary"
      use:squish={{ scale: 0.94 }}
      disabled={sent || (recording && !ready)}
      onclick={submit}
    >Отправить</button>
  {/if}
</div>

<style>
  .recorder {
    flex: none;
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 54px;
    padding: 8px 12px;
    border-radius: var(--radius-capsule, 26px);
    background: var(--bg-raised);
    animation: recorder-in 240ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .recorder.glass-surface {
    background: rgb(var(--glass-rgb, 16 22 34) / var(--glass-surface-alpha, 0.44));
  }

  :global(:root[data-theme="light"]) .recorder.glass-surface {
    background: rgb(var(--glass-rgb, 255 255 255) / var(--glass-surface-alpha, 0.78));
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
    background: var(--danger);
    color: var(--danger-text);
    transition: transform 80ms ease-out;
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

  .spacer {
    flex: 1;
  }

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

  :global(:root[data-eco="true"]) .recorder,
  :global(:root[data-eco="true"]) .mic.active::after,
  :global(:root[data-eco="true"]) .dot {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .recorder,
    .mic.active::after {
      animation: none;
    }

    .mic {
      transition: none;
    }

    .dot {
      animation: none;
    }

    .wave-bar,
    .ghost,
    .primary {
      transition: none;
    }
  }
</style>
