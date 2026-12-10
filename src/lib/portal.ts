import { cubicIn, cubicOut } from "svelte/easing";
import type { TransitionConfig } from "svelte/transition";

export const OVERLAYS_HOST_SELECTOR = ".app-overlays-root";

/**
 * Moves an overlay root node into Main's `.app-overlays-root` so `position: fixed`
 * modals and viewers are never trapped inside isolated/clipped layout columns
 * (`section { isolation: isolate; overflow: hidden }`, `.chat { isolation: isolate }`,
 * or the docked InfoPanel).
 *
 * When `.app-overlays-root` is absent (e.g. standalone Vitest component renders),
 * the node stays in place so tests querying `container` continue to work unchanged.
 */
export function portalToOverlays(node: HTMLElement): { destroy: () => void } {
  if (typeof document === "undefined") {
    return { destroy() {} };
  }
  if (node.closest(OVERLAYS_HOST_SELECTOR)) {
    return { destroy() {} };
  }
  const host = document.querySelector<HTMLElement>(OVERLAYS_HOST_SELECTOR);
  if (!host) {
    return { destroy() {} };
  }
  host.appendChild(node);
  return {
    destroy() {
      if (node.parentNode === host) {
        host.removeChild(node);
      }
    },
  };
}

/**
 * Whether fullscreen media viewer enter/exit transitions should animate.
 * Disabled in reduced-motion / eco modes and in standalone unit tests without
 * `.app-overlays-root` so synchronous test assertions remain deterministic.
 */
export function shouldAnimateViewer(): boolean {
  if (typeof document === "undefined") return false;
  const root = document.documentElement;
  if (root.dataset.reducedMotion === "true" || root.dataset.eco === "true") {
    return false;
  }
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return false;
  }
  return document.querySelector(OVERLAYS_HOST_SELECTOR) !== null;
}

export function viewerBackdropTransition(
  _node: Element,
  params?: { duration?: number; exit?: boolean },
): TransitionConfig {
  if (!shouldAnimateViewer()) {
    return { duration: 0 };
  }
  const exit = params?.exit ?? false;
  const duration = params?.duration ?? (exit ? 190 : 240);
  return {
    duration,
    easing: exit ? cubicIn : cubicOut,
    css: (t) => `opacity: ${t};`,
  };
}

export function viewerMediaTransition(
  _node: Element,
  params?: { duration?: number; exit?: boolean },
): TransitionConfig {
  if (!shouldAnimateViewer()) {
    return { duration: 0 };
  }
  const exit = params?.exit ?? false;
  const duration = params?.duration ?? (exit ? 180 : 240);
  return {
    duration,
    easing: exit ? cubicIn : cubicOut,
    css: (t) => `opacity: ${t}; transform: scale(${0.955 + 0.045 * t});`,
  };
}

export function viewerChromeTransition(
  _node: Element,
  params?: { duration?: number; y?: number; exit?: boolean },
): TransitionConfig {
  if (!shouldAnimateViewer()) {
    return { duration: 0 };
  }
  const exit = params?.exit ?? false;
  const duration = params?.duration ?? (exit ? 150 : 210);
  const y = params?.y ?? -6;
  return {
    duration,
    easing: exit ? cubicIn : cubicOut,
    css: (t) => `opacity: ${t}; transform: translate3d(0, ${(1 - t) * y}px, 0);`,
  };
}
