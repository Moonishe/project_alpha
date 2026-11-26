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
  if (!scrolling) return;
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
    return eventTarget.closest<HTMLElement>(".glass-surface, .folders-wrap");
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

  const activeRipples = new Set<() => void>();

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

  function onPointerDown(event: PointerEvent): void {
    if (disposed || currentEco || scrolling) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const root = document.documentElement;
    if (root.dataset.touchGlow !== "true" || root.dataset.hq === "false") return;
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      return;
    }
    if (!(event.target instanceof Element)) return;
    if (event.target.closest("input, textarea, select")) return;
    const direct = event.target.closest<HTMLElement>(
      "button.glass-surface:not(:disabled), .glass-surface[role='button'], button:not(:disabled) .orb-surface.glass-surface",
    );
    if (!direct || direct.closest("button:disabled, [aria-disabled='true']")) return;

    const rect = direct.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return;

    const host = document.createElement("span");
    host.className = "ox-glass-ripple-host";
    host.setAttribute("aria-hidden", "true");
    const wave = document.createElement("span");
    wave.className = "ox-glass-ripple";
    const size = Math.max(rect.width, rect.height, 40) * 1.15;
    wave.style.width = `${size.toFixed(1)}px`;
    wave.style.height = `${size.toFixed(1)}px`;
    wave.style.left = `${(event.clientX - rect.left).toFixed(1)}px`;
    wave.style.top = `${(event.clientY - rect.top).toFixed(1)}px`;
    host.appendChild(wave);
    direct.appendChild(host);

    const cleanup = () => {
      activeRipples.delete(cleanup);
      clearTimeout(fallbackTimer);
      wave.removeEventListener("animationend", cleanup);
      host.remove();
    };
    const fallbackTimer = setTimeout(cleanup, 520);
    wave.addEventListener("animationend", cleanup, { once: true });
    activeRipples.add(cleanup);
  }

  if (typeof document !== "undefined") {
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerdown", onPointerDown, { passive: true });
  }

  return () => {
    disposed = true;
    stopEffect();
    if (typeof document !== "undefined") {
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerdown", onPointerDown);
    }
    for (const cleanup of [...activeRipples]) cleanup();
    activeRipples.clear();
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
