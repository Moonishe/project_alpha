import { settings, type OverscrollPreset } from "../settings.svelte";
import {
  isEcoOrIdle as isEcoMode,
  isReducedMotion as prefersReducedMotion,
  subscribeMotionPolicy,
} from "./motionPolicy";
import { stepScalar } from "./spring";

export type OverscrollOptions = {
  scroller?: HTMLElement | null;
  maxPull?: number;
  allowTop?: boolean;
  allowBottom?: boolean;
  disabled?: boolean;
  preset?: OverscrollPreset;
  bounce?: boolean;
  zoom?: boolean;
};

export type OverscrollPhysics = {
  preset: OverscrollPreset;
  intensity: number;
  fling: number;
  omega: number;
  zeta: number;
  stiffness: number;
  damping: number;
  zoom: number;
  maxPull: number;
};

const DEFAULT_MAX_PULL = 68;
const SETTLE_PX = 0.25;
const SETTLE_VEL = 0.5;
const WHEEL_IDLE_MS = 95;

const activeOverscrollResets = new Set<() => void>();

/** Immediately snaps all active overscroll transforms back to rest (used on eco/suspend). */
export function pauseAllOverscrolls(): void {
  for (const reset of [...activeOverscrollResets]) {
    reset();
  }
}
const MAX_FRAME_S = 0.05;
const FLING_VEL_THRESHOLD = 260;
const FLING_VEL_SCALE = 0.22;
const FLING_VEL_CAP = 520;
const FLING_COOLDOWN_MS = 160;
const USER_FLING_WINDOW_MS = 350;
const KEYBOARD_SCROLL_KEYS = new Set([
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "ArrowUp",
  "ArrowDown",
  " ",
  "Spacebar",
]);

