import { stepScalar } from "./spring";

export type OverscrollOptions = {
  scroller?: HTMLElement | null;
  maxPull?: number;
  allowTop?: boolean;
  allowBottom?: boolean;
  disabled?: boolean;
};

const DEFAULT_MAX_PULL = 68;
const SPRING_STIFFNESS = 320;
const SPRING_DAMPING = 28;
const SETTLE_PX = 0.25;
const SETTLE_VEL = 0.5;
const WHEEL_IDLE_MS = 95;
const MAX_FRAME_S = 0.05;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function isEcoMode(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.eco === "true";
}

/** Smooth asymptotic rubber-band resistance inspired by iOS UIScrollView. */
export function rubberBandOffset(rawDelta: number, maxPull = DEFAULT_MAX_PULL): number {
  if (!Number.isFinite(rawDelta) || rawDelta === 0 || maxPull <= 0) return 0;
  const mag = maxPull * (1 - Math.exp(-Math.abs(rawDelta) / (maxPull * 1.45)));
  return rawDelta > 0 ? mag : -mag;
}

/** Compositor-only boundary overscroll bounce for scroll containers. */
export function overscroll(
  node: HTMLElement,
  opts: OverscrollOptions = {},
): { update(next?: OverscrollOptions): void; destroy(): void } {
  let options: OverscrollOptions = { ...opts };
  let scroller: HTMLElement | null = options.scroller ?? node.parentElement ?? node;

  let rawPull = 0;
  let offset = 0;
  let velocity = 0;
  let targetOffset = 0;
  let rafId: number | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastTime = -1;
  let touchY: number | null = null;

  function apply(): void {
    if (Math.abs(offset) < SETTLE_PX && Math.abs(targetOffset) < SETTLE_PX) {
      if (node.style.transform) node.style.transform = "";
      return;
    }
    node.style.transform = `translate3d(0, ${offset.toFixed(2)}px, 0)`;
  }

  function clearTimers(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    lastTime = -1;
  }

  function snapZero(): void {
    clearTimers();
    rawPull = 0;
    offset = 0;
    velocity = 0;
    targetOffset = 0;
    if (node.style.transform) node.style.transform = "";
  }

  function releasePull(): void {
    rawPull = 0;
    targetOffset = 0;
    scheduleFrame();
  }

  function tick(now: number): void {
    rafId = null;
    const dt =
      lastTime < 0 ? 1 / 60 : Math.min(MAX_FRAME_S, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;

    [offset, velocity] = stepScalar(offset, velocity, targetOffset, dt, SPRING_STIFFNESS, SPRING_DAMPING);
    if (
      Math.abs(targetOffset - offset) < SETTLE_PX &&
      Math.abs(velocity) < SETTLE_VEL
    ) {
      offset = targetOffset;
      velocity = 0;
      apply();
      if (Math.abs(offset) < SETTLE_PX) {
        clearTimers();
      }
      return;
    }
    apply();
    scheduleFrame();
  }

  function scheduleFrame(): void {
    if (rafId !== null) return;
    if (options.disabled || prefersReducedMotion() || isEcoMode() || typeof requestAnimationFrame !== "function") {
      snapZero();
      return;
    }
    rafId = requestAnimationFrame(tick);
  }

  function onWheel(event: WheelEvent): void {
    if (options.disabled || prefersReducedMotion() || isEcoMode() || !scroller) return;
    if (event.ctrlKey || event.metaKey) return;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY) || Math.abs(event.deltaY) < 0.5) return;
    const maxScroll = scroller.scrollHeight - scroller.clientHeight;
    if (maxScroll <= 2) return;

    const maxPull = options.maxPull ?? DEFAULT_MAX_PULL;
    const dy = event.deltaY;
    const atTop = scroller.scrollTop <= 1;
    const atBottom = scroller.scrollTop >= maxScroll - 2;

    let pulling = false;
    if (dy < 0 && atTop && options.allowTop !== false) {
      rawPull = Math.min(maxPull * 3, rawPull - dy * 0.45);
      pulling = true;
    } else if (dy > 0 && atBottom && options.allowBottom !== false) {
      rawPull = Math.max(-maxPull * 3, rawPull - dy * 0.45);
      pulling = true;
    } else if (rawPull > 0 && dy > 0) {
      rawPull = Math.max(0, rawPull - dy * 0.7);
      pulling = true;
    } else if (rawPull < 0 && dy < 0) {
      rawPull = Math.min(0, rawPull - dy * 0.7);
      pulling = true;
    }

    if (!pulling) {
      if (Math.abs(offset) >= SETTLE_PX || Math.abs(targetOffset) >= SETTLE_PX) releasePull();
      return;
    }

    targetOffset = rubberBandOffset(rawPull, maxPull);
    scheduleFrame();
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      releasePull();
    }, WHEEL_IDLE_MS);
  }

  function onTouchStart(event: TouchEvent): void {
    if (options.disabled || event.touches.length !== 1) return;
    touchY = event.touches[0].clientY;
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function onTouchMove(event: TouchEvent): void {
    if (touchY === null || event.touches.length !== 1 || !scroller) return;
    if (options.disabled || prefersReducedMotion() || isEcoMode()) return;
    const maxScroll = scroller.scrollHeight - scroller.clientHeight;
    if (maxScroll <= 2) return;
    const y = event.touches[0].clientY;
    const dy = y - touchY;
    touchY = y;
    const maxPull = options.maxPull ?? DEFAULT_MAX_PULL;
    const atTop = scroller.scrollTop <= 1;
    const atBottom = scroller.scrollTop >= maxScroll - 2;

    if ((dy > 0 && atTop && options.allowTop !== false) || (dy < 0 && atBottom && options.allowBottom !== false)) {
      rawPull = Math.max(-maxPull * 3, Math.min(maxPull * 3, rawPull + dy));
      targetOffset = rubberBandOffset(rawPull, maxPull);
      offset = targetOffset;
      velocity = 0;
      apply();
    } else if (rawPull !== 0) {
      if ((rawPull > 0 && dy < 0) || (rawPull < 0 && dy > 0)) {
        rawPull = rawPull > 0 ? Math.max(0, rawPull + dy) : Math.min(0, rawPull + dy);
        targetOffset = rubberBandOffset(rawPull, maxPull);
        offset = targetOffset;
        apply();
      }
    }
  }

  function onTouchEnd(): void {
    touchY = null;
    if (rawPull !== 0 || Math.abs(offset) >= SETTLE_PX) releasePull();
  }

  function bindScroller(target: HTMLElement | null) {
    if (!target) return;
    target.addEventListener("wheel", onWheel, { passive: true });
    target.addEventListener("touchstart", onTouchStart, { passive: true });
    target.addEventListener("touchmove", onTouchMove, { passive: true });
    target.addEventListener("touchend", onTouchEnd, { passive: true });
    target.addEventListener("touchcancel", onTouchEnd, { passive: true });
  }

  function unbindScroller(target: HTMLElement | null) {
    if (!target) return;
    target.removeEventListener("wheel", onWheel);
    target.removeEventListener("touchstart", onTouchStart);
    target.removeEventListener("touchmove", onTouchMove);
    target.removeEventListener("touchend", onTouchEnd);
    target.removeEventListener("touchcancel", onTouchEnd);
  }

  bindScroller(scroller);

  return {
    update(next: OverscrollOptions = {}) {
      const nextScroller = next.scroller ?? node.parentElement ?? node;
      if (nextScroller !== scroller) {
        unbindScroller(scroller);
        scroller = nextScroller;
        snapZero();
        bindScroller(scroller);
      }
      options = { ...next };
      if (options.disabled) snapZero();
    },
    destroy() {
      unbindScroller(scroller);
      snapZero();
    },
  };
}
