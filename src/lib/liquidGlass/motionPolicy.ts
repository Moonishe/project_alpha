/**
 * Shared, reference-counted motion policy coordinator for Liquid Glass and springs.
 *
 * Replaces per-action `MutationObserver` and `matchMedia` listeners with a single
 * observer on `document.documentElement`, a single reduced-motion media query
 * listener, and a single `visibilitychange` listener that disconnect cleanly when
 * the last subscriber unsubscribes.
 */

import { pageVisible } from "../viewport.svelte";

export interface MotionPolicySnapshot {
  reducedMotion: boolean;
  eco: boolean;
  bgIdle: boolean;
  hidden: boolean;
  restricted: boolean;
  hq: boolean;
  touchShine: boolean;
  pressStyle: string | undefined;
  animSpeed: string | undefined;
}

type MotionPolicyListener = (snapshot: MotionPolicySnapshot) => void;

const ROOT_ATTRIBUTE_FILTER = [
  "data-reduced-motion",
  "data-motion",
  "data-eco",
  "data-bg-idle",
  "data-press-style",
  "data-hq",
  "data-touch-shine",
  "data-anim-speed",
  "data-theme",
];

const subscribers = new Set<MotionPolicyListener>();

let rootObserver: MutationObserver | null = null;
let reducedMql: MediaQueryList | null = null;
let listeningVisibility = false;

/** Returns true when reduced-motion is enabled via root dataset or OS preference. */
export function isReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement?.dataset.reducedMotion === "true") {
    return true;
  }
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * Returns true when the document should be treated as hidden.
 * When WebView2 fails to update `document.visibilityState` on show/wake, `perfEco`
 * heals `pageVisible()` via `window_motion_state` or user input and sets `data-eco="false"`.
 */
function isDocumentHidden(): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState !== "hidden") return false;
  const ds = document.documentElement?.dataset;
  if (ds?.eco === "false" && pageVisible()) return false;
  return true;
}

/** Returns true when eco, background-idle, or hidden visibility suspends motion. */
export function isEcoOrIdle(): boolean {
  if (typeof document === "undefined") return false;
  const ds = document.documentElement?.dataset;
  if (ds?.eco === "true" || ds?.bgIdle === "true") return true;
  return isDocumentHidden();
}

/** Returns true when any motion-restriction policy (reduced-motion, eco, bgIdle, hidden) is active. */
export function isMotionRestricted(): boolean {
  return isReducedMotion() || isEcoOrIdle();
}

/** Captures the current motion policy flags from root dataset, media query, and visibility. */
export function getMotionPolicySnapshot(): MotionPolicySnapshot {
  const ds = typeof document !== "undefined" ? document.documentElement?.dataset : undefined;
  const eco = ds?.eco === "true";
  const bgIdle = ds?.bgIdle === "true";
  const hidden = isDocumentHidden();
  const reducedMotion = isReducedMotion();
  return {
    reducedMotion,
    eco,
    bgIdle,
    hidden,
    restricted: reducedMotion || eco || bgIdle || hidden,
    hq: ds?.hq !== "false",
    touchShine: ds?.touchShine === "on",
    pressStyle: ds?.pressStyle,
    animSpeed: ds?.animSpeed,
  };
}

/** Synchronously notifies all subscribers of the latest motion policy snapshot. */
export function notifyMotionPolicyChange(): void {
  if (subscribers.size === 0) return;
  const snapshot = getMotionPolicySnapshot();
  for (const listener of [...subscribers]) {
    listener(snapshot);
  }
}

function handlePolicyEvent(): void {
  notifyMotionPolicyChange();
}

function connectObservers(): void {
  if (typeof document !== "undefined") {
    if (!rootObserver && typeof MutationObserver !== "undefined" && document.documentElement) {
      rootObserver = new MutationObserver(handlePolicyEvent);
      rootObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ROOT_ATTRIBUTE_FILTER,
      });
    }
    if (!listeningVisibility && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", handlePolicyEvent);
      listeningVisibility = true;
    }
  }
  if (!reducedMql && typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      reducedMql = window.matchMedia("(prefers-reduced-motion: reduce)");
      reducedMql.addEventListener?.("change", handlePolicyEvent);
    } catch {
      reducedMql = null;
    }
  }
}

function disconnectObservers(): void {
  if (rootObserver) {
    rootObserver.disconnect();
    rootObserver = null;
  }
  if (reducedMql) {
    reducedMql.removeEventListener?.("change", handlePolicyEvent);
    reducedMql = null;
  }
  if (listeningVisibility && typeof document !== "undefined" && typeof document.removeEventListener === "function") {
    document.removeEventListener("visibilitychange", handlePolicyEvent);
    listeningVisibility = false;
  }
}

/**
 * Subscribes to shared motion policy changes (root flags, reduced-motion media query,
 * and `visibilitychange`). Connects shared observers on first subscriber and disconnects
 * them when the last subscriber unsubscribes.
 */
export function subscribeMotionPolicy(listener: MotionPolicyListener): () => void {
  subscribers.add(listener);
  if (subscribers.size === 1) {
    connectObservers();
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    subscribers.delete(listener);
    if (subscribers.size === 0) {
      disconnectObservers();
    }
  };
}

/** Returns the current number of active motion policy subscribers (for diagnostics/tests). */
export function getMotionPolicySubscriberCount(): number {
  return subscribers.size;
}
