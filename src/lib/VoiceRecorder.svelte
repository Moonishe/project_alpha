<script lang="ts">
  import { formatDuration } from "./ipc";

  /**
   * The voice-note panel that replaces the chat footer while recording.
   * Records webm/opus with `MediaRecorder`, pulses with the microphone's
   * live level (`AnalyserNode`), and at 10:00 stops by itself into a
   * ready-to-send state — Telegram's own limit for one note.
   */
  let {
    onsend,
    oncancel,
  }: {
    /** The user wants the accumulated recording sent. */
    onsend: (blob: Blob) => void;
    oncancel: () => void;
  } = $props();

  /** Telegram cuts a voice note at 10 minutes; stop there on our own. */
  const MAX_SECONDS = 10 * 60;
  const WAVE_BARS = 24;
  const RESTING_BARS = Array.from({ length: WAVE_BARS }, () => 0.18);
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
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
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
      const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4;codecs=mp4a.40.2", "audio/mp4"];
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
      if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        audio = new AudioContext();
        const node = audio.createAnalyser();
        audio.createMediaStreamSource(stream).connect(node);
        analyser = node;
        const data = new Uint8Array(node.fftSize);
        const freq =
          typeof node.getByteFrequencyData === "function"
            ? new Uint8Array(node.frequencyBinCount)
            : null;
        const pulse = () => {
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
              next[i] = Math.max(0.16, Math.min(1, peak / 220));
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
              next[i] = Math.max(0.16, Math.min(1, peak / 64));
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
>
  {#if error}
    <p class="error" role="alert">{error}</p>
    <span class="spacer"></span>
    <button class="ghost" onclick={oncancel}>Закрыть</button>
  {:else}
    <span class="mic" style:transform="scale({1 + level * 0.45})">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path
          fill="currentColor"
          d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V22h2v-3.08A7 7 0 0 0 19 12h-2z"
        />
      </svg>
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
    <button class="ghost" onclick={oncancel}>Отмена</button>
    <button class="primary" disabled={sent || (recording && !ready)} onclick={submit}>Отправить</button>
  {/if}
</div>

<style>
  .recorder {
    flex: none;
    width: 100%;
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 56px;
    padding: 8px 14px;
    border-radius: 24px;
    background: var(--bg-raised);
  }

  .recorder.glass-surface {
    background: var(--glass-bg);
  }

  .mic {
    flex: none;
    width: 40px;
    height: 40px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--danger);
    color: var(--danger-text);
    transition: transform 80ms ease-out;
  }

  .time {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
  }

  .dot {
    flex: none;
    width: 9px;
    height: 9px;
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
    min-width: 48px;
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
    height: 24px;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--accent) 72%, var(--text-dim));
    transform-origin: center;
    transition: transform 60ms linear;
  }

  .spacer {
    flex: 1;
  }

  .ghost {
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    border-color: var(--contour-edge, var(--border));
    color: var(--text);
    font-weight: 400;
  }

  .primary {
    border-radius: var(--radius-pill, 9999px);
    background: var(--accent);
    color: var(--accent-text);
  }

  .error {
    margin: 0;
    color: var(--danger);
    font-size: 14px;
  }

  @media (prefers-reduced-motion: reduce) {
    .mic {
      transition: none;
    }

    .dot {
      animation: none;
    }

    .wave-bar {
      transition: none;
    }
  }
</style>
