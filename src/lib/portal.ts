import { cubicIn, cubicOut } from "svelte/easing";
import type { TransitionConfig } from "svelte/transition";
import { subscribeMotionPolicy } from "./liquidGlass/motionPolicy";
import { isUiMotionAllowed, uiMotionDuration } from "./uiMotion";

export const OVERLAYS_HOST_SELECTOR = ".app-overlays-root";

type TrackedTransition = {
  node: Element;
  cleanup: () => void;
};

const activeViewerTransitions = new Set<TrackedTransition>();
let stopTransitionPolicy: (() => void) | null = null;

function finishRunningAnimations(el: Element, subtree = false): void {
  if (typeof el.getAnimations !== "function") return;
  let animations: Animation[];
  try {
    animations = subtree ? el.getAnimations({ subtree: true }) : el.getAnimations();
  } catch {
    try {
      animations = el.getAnimations();
    } catch {
      return;
    }
  }
  for (const animation of animations) {
    if (animation.playState !== "running" && animation.playState !== "paused") continue;
    try {
      animation.finish();
    } catch {
      // A cancelled or detached animation has no remaining work.
    }
  }
}

function settleActiveViewerTransitions(): void {
  for (const entry of [...activeViewerTransitions]) {
    entry.cleanup();
    finishRunningAnimations(entry.node, false);
  }
}

function disconnectTransitionPolicyIfIdle(): void {
  if (activeViewerTransitions.size === 0 && stopTransitionPolicy) {
    stopTransitionPolicy();
    stopTransitionPolicy = null;
  }
}

function trackViewerTransition(node: Element, durationMs: number): void {
  if (durationMs <= 0 || typeof document === "undefined") return;
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onEnd = () => entry.cleanup();
  const entry: TrackedTransition = {
    node,
    cleanup() {
      if (done) return;
      done = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      node.removeEventListener?.("introend", onEnd);
      node.removeEventListener?.("outroend", onEnd);
      activeViewerTransitions.delete(entry);
      disconnectTransitionPolicyIfIdle();
    },
  };
  activeViewerTransitions.add(entry);
  node.addEventListener?.("introend", onEnd, { once: true });
  node.addEventListener?.("outroend", onEnd, { once: true });
  timer = setTimeout(onEnd, durationMs + 120);
  if (!stopTransitionPolicy) {
    stopTransitionPolicy = subscribeMotionPolicy((snapshot) => {
      if (snapshot.restricted || !isUiMotionAllowed()) {
        settleActiveViewerTransitions();
      }
    });
  }
}

/**
 * Finishes running viewer WAAPI transitions on `node` and its descendants whenever
 * runtime motion policy switches to reduced-motion, eco, background-idle, or hidden.
 */
export function watchViewerMotion(node: HTMLElement): { destroy: () => void } {
  if (typeof document === "undefined") {
    return { destroy() {} };
  }
  const stopPolicy = subscribeMotionPolicy((snapshot) => {
    if (snapshot.restricted || !isUiMotionAllowed()) {
      finishRunningAnimations(node, true);
    }
  });
  return {
    destroy() {
      stopPolicy();
    },
  };
}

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
  const motionWatcher = node.classList.contains("viewer") ? watchViewerMotion(node) : null;
  if (node.closest(OVERLAYS_HOST_SELECTOR)) {
    return {
      destroy() {
        motionWatcher?.destroy();
      },
    };
  }
  const host = document.querySelector<HTMLElement>(OVERLAYS_HOST_SELECTOR);
  if (!host) {
    return {
      destroy() {
        motionWatcher?.destroy();
      },
    };
  }
  host.appendChild(node);
  return {
    destroy() {
      motionWatcher?.destroy();
      if (node.parentNode === host) {
        host.removeChild(node);
      }
    },
  };
}

/**
 * Whether fullscreen media viewer enter/exit transitions should animate.
 * Disabled in reduced-motion / eco / background idle modes and in standalone unit tests without
 * `.app-overlays-root` so synchronous test assertions remain deterministic.
 */
export function shouldAnimateViewer(): boolean {
  return isUiMotionAllowed() && document.querySelector(OVERLAYS_HOST_SELECTOR) !== null;
}

export function viewerBackdropTransition(
  node: Element,
  params?: { duration?: number; exit?: boolean },
): TransitionConfig {
  if (!shouldAnimateViewer()) {
    return { duration: 0 };
  }
  const exit = params?.exit ?? false;
  const duration = uiMotionDuration(params?.duration ?? (exit ? 190 : 240));
  trackViewerTransition(node, duration);
  return {
    duration,
    easing: exit ? cubicIn : cubicOut,
    css: (t) => `opacity: ${t};`,
  };
}

export function viewerMediaTransition(
  node: Element,
  params?: { duration?: number; exit?: boolean },
): TransitionConfig {
  if (!shouldAnimateViewer()) {
    return { duration: 0 };
  }
  const exit = params?.exit ?? false;
  const duration = uiMotionDuration(params?.duration ?? (exit ? 180 : 240));
  trackViewerTransition(node, duration);
  return {
    duration,
    easing: exit ? cubicIn : cubicOut,
    css: (t) => `opacity: ${t}; transform: scale(${0.955 + 0.045 * t});`,
  };
}

export function viewerChromeTransition(
  node: Element,
  params?: { duration?: number; y?: number; exit?: boolean },
): TransitionConfig {
  if (!shouldAnimateViewer()) {
    return { duration: 0 };
  }
  const exit = params?.exit ?? false;
  const duration = uiMotionDuration(params?.duration ?? (exit ? 150 : 210));
  const y = params?.y ?? -6;
  trackViewerTransition(node, duration);
  return {
    duration,
    easing: exit ? cubicIn : cubicOut,
    css: (t) => `opacity: ${t}; transform: translate3d(0, ${(1 - t) * y}px, 0);`,
  };
}
