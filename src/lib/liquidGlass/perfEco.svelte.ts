/**
 * Performance & Eco coordinator for Liquid Glass and springs.
 *
 * Watches page visibility and optional Tauri `oxigram:eco` minimization events,
 * evicting SVG filters and stopping rAF spring loops whenever hidden/minimized.
 * Also hosts a single delegated rAF-throttled `pointermove` listener for
 * `[data-touch-glow="true"]` surfaces, suppressed during eco mode and scrolling.
 */

import { pageVisible } from "../viewport.svelte";
import { evictAllGlass, refreshAllGlass } from "./optics";
import { pauseAllSprings } from "./spring";

const SCROLL_COOLDOWN_MS = 120;

let scrolling = false;
let scrollTimer: ReturnType<typeof setTimeout> | null = null;
let rustMinimized = false;
let currentEco = false;

/** Marks scroll activity so pointer shimmer updates pause until 120ms after scroll stops. */
export function setScrolling(active: boolean): void {
  if (scrollTimer !== null) {
    clearTimeout(scrollTimer);
    scrollTimer = null;
  }
  if (active) {
    scrolling = true;
    return;
  }
  scrollTimer = setTimeout(() => {
    scrollTimer = null;
    scrolling = false;
  }, SCROLL_COOLDOWN_MS);
}

function applyEcoState(): void {
  if (typeof document === "undefined") return;
  const nextEco = !pageVisible() || rustMinimized;
  const wasEco = currentEco;
  currentEco = nextEco;
  document.documentElement.dataset.eco = nextEco ? "true" : "false";
  if (nextEco) {
    evictAllGlass();
    pauseAllSprings();
  } else if (wasEco) {
    refreshAllGlass();
  }
}

function findGlowTarget(eventTarget: EventTarget | null): HTMLElement | null {
  if (typeof document === "undefined" || !(eventTarget instanceof Element)) return null;
  const rootGlow = document.documentElement.dataset.touchGlow;
  if (rootGlow === "false") return null;

  const explicit = eventTarget.closest<HTMLElement>("[data-touch-glow]");
  if (explicit && explicit !== document.documentElement) {
    return explicit.dataset.touchGlow === "true" ? explicit : null;
  }
  if (rootGlow === "true") {
    return eventTarget.closest<HTMLElement>(".glass-surface");
  }
  return null;
}

/** Initializes global eco listeners and the delegated touch-glow pointer tracker. */
export function initPerfEco(): () => void {
  let disposed = false;
  let rafId: number | null = null;
  let pendingTarget: HTMLElement | null = null;
  let pendingX = 0;
  let pendingY = 0;
  let unlistenTauri: (() => void) | null = null;

  applyEcoState();

  const stopEffect = $effect.root(() => {
    $effect(() => {
      pageVisible();
      applyEcoState();
    });
  });

  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<boolean>("oxigram:eco", (event) => {
          if (disposed) return;
          rustMinimized = Boolean(event.payload);
          applyEcoState();
        }),
      )
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlistenTauri = unlisten;
        }
      })
      .catch(() => {
        // Running without event capability; visibilitychange still governs eco.
      });
  }

  function flushPointerGlow(): void {
    rafId = null;
    if (disposed || currentEco || scrolling || !pendingTarget || !pendingTarget.isConnected) {
      pendingTarget = null;
      return;
    }
    const rect = pendingTarget.getBoundingClientRect();
    pendingTarget.style.setProperty("--mx", `${pendingX - rect.left}px`);
    pendingTarget.style.setProperty("--my", `${pendingY - rect.top}px`);
    pendingTarget = null;
  }

  function onPointerMove(event: PointerEvent): void {
    if (disposed || currentEco || scrolling) return;
    const target = findGlowTarget(event.target);
    if (!target) return;
    pendingTarget = target;
    pendingX = event.clientX;
    pendingY = event.clientY;
    if (rafId === null && typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(flushPointerGlow);
    }
  }

  if (typeof document !== "undefined") {
    document.addEventListener("pointermove", onPointerMove, { passive: true });
  }

  return () => {
    disposed = true;
    stopEffect();
    if (typeof document !== "undefined") {
      document.removeEventListener("pointermove", onPointerMove);
    }
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (scrollTimer !== null) {
      clearTimeout(scrollTimer);
      scrollTimer = null;
    }
    scrolling = false;
    rustMinimized = false;
    currentEco = false;
    pendingTarget = null;
    unlistenTauri?.();
    unlistenTauri = null;
  };
}
