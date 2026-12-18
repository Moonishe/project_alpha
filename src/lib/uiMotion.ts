/** Read preferences on interaction so runtime changes take effect without a remount. */
export function isUiMotionAllowed(): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") return false;
  const { reducedMotion, eco, bgIdle } = document.documentElement.dataset;
  if (reducedMotion === "true" || eco === "true" || bgIdle === "true") return false;
  return !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
}

/** Settings write this token inline. Avoid a computed-style flush after DOM writes. */
export function uiMotionDuration(ms: number): number {
  if (typeof document === "undefined") return ms;
  const raw = parseFloat(document.documentElement.style.getPropertyValue("--anim-speed-scale"));
  const scale = Number.isFinite(raw) && raw > 0 ? Math.min(4, raw) : 1;
  return Math.round(ms * scale);
}