/** Resolves spring, resistance, fling, and depth-zoom physics for an overscroll preset. */
export function resolveOverscrollPhysics(
  preset: OverscrollPreset = "default",
  bounce = true,
  zoom = true,
): OverscrollPhysics {
  const safePreset: OverscrollPreset =
    preset === "minimal" || preset === "strong" || preset === "off" || preset === "default"
      ? preset
      : "default";

  let intensity: number;
  let fling: number;
  let omega: number;
  let zeta: number;
  let zoomScale: number;
  let maxPull: number;

  switch (safePreset) {
    case "minimal":
      intensity = 0.6;
      fling = 0.6;
      omega = 23.0;
      zeta = bounce ? 0.85 : 1.0;
      zoomScale = zoom ? 0.45 : 0;
      maxPull = 44;
      break;
    case "strong":
      intensity = 1.4;
      fling = 1.35;
      omega = 16.0;
      zeta = bounce ? 0.58 : 1.0;
      zoomScale = zoom ? 1.5 : 0;
      maxPull = 86;
      break;
    case "off":
      intensity = 0;
      fling = 0;
      omega = 23.0;
      zeta = 1.0;
      zoomScale = 0;
      maxPull = 0;
      break;
    case "default":
    default:
      intensity = 1.0;
      fling = 1.0;
      omega = 19.5;
      zeta = bounce ? 0.72 : 1.0;
      zoomScale = zoom ? 1.0 : 0;
      maxPull = DEFAULT_MAX_PULL;
      break;
  }

  return {
    preset: safePreset,
    intensity,
    fling,
    omega,
    zeta,
    stiffness: omega * omega,
    damping: 2 * zeta * omega,
    zoom: zoomScale,
    maxPull,
  };
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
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
  let touchMoved = false;
  let lastScrollTop: number | null = scroller ? scroller.scrollTop : null;
  let lastScrollAt = nowMs();
  let lastFlingAt = -Infinity;
  let lastUserScrollInputAt = -Infinity;
  let lastUserScrollDir = 0;

  function getPhysics(): OverscrollPhysics {
    const preset = options.preset ?? settings?.overscrollPreset ?? "default";
    const bounce = options.bounce ?? settings?.overscrollBounce ?? true;
    const zoom = options.zoom ?? settings?.overscrollZoom ?? true;
    return resolveOverscrollPhysics(preset, bounce, zoom);
  }

  let appliedTransform = false;
  let prevOverscrollY: string | null = null;

  function apply(physics = getPhysics()): void {
    if (
      options.disabled ||
      physics.maxPull <= 0 ||
      (Math.abs(offset) < SETTLE_PX && Math.abs(targetOffset) < SETTLE_PX)
    ) {
      if (appliedTransform) {
        if (node.style.transform) node.style.transform = "";
        if (node.style.transformOrigin) node.style.transformOrigin = "";
        appliedTransform = false;
      }
      return;
    }
    const maxPull = options.maxPull ?? physics.maxPull;
    appliedTransform = true;
    if (physics.zoom > 0 && Math.abs(offset) >= SETTLE_PX) {
      const scale = Math.max(0.972, 1 - (Math.abs(offset) / Math.max(1, maxPull)) * 0.02 * physics.zoom);
      node.style.transformOrigin = offset > 0 ? "50% 0%" : "50% 100%";
      node.style.transform = `translate3d(0, ${offset.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
    } else {
      if (node.style.transformOrigin) node.style.transformOrigin = "";
      node.style.transform = `translate3d(0, ${offset.toFixed(2)}px, 0)`;
    }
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
    touchMoved = false;
    lastUserScrollInputAt = -Infinity;
    lastUserScrollDir = 0;
    if (appliedTransform) {
      if (node.style.transform) node.style.transform = "";
      if (node.style.transformOrigin) node.style.transformOrigin = "";
      appliedTransform = false;
    }
  }

  function releasePull(): void {
    rawPull = 0;
    targetOffset = 0;
    scheduleFrame();
  }

  function tick(now: number): void {
    rafId = null;
    const physics = getPhysics();
    if (options.disabled || physics.maxPull <= 0) {
      snapZero();
      return;
    }
    const dt =
      lastTime < 0 ? 1 / 60 : Math.min(MAX_FRAME_S, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;

    [offset, velocity] = stepScalar(offset, velocity, targetOffset, dt, physics.stiffness, physics.damping);
    if (
      Math.abs(targetOffset - offset) < SETTLE_PX &&
      Math.abs(velocity) < SETTLE_VEL
    ) {
      offset = targetOffset;
      velocity = 0;
      apply(physics);
      if (Math.abs(offset) < SETTLE_PX) {
        clearTimers();
      }
      return;
    }
    apply(physics);
    scheduleFrame();
  }

  function scheduleFrame(): void {
    if (rafId !== null) return;
    const physics = getPhysics();
    if (
      options.disabled ||
      physics.maxPull <= 0 ||
      prefersReducedMotion() ||
      isEcoMode() ||
      typeof requestAnimationFrame !== "function"
    ) {
      snapZero();
      return;
    }
    rafId = requestAnimationFrame(tick);
  }

  let cachedMaxScroll = -1;
  let cachedMaxScrollAt = 0;
  function readMaxScroll(el: HTMLElement): number {
    const now = nowMs();
    if (cachedMaxScroll >= 0 && now - cachedMaxScrollAt < 180) {
      return cachedMaxScroll;
    }
    cachedMaxScroll = el.scrollHeight - el.clientHeight;
    cachedMaxScrollAt = now;
    return cachedMaxScroll;
  }

  function onWheel(event: WheelEvent): void {
    const physics = getPhysics();
    if (options.disabled || physics.maxPull <= 0 || prefersReducedMotion() || isEcoMode() || !scroller) return;
    if (event.ctrlKey || event.metaKey) return;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY) || Math.abs(event.deltaY) < 0.5) return;
    const maxScroll = readMaxScroll(scroller);
    if (maxScroll <= 2) return;

    lastUserScrollInputAt = nowMs();
    lastUserScrollDir = Math.sign(event.deltaY);

    const maxPull = options.maxPull ?? physics.maxPull;
    if (maxPull <= 0) return;
    const dy = event.deltaY * physics.intensity;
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

    const nextOffset = rubberBandOffset(rawPull, maxPull);
    if (targetOffset !== nextOffset) {
      targetOffset = nextOffset;
      scheduleFrame();
    }
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      releasePull();
    }, WHEEL_IDLE_MS);
  }

  function onTouchStart(event: TouchEvent): void {
    const physics = getPhysics();
    if (options.disabled || physics.maxPull <= 0 || event.touches.length !== 1) return;
    touchY = event.touches[0].clientY;
    touchMoved = false;
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function onTouchMove(event: TouchEvent): void {
    if (touchY === null || event.touches.length !== 1 || !scroller) return;
    const physics = getPhysics();
    if (options.disabled || physics.maxPull <= 0 || prefersReducedMotion() || isEcoMode()) {
      if (rawPull !== 0 || Math.abs(offset) >= SETTLE_PX) snapZero();
      return;
    }
    const maxScroll = readMaxScroll(scroller);
    if (maxScroll <= 2) return;
    const maxPull = options.maxPull ?? physics.maxPull;
    if (maxPull <= 0) return;
    const y = event.touches[0].clientY;
    const rawDy = y - touchY;
    const dy = rawDy * physics.intensity;
    touchY = y;
    if (Math.abs(rawDy) >= 0.5) {
      touchMoved = true;
      lastUserScrollInputAt = nowMs();
      lastUserScrollDir = rawDy > 0 ? -1 : 1;
    }
    const atTop = scroller.scrollTop <= 1;
    const atBottom = scroller.scrollTop >= maxScroll - 2;

    if ((dy > 0 && atTop && options.allowTop !== false) || (dy < 0 && atBottom && options.allowBottom !== false)) {
      rawPull = Math.max(-maxPull * 3, Math.min(maxPull * 3, rawPull + dy));
      targetOffset = rubberBandOffset(rawPull, maxPull);
      offset = targetOffset;
      velocity = 0;
      apply(physics);
    } else if (rawPull !== 0) {
      if ((rawPull > 0 && dy < 0) || (rawPull < 0 && dy > 0)) {
        rawPull = rawPull > 0 ? Math.max(0, rawPull + dy) : Math.min(0, rawPull + dy);
        targetOffset = rubberBandOffset(rawPull, maxPull);
        offset = targetOffset;
        apply(physics);
      }
    }
  }

  function onTouchEnd(): void {
    if (touchMoved) {
      lastUserScrollInputAt = nowMs();
      touchMoved = false;
    }
    touchY = null;
    if (rawPull !== 0 || Math.abs(offset) >= SETTLE_PX) releasePull();
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (KEYBOARD_SCROLL_KEYS.has(event.key)) {
      lastUserScrollInputAt = -Infinity;
      lastUserScrollDir = 0;
    }
  }

  function onScroll(): void {
    if (!scroller) return;
    const now = nowMs();
    const dtMs = now - lastScrollAt;
    lastScrollAt = now;

    const physics = getPhysics();
    if (
      options.disabled ||
      physics.maxPull <= 0 ||
      physics.fling <= 0 ||
      prefersReducedMotion() ||
      isEcoMode()
    ) {
      // Clear baseline without forcing a layout read while inactive so re-enabling cannot spike velocity.
      lastScrollTop = null;
      return;
    }
    const scrollTop = scroller.scrollTop;
    if (touchY !== null || rawPull !== 0) {
      lastScrollTop = scrollTop;
      return;
    }
    if (now - lastUserScrollInputAt > USER_FLING_WINDOW_MS) {
      lastScrollTop = scrollTop;
      return;
    }
    const prevScrollTop = lastScrollTop ?? scrollTop;
    lastScrollTop = scrollTop;
    const maxScroll = readMaxScroll(scroller);
    if (maxScroll <= 2) return;
    if (now - lastFlingAt < FLING_COOLDOWN_MS) return;

    const dtS = Math.max(0.004, (dtMs > 0 ? dtMs : 16) / 1000);
    const scrollVel = (scrollTop - prevScrollTop) / dtS;

    if (
      prevScrollTop > 1 &&
      scrollTop <= 1 &&
      scrollVel < -FLING_VEL_THRESHOLD &&
      lastUserScrollDir <= 0 &&
      options.allowTop !== false
    ) {
      velocity += physics.fling * Math.min(FLING_VEL_CAP, Math.abs(scrollVel) * FLING_VEL_SCALE);
      lastFlingAt = now;
      lastUserScrollInputAt = -Infinity;
      lastUserScrollDir = 0;
      scheduleFrame();
    } else if (
      prevScrollTop < maxScroll - 2 &&
      scrollTop >= maxScroll - 2 &&
      scrollVel > FLING_VEL_THRESHOLD &&
      lastUserScrollDir >= 0 &&
      options.allowBottom !== false
    ) {
      velocity -= physics.fling * Math.min(FLING_VEL_CAP, Math.abs(scrollVel) * FLING_VEL_SCALE);
      lastFlingAt = now;
      lastUserScrollInputAt = -Infinity;
      lastUserScrollDir = 0;
      scheduleFrame();
    }
  }

  function bindScroller(target: HTMLElement | null) {
    if (!target) return;
    cachedMaxScroll = -1;
    cachedMaxScrollAt = 0;
    touchMoved = false;
    lastUserScrollInputAt = -Infinity;
    lastUserScrollDir = 0;
    // Read scrollTop before writing style to avoid forced read-after-write layout thrash on mount.
    lastScrollTop = target.scrollTop;
    lastScrollAt = nowMs();
    prevOverscrollY = target.style.overscrollBehaviorY;
    if (!target.style.overscrollBehaviorY) {
      target.style.overscrollBehaviorY = "contain";
    }
    target.addEventListener("wheel", onWheel, { passive: true });
    target.addEventListener("touchstart", onTouchStart, { passive: true });
    target.addEventListener("touchmove", onTouchMove, { passive: true });
    target.addEventListener("touchend", onTouchEnd, { passive: true });
    target.addEventListener("touchcancel", onTouchEnd, { passive: true });
    target.addEventListener("keydown", onKeyDown, { passive: true });
    target.addEventListener("scroll", onScroll, { passive: true });
  }

  function unbindScroller(target: HTMLElement | null) {
    if (!target) return;
    if (prevOverscrollY !== null) {
      target.style.overscrollBehaviorY = prevOverscrollY;
      prevOverscrollY = null;
    }
    target.removeEventListener("wheel", onWheel);
    target.removeEventListener("touchstart", onTouchStart);
    target.removeEventListener("touchmove", onTouchMove);
    target.removeEventListener("touchend", onTouchEnd);
    target.removeEventListener("touchcancel", onTouchEnd);
    target.removeEventListener("keydown", onKeyDown);
    target.removeEventListener("scroll", onScroll);
  }

  bindScroller(scroller);
  activeOverscrollResets.add(snapZero);

  const onRestrictionChange = (): void => {
    if (prefersReducedMotion() || isEcoMode() || getPhysics().maxPull <= 0) {
      snapZero();
    }
  };
  const stopMotionPolicy = subscribeMotionPolicy(onRestrictionChange);

  return {
    update(next: OverscrollOptions = {}) {
      const explicitScroller = "scroller" in next ? next.scroller : options.scroller;
      const nextScroller = explicitScroller ?? node.parentElement ?? node;
      if (nextScroller !== scroller) {
        unbindScroller(scroller);
        scroller = nextScroller;
        snapZero();
        bindScroller(scroller);
      }
      options = { ...next, scroller: explicitScroller };
      if (options.disabled || getPhysics().maxPull <= 0) snapZero();
    },
    destroy() {
      stopMotionPolicy();
      activeOverscrollResets.delete(snapZero);
      unbindScroller(scroller);
      snapZero();
    },
  };
}
