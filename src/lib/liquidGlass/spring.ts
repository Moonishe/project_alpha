/**
 * Compositor-only jelly spring physics for interactive controls and sliding
 * active pills. Animates exclusively via `transform` and `opacity`.
 */

export type SquishOptions = {
  dragPull?: boolean;
  scale?: number;
  disabled?: boolean;
};

const SQUISH_STIFFNESS = 420;
const SQUISH_DAMPING = 24;
const PILL_STIFFNESS = 360;
const PILL_DAMPING = 22;
const MAX_PILL_STRETCH = 1.22;
const EPSILON = 0.001;
const POS_EPSILON = 0.25;
const VEL_EPSILON = 0.5;
const MAX_STEP_S = 1 / 120;
const MAX_FRAME_S = 0.05;
const DEFAULT_PRESS_SCALE = 0.95;
const MAX_DRAG_PULL_PX = 6;

const activePauseCallbacks = new Set<() => void>();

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

function stepScalar(
  value: number,
  velocity: number,
  target: number,
  dt: number,
  stiffness: number,
  damping: number,
): [number, number] {
  const steps = Math.max(1, Math.ceil(dt / MAX_STEP_S));
  const h = dt / steps;
  let x = value;
  let v = velocity;
  for (let i = 0; i < steps; i++) {
    const force = -stiffness * (x - target) - damping * v;
    v += force * h;
    x += v * h;
  }
  return [x, v];
}

function isSettled(
  value: number,
  velocity: number,
  target: number,
  posEps = EPSILON,
  velEps = EPSILON,
): boolean {
  return Math.abs(target - value) < posEps && Math.abs(velocity) < velEps;
}

