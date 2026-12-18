import { cubicOut } from "svelte/easing";
import type { TransitionConfig } from "svelte/transition";
import { isUiMotionAllowed, uiMotionDuration } from "../lib/uiMotion";
import { subscribeMotionPolicy } from "../lib/liquidGlass/motionPolicy";
import { overlayAboveDrawerOpen } from "../lib/overlay";

type PresenceDirection = { direction: "in" | "out" };
type PresenceOptions = { enabled?: boolean; enter?: number; exit?: number; scale?: number; offset?: number; axis?: "x" | "y" };
const focusedChildren = new WeakMap<HTMLElement, HTMLElement>();

/** One surface moves; its virtual rows and scroll position remain stationary. */
function presence(node: HTMLElement, surface: boolean, options: PresenceOptions) {
  // A deferred bidirectional transition retargets the current progress on a
  // reversal. Both directions use the same geometry, with a shorter exit.
  return ({ direction }: PresenceDirection = { direction: "in" }): TransitionConfig => {
    if (options.enabled === false || !node.offsetWidth || !node.offsetHeight) return { duration: 0 };
    const { eco, bgIdle } = document.documentElement.dataset;
    if (eco === "true" || bgIdle === "true") return { duration: 0 };
    const spatial = isUiMotionAllowed();
    const exiting = direction === "out";
    return {
      duration: uiMotionDuration(spatial ? (surface ? (exiting ? options.exit ?? 140 : options.enter ?? 220) : (exiting ? 120 : 150)) : (exiting ? 70 : 90)),
      easing: cubicOut,
      css: (t) => {
        if (!surface || !spatial) return `opacity: ${t};`;
        const scale = options.scale ?? .99;
        const offset = (1 - t) * (options.offset ?? 6);
        const translate = options.axis === "x" ? `${offset}px 0` : `0 ${offset}px`;
        return `opacity: ${t}; scale: ${scale + (1 - scale) * t}; translate: ${translate};`;
      },
    };
  };
}

export function profileSheetTransition(node: HTMLElement, options: PresenceOptions = {}) {
  return presence(node, true, options);
}

/** Account navigation stays on the left, centered vertically around its origin. */
export function accountMenuTransition(node: HTMLElement) {
  return presence(node, true, { enter: 260, exit: 160, scale: .98, offset: -10, axis: "x" });
}

export function profileBackdropTransition(node: HTMLElement, options: PresenceOptions = {}) {
  return presence(node, false, options);
}

export function startSheetIntro(event: Event) {
  const node = event.currentTarget as HTMLElement;
  const returning = node.hasAttribute("data-sheet-exiting");
  node.removeAttribute("data-sheet-exiting");
  node.removeAttribute("aria-hidden");
  const previous = focusedChildren.get(node);
  if (returning && !node.inert && previous?.isConnected && node.contains(previous) && !overlayAboveDrawerOpen(node)) {
    previous.focus({ preventScroll: true });
  }
}

export function startSheetOutro(event: Event) {
  const node = event.currentTarget as HTMLElement;
  node.setAttribute("data-sheet-exiting", "");
  const active = node.ownerDocument.activeElement;
  if (active instanceof HTMLElement && node.contains(active)) {
    focusedChildren.set(node, active);
    active.blur();
  }
  node.setAttribute("aria-hidden", "true");
}

/** Runtime preference changes also finish an already running WAAPI transition. */
export function watchSheetMotion(node: HTMLElement) {
  const rememberFocus = (event: FocusEvent) => {
    if (event.target instanceof HTMLElement) focusedChildren.set(node, event.target);
  };
  node.addEventListener("focusin", rememberFocus);
  const finishSpatialMotion = () => {
    if (isUiMotionAllowed()) return;
    for (const animation of node.getAnimations()) {
      // A completed animation will be removed by Svelte's transition manager.
      if (animation.playState !== "running" && animation.playState !== "paused") continue;
      try { animation.finish(); } catch { /* A cancelled or detached animation has no remaining work. */ }
    }
  };
  const unsubscribeMotion = subscribeMotionPolicy(finishSpatialMotion);
  return {
    destroy() {
      unsubscribeMotion();
      node.removeEventListener("focusin", rememberFocus);
      focusedChildren.delete(node);
    },
  };
}
