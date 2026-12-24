/**
 * Smooth mouse-wheel scrolling action (`use:smoothWheel`).
 *
 * Intercepts ONLY discrete mouse-wheel vertical events while letting precision
 * touchpads (`deltaMode === 0` small/fractional/2D deltas) stay 1:1 native.
 * Respects `prefers-reduced-motion`, cancels cleanly on drag/touch/key/programmatic
 * scroll jumps, and stops its rAF loop immediately once settled (0% idle CPU).
 */
function isReducedMotion(): boolean {
  if (typeof document !== "undefined" && document.documentElement.dataset.reducedMotion === "true") {
    return true;
  }
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

export interface SmoothWheelOptions {
  enabled: boolean;
  /** Multiplier in [0.5, 2.0], default 1.0. */
  speed?: number;
}

const LINE_HEIGHT_PX = 32;
const DAMPING_RATE = 15; // critically damped exponential response per second
const SETTLE_EPSILON = 0.5;

/** Distinguishes discrete mouse-wheel detents from smooth precision touchpads. */
export function isDiscreteMouseWheel(event: WheelEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  if (Math.abs(event.deltaY) < 0.01) return false;
  // Horizontal + vertical delta simultaneously is almost always a 2D trackpad gesture.
  if (Math.abs(event.deltaX) > 1) return false;
  // Line-mode (1) and Page-mode (2) are discrete mouse wheels.
  if (event.deltaMode === 1 || event.deltaMode === 2) return true;
  // Pixel-mode (0): discrete Windows/Linux mouse wheels typically emit >= 48px integer steps (100/120).
  const absY = Math.abs(event.deltaY);
  return absY >= 48 && Math.abs(absY - Math.round(absY)) < 0.001;
}

export function normalizeWheelDeltaPx(event: WheelEvent, clientHeight: number): number {
  if (event.deltaMode === 1) return event.deltaY * LINE_HEIGHT_PX;
  if (event.deltaMode === 2) return event.deltaY * Math.max(240, clientHeight * 0.85);
  return event.deltaY;
}

/** Map a vertical wheel to a horizontal strip. Leave two-axis gestures,
 * browser shortcuts and scrolling past either edge to the parent. */
export function scrollStripWithWheel(event: WheelEvent): void {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
      !event.deltaY || event.deltaX) return;
  const strip = event.currentTarget as HTMLElement;
  const width = strip.clientWidth;
  const max = strip.scrollWidth - width;
  if (max <= 0) return;
  const unit = event.deltaMode === 1 ? LINE_HEIGHT_PX : event.deltaMode === 2 ? width : 1;
  const before = strip.scrollLeft;
  const next = Math.max(0, Math.min(max, before + event.deltaY * unit));
  if (before === next) return;
  strip.scrollLeft = next;
  event.preventDefault();
}

const smoothShiftHandlers = new WeakMap<HTMLElement, (appliedDelta: number) => void>();
const smoothStopHandlers = new WeakMap<HTMLElement, () => void>();

/** A new explicit navigation owns the scroller and supersedes wheel momentum. */
export function stopSmoothScroll(node: HTMLElement | null | undefined): void {
  if (node) smoothStopHandlers.get(node)?.();
}

/**
 * Informs an active `smoothWheel` animation that the container performed a
 * legitimate anchor-height compensation shift so the animation adjusts its
 * target smoothly instead of cancelling as an external jump.
 */
export function notifySmoothScrollShift(node: HTMLElement | null | undefined, appliedDelta: number): void {
  if (!node || !Number.isFinite(appliedDelta) || appliedDelta === 0) return;
  smoothShiftHandlers.get(node)?.(appliedDelta);
}