/** Svelte 5 action giving buttons/cards tactile press squish and optional drag pull. */
export function squish(
  node: HTMLElement,
  opts: SquishOptions = {},
): { update(next?: SquishOptions): void; destroy(): void } {
  let options: SquishOptions = { ...opts };
  let pressed = false;
  let pointerId: number | null = null;
  let startX = 0;
  let startY = 0;

  let scale = 1;
  let velScale = 0;
  let targetScale = 1;

  let tx = 0;
  let velTx = 0;
  let targetTx = 0;

  let ty = 0;
  let velTy = 0;
  let targetTy = 0;

  let rafId: number | null = null;
  let lastTime = -1;

  function applyTransform(): void {
    const atRest =
      Math.abs(scale - 1) < EPSILON &&
      Math.abs(tx) < EPSILON &&
      Math.abs(ty) < EPSILON;
    if (atRest) {
      node.style.transform = "";
      return;
    }
    const s = scale.toFixed(4);
    if (Math.abs(tx) >= EPSILON || Math.abs(ty) >= EPSILON) {
      node.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${s})`;
    } else {
      node.style.transform = `scale(${s})`;
    }
  }

  function stopLoop(): void {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    lastTime = -1;
    activePauseCallbacks.delete(snapToRest);
  }

  function snapToRest(): void {
    stopLoop();
    pressed = false;
    if (node.dataset) delete node.dataset.pressed;
    pointerId = null;
    scale = 1;
    velScale = 0;
    targetScale = 1;
    tx = 0;
    velTx = 0;
    targetTx = 0;
    ty = 0;
    velTy = 0;
    targetTy = 0;
    node.style.transform = "";
  }

  function tick(now: number): void {
    rafId = null;
    const dt =
      lastTime < 0 ? 1 / 60 : Math.min(MAX_FRAME_S, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;

    [scale, velScale] = stepScalar(scale, velScale, targetScale, dt, SQUISH_STIFFNESS, SQUISH_DAMPING);
    [tx, velTx] = stepScalar(tx, velTx, targetTx, dt, SQUISH_STIFFNESS, SQUISH_DAMPING);
    [ty, velTy] = stepScalar(ty, velTy, targetTy, dt, SQUISH_STIFFNESS, SQUISH_DAMPING);

    const settled =
      isSettled(scale, velScale, targetScale) &&
      isSettled(tx, velTx, targetTx) &&
      isSettled(ty, velTy, targetTy);

    if (settled) {
      scale = targetScale;
      velScale = 0;
      tx = targetTx;
      velTx = 0;
      ty = targetTy;
      velTy = 0;
      applyTransform();
      stopLoop();
      return;
    }

    applyTransform();
    scheduleFrame();
  }

  function scheduleFrame(): void {
    if (rafId !== null) return;
    if (prefersReducedMotion() || isEcoMode() || typeof requestAnimationFrame !== "function") {
      scale = targetScale;
      velScale = 0;
      tx = targetTx;
      velTx = 0;
      ty = targetTy;
      velTy = 0;
      applyTransform();
      stopLoop();
      return;
    }
    activePauseCallbacks.add(snapToRest);
    rafId = requestAnimationFrame(tick);
  }

  function onPointerDown(e: PointerEvent): void {
    if (options.disabled) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    pressed = true;
    if (node.dataset) node.dataset.pressed = "true";
    pointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    targetScale = options.scale ?? DEFAULT_PRESS_SCALE;
    targetTx = 0;
    targetTy = 0;
    if (options.dragPull) {
      try {
        node.setPointerCapture?.(e.pointerId);
      } catch {
        // Synthetic test events may not bind an active pointer.
      }
    }
    scheduleFrame();
  }

  function onPointerMove(e: PointerEvent): void {
    if (!pressed || !options.dragPull || options.disabled) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    targetTx = Math.tanh(dx / 40) * MAX_DRAG_PULL_PX;
    targetTy = Math.tanh(dy / 40) * MAX_DRAG_PULL_PX;
    scheduleFrame();
  }

  function onPointerUp(e: PointerEvent): void {
    if (!pressed) return;
    pressed = false;
    if (node.dataset) delete node.dataset.pressed;
    if (pointerId !== null) {
      try {
        if (node.hasPointerCapture?.(pointerId)) {
          node.releasePointerCapture?.(pointerId);
        }
      } catch {
        // Ignore in synthetic environments.
      }
      pointerId = null;
    }
    if (e.type === "pointerup" && !prefersReducedMotion() && !isEcoMode()) {
      velScale += 0.35;
    }
    targetScale = 1;
    targetTx = 0;
    targetTy = 0;
    scheduleFrame();
  }

  function onPointerCancel(): void {
    snapToRest();
  }

  function onPointerLeave(e: PointerEvent): void {
    if (pressed && !options.dragPull) onPointerUp(e);
  }

  function onLostPointerCapture(): void {
    // Only reset if capture was lost mid-press without pointerup firing first.
    if (pressed) snapToRest();
  }

  node.addEventListener("pointerdown", onPointerDown);
  node.addEventListener("pointermove", onPointerMove);
  node.addEventListener("pointerup", onPointerUp);
  node.addEventListener("pointerleave", onPointerLeave);
  node.addEventListener("pointercancel", onPointerCancel);
  node.addEventListener("lostpointercapture", onLostPointerCapture);

  return {
    update(next: SquishOptions = {}) {
      options = { ...next };
      if (options.disabled) snapToRest();
    },
    destroy() {
      snapToRest();
      node.removeEventListener("pointerdown", onPointerDown);
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("pointerup", onPointerUp);
      node.removeEventListener("pointerleave", onPointerLeave);
      node.removeEventListener("pointercancel", onPointerCancel);
      node.removeEventListener("lostpointercapture", onLostPointerCapture);
    },
  };
}

/** Drives an active selection pill along `"x"` (top tabs) or `"y"` (side folders) via compositor transforms. */
export function createPillSpring(
  container: HTMLElement,
  pill: HTMLElement,
  axis: "x" | "y" = "x",
): {
  sync(target: HTMLElement | null, immediate?: boolean): void;
  setDragOffset(deltaMain: number, stretchFactor?: number): void;
  clearDragOffset(): void;
  destroy(): void;
} {
  let pos = 0;
  let velPos = 0;
  let targetPos = 0;

  let crossPos = 0;
  let targetCross = 0;

  let scale = 1;
  let velScale = 0;
  let targetScale = 1;

  let dragOffset = 0;
  let dragStretch = 1;

  let baseSize = 0;
  let targetSize = 0;
  let targetCrossSize = 0;

  let hasSynced = false;
  let rafId: number | null = null;
  let lastTime = -1;

  pill.style.transformOrigin = "0 0";

  function applyPillTransform(): void {
    const effectivePos = pos + dragOffset;
    const velStretch = 1 + Math.min(MAX_PILL_STRETCH - 1, Math.abs(velPos) * 0.00038);
    const stretch = Math.min(MAX_PILL_STRETCH, Math.max(velStretch, dragStretch));
    const totalMain = scale * stretch;
    const crossSquash = 1 / Math.sqrt(stretch);
    const atRestScale = Math.abs(totalMain - 1) < EPSILON && Math.abs(crossSquash - 1) < EPSILON;
    if (atRestScale) {
      pill.style.transform =
        axis === "x"
          ? `translate3d(${effectivePos.toFixed(2)}px, ${crossPos.toFixed(2)}px, 0)`
          : `translate3d(${crossPos.toFixed(2)}px, ${effectivePos.toFixed(2)}px, 0)`;
      return;
    }
    const mainOffset = Math.abs(scale - 1) < 0.02 ? -baseSize * (stretch - 1) * 0.5 : 0;
    const crossOffset = targetCrossSize * (1 - crossSquash) * 0.5;
    if (axis === "x") {
      pill.style.transform = `translate3d(${(effectivePos + mainOffset).toFixed(2)}px, ${(crossPos + crossOffset).toFixed(2)}px, 0) scaleX(${totalMain.toFixed(4)}) scaleY(${crossSquash.toFixed(4)})`;
    } else {
      pill.style.transform = `translate3d(${(crossPos + crossOffset).toFixed(2)}px, ${(effectivePos + mainOffset).toFixed(2)}px, 0) scaleY(${totalMain.toFixed(4)}) scaleX(${crossSquash.toFixed(4)})`;
    }
  }

  function commitRestDimensions(): void {
    if (targetSize > 0) {
      baseSize = targetSize;
      if (axis === "x") {
        pill.style.width = `${targetSize}px`;
        if (targetCrossSize > 0) pill.style.height = `${targetCrossSize}px`;
      } else {
        pill.style.height = `${targetSize}px`;
        if (targetCrossSize > 0) pill.style.width = `${targetCrossSize}px`;
      }
    }
    pos = targetPos;
    crossPos = targetCross;
    velPos = 0;
    scale = 1;
    velScale = 0;
    targetScale = 1;
    dragOffset = 0;
    dragStretch = 1;
    pill.style.willChange = "auto";
    applyPillTransform();
  }

  function stopLoop(): void {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    lastTime = -1;
    pill.style.willChange = "auto";
    activePauseCallbacks.delete(pauseSnap);
  }

  function pauseSnap(): void {
    stopLoop();
    if (hasSynced) commitRestDimensions();
  }

  function tick(now: number): void {
    rafId = null;
    const dt =
      lastTime < 0 ? 1 / 60 : Math.min(MAX_FRAME_S, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;

    [pos, velPos] = stepScalar(pos, velPos, targetPos, dt, PILL_STIFFNESS, PILL_DAMPING);
    [scale, velScale] = stepScalar(scale, velScale, targetScale, dt, PILL_STIFFNESS, PILL_DAMPING);

    if (
      isSettled(pos, velPos, targetPos, POS_EPSILON, VEL_EPSILON) &&
      isSettled(scale, velScale, targetScale)
    ) {
      commitRestDimensions();
      stopLoop();
      return;
    }

    applyPillTransform();
    scheduleFrame();
  }

  function scheduleFrame(): void {
    if (rafId !== null) return;
    if (prefersReducedMotion() || isEcoMode() || typeof requestAnimationFrame !== "function") {
      commitRestDimensions();
      stopLoop();
      return;
    }
    pill.style.willChange = "transform";
    activePauseCallbacks.add(pauseSnap);
    rafId = requestAnimationFrame(tick);
  }

  function measureTarget(target: HTMLElement): {
    mainPos: number;
    cross: number;
    mainSize: number;
    crossSize: number;
  } {
    const tRect = target.getBoundingClientRect();
    const cRect = container.getBoundingClientRect();
    const hasRect = tRect.width > 0 || tRect.height > 0;
    if (hasRect) {
      const x = tRect.left - cRect.left + container.scrollLeft;
      const y = tRect.top - cRect.top + container.scrollTop;
      return axis === "x"
        ? { mainPos: x, cross: y, mainSize: tRect.width, crossSize: tRect.height }
        : { mainPos: y, cross: x, mainSize: tRect.height, crossSize: tRect.width };
    }
    const x = target.offsetLeft;
    const y = target.offsetTop;
    const w = target.offsetWidth;
    const h = target.offsetHeight;
    return axis === "x"
      ? { mainPos: x, cross: y, mainSize: w, crossSize: h }
      : { mainPos: y, cross: x, mainSize: h, crossSize: w };
  }

  return {
    sync(target: HTMLElement | null, immediate = false) {
      if (!target) {
        dragOffset = 0;
        dragStretch = 1;
        stopLoop();
        pill.style.opacity = "0";
        return;
      }

      if (dragOffset !== 0) {
        pos += dragOffset;
        dragOffset = 0;
      }
      dragStretch = 1;

      const m = measureTarget(target);
      targetPos = m.mainPos;
      targetCross = m.cross;
      targetSize = m.mainSize;
      targetCrossSize = m.crossSize;
      pill.style.opacity = "1";

      if (!hasSynced || immediate || prefersReducedMotion() || isEcoMode()) {
        hasSynced = true;
        stopLoop();
        commitRestDimensions();
        return;
      }

      crossPos = targetCross;
      targetScale = baseSize > 0 && targetSize > 0 ? targetSize / baseSize : 1;
      scheduleFrame();
    },
    setDragOffset(deltaMain: number, stretchFactor?: number) {
      stopLoop();
      dragOffset = Number.isFinite(deltaMain) ? deltaMain : 0;
      const rawStretch =
        typeof stretchFactor === "number" && Number.isFinite(stretchFactor)
          ? stretchFactor
          : 1 + Math.min(MAX_PILL_STRETCH - 1, Math.abs(dragOffset) * 0.003);
      dragStretch =
        prefersReducedMotion() || isEcoMode()
          ? 1
          : Math.max(1, Math.min(MAX_PILL_STRETCH, rawStretch));
      pill.style.willChange = "transform";
      applyPillTransform();
    },
    clearDragOffset() {
      if (dragOffset === 0 && dragStretch === 1) return;
      pos += dragOffset;
      dragOffset = 0;
      dragStretch = 1;
      if (hasSynced) {
        scheduleFrame();
      } else {
        pos = 0;
        pill.style.willChange = "auto";
        applyPillTransform();
      }
    },
    destroy() {
      stopLoop();
    },
  };
}

/** Cancels every active spring rAF loop and snaps controls cleanly to rest. */
export function pauseAllSprings(): void {
  const callbacks = [...activePauseCallbacks];
  activePauseCallbacks.clear();
  for (const pause of callbacks) pause();
}
