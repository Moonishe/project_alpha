export const WELCOME_SEEN_KEY = "project_alpha.welcome.seen.v1";
/** Shared duration (ms, at `durationScale = 1`) for the coordinated Login card entrance. */
export const WELCOME_REVEAL_TOTAL_MS = 1280;
export type WelcomeRunMode = "full" | "fade" | "skip";
let memorySeenFallback = false;
let seenWriteFailed = false;

/** Returns whether the one-time first-launch welcome intro was already finished or skipped. */
export function hasSeenWelcome(): boolean {
  try {
    return localStorage.getItem(WELCOME_SEEN_KEY) === "1" || (seenWriteFailed && memorySeenFallback);
  } catch {
    return memorySeenFallback;
  }
}

/** Persists completion/skip (never called on mount). Safe when storage is blocked. */
export function markWelcomeSeen(): void {
  memorySeenFallback = true;
  try {
    localStorage.setItem(WELCOME_SEEN_KEY, "1");
    seenWriteFailed = false;
  } catch {
    seenWriteFailed = true;
    // Storage unavailable (e.g. QuotaExceededError); memory fallback prevents repeat within this session.
  }
}

/** Determines whether the intro should run in full physics mode, eco fade, or instant skip. */
export function resolveWelcomeMode(): WelcomeRunMode {
  if (typeof document !== "undefined") {
    if (document.hidden) return "skip";
    const ds = document.documentElement.dataset;
    if (ds.reducedMotion === "true" || ds.bgIdle === "true") return "skip";
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return "skip";
    } catch {
      // Ignore matchMedia errors in synthetic environments.
    }
  }
  if (typeof document !== "undefined") {
    const ds = document.documentElement.dataset;
    if (ds.eco === "true" || ds.hq === "false") return "fade";
  }
  return "full";
}

/** Reads the validated positive duration scale (`< 1` faster, `> 1` slower) once per tick. */
export function readAnimDurationScale(): number {
  if (typeof document === "undefined") return 1;
  const speed = document.documentElement.dataset.animSpeed;
  if (speed === "fast") return 0.74;
  if (speed === "smooth") return 1.3;
  return 1;
}
