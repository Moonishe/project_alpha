export const NOTIFY_SOUND_PRESETS = ["default", "chime", "pop", "bell", "mute"] as const;
export type NotifySoundPreset = (typeof NOTIFY_SOUND_PRESETS)[number];

let lastPlayAt = -Infinity;
let activeCtx: AudioContext | null = null;
let activeTimer: ReturnType<typeof setTimeout> | null = null;

function closeActiveContext() {
  if (activeTimer !== null) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  const prev = activeCtx;
  activeCtx = null;
  if (prev) {
    void prev.close().catch(() => {});
  }
}

/**
 * Plays a short synthesized notification tone using Web Audio API (zero bundled
 * audio files, zero idle RAM). Throttled and guaranteed to close its AudioContext
 * even when WebView2 starts it in a suspended state.
 */
export function playCustomNotifySound(preset: NotifySoundPreset | string): void {
  if (!preset || preset === "default" || preset === "mute") return;
  if (typeof window === "undefined") return;
  const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
  if (nowMs - lastPlayAt < 250) return;
  lastPlayAt = nowMs;

  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return;

  closeActiveContext();
  try {
    const ctx = new Ctor();
    activeCtx = ctx;
    const cleanup = () => {
      if (activeCtx === ctx) {
        if (activeTimer !== null) {
          clearTimeout(activeTimer);
          activeTimer = null;
        }
        activeCtx = null;
      }
      void ctx.close().catch(() => {});
    };

    // Hard fallback close timer prevents native audio-thread leaks if WebView2
    // keeps the context suspended and `osc.onended` never fires.
    activeTimer = setTimeout(cleanup, 600);

    const startOsc = () => {
      if (activeCtx !== ctx) return;
      if (activeTimer !== null) clearTimeout(activeTimer);
      activeTimer = setTimeout(cleanup, 600);
      const now = ctx.currentTime;
      const gain = ctx.createGain();
      gain.connect(ctx.destination);

      const osc = ctx.createOscillator();
      osc.connect(gain);

      if (preset === "pop") {
        osc.type = "sine";
        osc.frequency.setValueAtTime(520, now);
        osc.frequency.exponentialRampToValueAtTime(880, now + 0.08);
        gain.gain.setValueAtTime(0.14, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
        osc.start(now);
        osc.stop(now + 0.12);
      } else if (preset === "bell") {
        osc.type = "triangle";
        osc.frequency.setValueAtTime(1046.5, now);
        osc.frequency.exponentialRampToValueAtTime(784, now + 0.24);
        gain.gain.setValueAtTime(0.14, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);
        osc.start(now);
        osc.stop(now + 0.27);
      } else {
        // "chime"
        osc.type = "sine";
        osc.frequency.setValueAtTime(659.25, now);
        osc.frequency.setValueAtTime(880, now + 0.08);
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
        osc.start(now);
        osc.stop(now + 0.23);
      }

      osc.onended = cleanup;
    };

    if (ctx.state === "suspended") {
      void ctx.resume().then(startOsc, cleanup);
    } else {
      startOsc();
    }
  } catch {
    closeActiveContext();
  }
}