export function smoothWheel(node: HTMLElement, initial: SmoothWheelOptions) {
  let enabled = initial.enabled;
  let speed = Math.max(0.5, Math.min(2.0, initial.speed ?? 1.0));
  let rafId = 0;
  let targetTop = 0;
  let lastAppliedTop = -1;
  let lastFrameMs = 0;

  function stop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastAppliedTop = -1;
    lastFrameMs = 0;
  }

  function maxScrollTop(): number {
    return Math.max(0, node.scrollHeight - node.clientHeight);
  }

  function step(nowMs: number) {
    rafId = 0;
    if (!enabled || isReducedMotion()) {
      stop();
      return;
    }
    // If programmatic scrolling (e.g. jump to bottom / revealMessage / user dragging scrollbar)
    // moved scrollTop externally since our last frame, yield immediately.
    if (lastAppliedTop >= 0 && Math.abs(node.scrollTop - lastAppliedTop) > 2.5) {
      stop();
      return;
    }
    const maxTop = maxScrollTop();
    targetTop = Math.max(0, Math.min(maxTop, targetTop));
    const current = node.scrollTop;
    const diff = targetTop - current;

    if (Math.abs(diff) <= SETTLE_EPSILON) {
      node.scrollTop = targetTop;
      stop();
      return;
    }

    const dtSec = lastFrameMs > 0 ? Math.min(0.05, Math.max(0.004, (nowMs - lastFrameMs) / 1000)) : 1 / 60;
    lastFrameMs = nowMs;
    const alpha = 1 - Math.exp(-DAMPING_RATE * dtSec);
    const nextTop = Math.max(0, Math.min(maxTop, current + diff * alpha));
    node.scrollTop = nextTop;
    const applied = node.scrollTop;
    if (applied === current) {
      // Sub-pixel rounding stalled scrollTop progress; snap to target and stop rAF.
      node.scrollTop = targetTop;
      stop();
      return;
    }
    lastAppliedTop = applied;
    rafId = requestAnimationFrame(step);
  }

  function onWheel(event: WheelEvent) {
    if (!event.cancelable || event.defaultPrevented) {
      stop();
      return;
    }
    if (!enabled || isReducedMotion()) return;
    if (!isDiscreteMouseWheel(event)) {
      stop();
      return;
    }
    // If programmatic scrolling moved scrollTop externally since our last frame,
    // discard stale momentum before computing the new wheel target.
    if (rafId && lastAppliedTop >= 0 && Math.abs(node.scrollTop - lastAppliedTop) > 2.5) {
      stop();
    }
    // Let inner scrollable sub-containers scroll naturally if they can absorb the delta,
    // and cancel any outer momentum so both containers do not scroll simultaneously.
    let cur = event.target as HTMLElement | null;
    while (cur && cur !== node) {
      const style = getComputedStyle(cur);
      if (
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        (style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none")
      ) {
        stop();
        return;
      }
      if (cur.scrollHeight > cur.clientHeight + 1) {
        if (style.overflowY === "auto" || style.overflowY === "scroll") {
          const canDown = event.deltaY > 0 && cur.scrollTop + cur.clientHeight < cur.scrollHeight - 1;
          const canUp = event.deltaY < 0 && cur.scrollTop > 1;
          if (canDown || canUp) {
            stop();
            return;
          }
        }
      }
      cur = cur.parentElement;
    }

    const maxTop = maxScrollTop();
    if (maxTop <= 0) return;

    const deltaPx = normalizeWheelDeltaPx(event, node.clientHeight) * speed;
    if (rafId && deltaPx * (targetTop - node.scrollTop) < 0) {
      stop();
    }
    // Allow boundary propagation (e.g., overscroll or outer scroll) when already at edge.
    if ((deltaPx < 0 && node.scrollTop <= 0 && !rafId) || (deltaPx > 0 && node.scrollTop >= maxTop - 0.5 && !rafId)) {
      return;
    }

    event.preventDefault();
    const base = rafId ? targetTop : node.scrollTop;
    targetTop = Math.max(0, Math.min(maxTop, base + deltaPx));
    lastAppliedTop = node.scrollTop;
    if (!rafId) {
      lastFrameMs = performance.now();
      rafId = requestAnimationFrame(step);
    }
  }

  function onInterrupt() {
    if (rafId) stop();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (
      rafId &&
      (event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowDown")
    ) {
      stop();
    }
  }

  node.addEventListener("wheel", onWheel, { passive: false });
  node.addEventListener("pointerdown", onInterrupt, { passive: true });
  node.addEventListener("touchstart", onInterrupt, { passive: true });
  node.addEventListener("keydown", onKeyDown, { passive: true });
  smoothStopHandlers.set(node, stop);
  smoothShiftHandlers.set(node, (appliedDelta: number) => {
    if (!rafId) return;
    // Do not mask an external programmatic jump (e.g. jump-to-message) that occurred
    // before this anchor-height compensation shift.
    if (lastAppliedTop >= 0 && Math.abs(node.scrollTop - appliedDelta - lastAppliedTop) > 2.5) {
      stop();
      return;
    }
    const maxTop = maxScrollTop();
    targetTop = Math.max(0, Math.min(maxTop, targetTop + appliedDelta));
    lastAppliedTop = node.scrollTop;
  });

  return {
    update(next: SmoothWheelOptions) {
      enabled = next.enabled;
      speed = Math.max(0.5, Math.min(2.0, next.speed ?? 1.0));
      if (!enabled) stop();
    },
    destroy() {
      stop();
      smoothShiftHandlers.delete(node);
      smoothStopHandlers.delete(node);
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("pointerdown", onInterrupt);
      node.removeEventListener("touchstart", onInterrupt);
      node.removeEventListener("keydown", onKeyDown);
    },
  };
}
