/**
 * Smooth cancellable volume fade-in ramp for music track switches
 * (adapted from zwyCrossfade for desktop HTMLAudioElement playback).
 *
 * Never applied to voice notes; honors reduced-motion and user volume ceiling,
 * and cancels immediately on pause, seek, unmount, or rapid track switching.
 */

export type AudioCrossfadeMs = 0 | 400 | 800 | 1200;
export const AUDIO_CROSSFADE_OPTIONS: readonly AudioCrossfadeMs[] = [0, 400, 800, 1200];

export function startAudioFadeIn(
  audio: HTMLAudioElement,
  durationMs: number,
  targetVolume = 1,
): () => void {
  const safeTarget = Math.max(0, Math.min(1, Number.isFinite(targetVolume) ? targetVolume : 1));
  const reducedMotion =
    typeof document !== "undefined" &&
    (document.documentElement.dataset.reducedMotion === "true" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);

  if (
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    reducedMotion ||
    (typeof document !== "undefined" && document.hidden)
  ) {
    audio.volume = safeTarget;
    return () => {};
  }

  let rafId = 0;
  let cancelled = false;
  const start = performance.now();
  audio.volume = 0;
  let lastApplied = audio.volume;

  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.hidden) onInterrupt();
  };

  const stop = () => {
    if (cancelled) return;
    cancelled = true;
    if (rafId) cancelAnimationFrame(rafId);
    audio.removeEventListener("pause", onInterrupt);
    audio.removeEventListener("seeking", onInterrupt);
    audio.removeEventListener("ended", onInterrupt);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };

  const onInterrupt = () => {
    if (cancelled) return;
    if (audio.volume === lastApplied) audio.volume = safeTarget;
    stop();
  };

  audio.addEventListener("pause", onInterrupt, { once: true });
  audio.addEventListener("seeking", onInterrupt, { once: true });
  audio.addEventListener("ended", onInterrupt, { once: true });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const step = (now: number) => {
    if (cancelled) return;
    if (audio.volume !== lastApplied) {
      stop();
      return;
    }
    const t = Math.max(0, Math.min(1, (now - start) / durationMs));
    // Smooth ease-out curve for natural perceptual loudness fade-in.
    const eased = 1 - (1 - t) * (1 - t);
    audio.volume = Math.max(0, Math.min(safeTarget, safeTarget * eased));
    lastApplied = audio.volume;
    if (t >= 1) {
      stop();
      return;
    }
    rafId = requestAnimationFrame(step);
  };

  rafId = requestAnimationFrame(step);
  return onInterrupt;
}
