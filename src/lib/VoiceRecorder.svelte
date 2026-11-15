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
  /** The mime the recorder settled on, remembered for the final Blob. */
  let type = "audio/webm";
  /** Set by «Отправить»: the blob is handed over once `onstop` fired. */
  let pending = false;
  /** Guards against a double click sending the note twice. */
  let sent = false;

  let recording = $state(true);
  let seconds = $state(0);
  /** 0..1, the current loudness, for the pulsing icon. */
  let level = $state(0);
  let error = $state("");

  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let audio: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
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
  }

  function releaseStream() {
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
  }

  function teardown() {
    stopPulse();
    // A cancelled panel must not fire its handlers on a dead component.
    if (recorder && recorder.state !== "inactive") {
      recorder.onstop = null;
      recorder.ondataavailable = null;
      recorder.stop();
    }
    recorder = null;
    releaseStream();
    clearInterval(timer);
  }

  /** Stops the recording, leaving the ready-to-send state behind. */
  function stop() {
    if (!recorder || !recording) return;
    // Requesting data first flushes the tail a plain stop would miss.
    recorder.requestData();
    recorder.stop();
  }

  /** «Отправить»: stops first if still recording, then hands over the blob. */
  function submit() {
    if (sent) return;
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
      // A refused permission is the one failure the user can fix themselves.
      error =
        err instanceof DOMException && err.name === "NotAllowedError"
          ? "Доступ к микрофону запрещён."
          : "Микрофон недоступен.";
      return;
    }
    // Chrome's WebM holds opus, which Telegram's own clients record too.
    type = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : "audio/webm";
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
    recorder.start(1000);

    audio = new AudioContext();
    const node = audio.createAnalyser();
    audio.createMediaStreamSource(stream).connect(node);
    analyser = node;
    const data = new Uint8Array(node.fftSize);
    const pulse = () => {
      node.getByteTimeDomainData(data);
      // RMS of the signal (its 0..255 bytes centered at 128) as 0..1.
      let sum = 0;
      for (const byte of data) {
        const centered = byte - 128;
        sum += centered * centered;
      }
      level = Math.min(1, Math.sqrt(sum / data.length) / 64);
      frame = requestAnimationFrame(pulse);
    };
    frame = requestAnimationFrame(pulse);

    const began = Date.now();
    timer = window.setInterval(() => {
      seconds = Math.floor((Date.now() - began) / 1000);
      if (seconds >= MAX_SECONDS) stop();
    }, 250);
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.stopPropagation();
      oncancel();
    }
  }

  $effect(() => () => teardown());

  start();
</script>

<svelte:window {onkeydown} />

<div class="recorder" role="group" aria-label="Запись голосового сообщения">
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
    <span class="spacer"></span>
    <button class="ghost" onclick={oncancel}>Отмена</button>
    <button class="primary" onclick={submit}>Отправить</button>
  {/if}
</div>

<style>
  .recorder {
    flex: none;
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 56px;
    /* Lines up with the footer it replaces. */
    padding: 8px max(12px, calc((100% - 820px) / 2 + 16px));
    border-top: 1px solid var(--border);
    background: var(--bg-raised);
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
    color: #fff;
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

  .spacer {
    flex: 1;
  }

  .ghost {
    background: transparent;
    border-color: var(--border);
    color: var(--text);
    font-weight: 400;
  }

  .primary {
    background: var(--accent);
    color: var(--accent-text);
  }

  .error {
    margin: 0;
    color: var(--danger);
    font-size: 14px;
  }
</style>
