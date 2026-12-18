/**
 * Compositor-only jelly spring physics for interactive controls and sliding
 * active pills. Animates exclusively via `transform` and `opacity`.
 */

import {
  isEcoOrIdle as isEcoMode,
  isReducedMotion as prefersReducedMotion,
  subscribeMotionPolicy,
} from "./motionPolicy";

export type SquishOptions = {
  dragPull?: boolean;
  scale?: number;
  tilt?: boolean;
  disabled?: boolean;
};

const SQUISH_STIFFNESS = 280;
const SQUISH_DAMPING = 24;
const PILL_STIFFNESS = 230;
const PILL_DAMPING = 22;
const MAX_PILL_STRETCH = 1.22;
const EPSILON = 0.001;
const POS_EPSILON = 0.25;
const VEL_EPSILON = 0.5;
const MAX_FRAME_S = 0.05;
const DEFAULT_PRESS_SCALE = 0.94;
const MAX_DRAG_PULL_PX = 9;
const MAX_JELLY_STRETCH = 1.07;
const MIN_JELLY_SQUASH = 0.94;
const MAX_TILT_DEG = 3.5;

const activePauseCallbacks = new Set<() => void>();

function currentPressProfile(): { disabled: boolean; stiffness: number; damping: number; scaleMul: number } {
  if (typeof document === "undefined") {
    return { disabled: false, stiffness: SQUISH_STIFFNESS, damping: SQUISH_DAMPING, scaleMul: 1 };
  }
  const mode = document.documentElement.dataset.pressStyle;
  if (mode === "off") return { disabled: true, stiffness: SQUISH_STIFFNESS, damping: SQUISH_DAMPING, scaleMul: 1 };
  if (mode === "soft") return { disabled: false, stiffness: 235, damping: 28, scaleMul: 0.55 };
  if (mode === "jelly") return { disabled: false, stiffness: 330, damping: 16, scaleMul: 1.25 };
  return { disabled: false, stiffness: SQUISH_STIFFNESS, damping: SQUISH_DAMPING, scaleMul: 1 };
}

function currentSpeedMultiplier(): number {
  if (typeof document === "undefined") return 1;
  const speed = document.documentElement.dataset.animSpeed;
  if (speed === "fast") return 1.35;
  if (speed === "smooth") return 0.72;
  return 1;
}

/** Exact closed-form analytical step for a damped harmonic oscillator. */
export function stepScalar(
  value: number,
  velocity: number,
  target: number,
  dt: number,
  stiffness: number,
  damping: number,
): [number, number] {
  if (dt <= 0 || stiffness <= 0) return [value, velocity];
  const y = value - target;
  const v = velocity;
  const omega = Math.sqrt(stiffness);
  const zeta = damping / (2 * omega);

  if (zeta < 1 - 1e-4) {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const exp = Math.exp(-zeta * omega * dt);
    const sin = Math.sin(wd * dt);
    const cos = Math.cos(wd * dt);
    const b = (v + zeta * omega * y) / wd;
    const nextY = exp * (y * cos + b * sin);
    const nextV = exp * ((b * wd - zeta * omega * y) * cos - (y * wd + zeta * omega * b) * sin);
    return [target + nextY, nextV];
  }

  if (zeta <= 1 + 1e-4) {
    const exp = Math.exp(-omega * dt);
    const b = v + omega * y;
    const nextY = exp * (y + b * dt);
    const nextV = exp * (b - omega * (y + b * dt));
    return [target + nextY, nextV];
  }

  const s = omega * Math.sqrt(zeta * zeta - 1);
  const r1 = -omega * zeta + s;
  const r2 = -omega * zeta - s;
  const c1 = (v - r2 * y) / (2 * s);
  const c2 = y - c1;
  const e1 = Math.exp(r1 * dt);
  const e2 = Math.exp(r2 * dt);
  const nextY = c1 * e1 + c2 * e2;
  const nextV = c1 * r1 * e1 + c2 * r2 * e2;
  return [target + nextY, nextV];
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

function resolveAdaptivePressScale(node: HTMLElement): number {
  const w = node.offsetWidth || 0;
  const h = node.offsetHeight || 0;
  const dim = Math.max(w, h);
  if (dim <= 0) return DEFAULT_PRESS_SCALE;
  if (dim <= 56) return 0.93;
  if (dim >= 240) return 0.97;
  const t = (dim - 56) / (240 - 56);
  return 0.93 + t * (0.97 - 0.93);
}

/** Svelte 5 action giving buttons/cards tactile press squish and optional drag pull / 3D tilt. */
export function squish(
  node: HTMLElement,
  opts: SquishOptions = {},
): { update(next?: SquishOptions): void; destroy(): void } {
  let options: SquishOptions = { ...opts };
  let pressed = false;
  let pointerId: number | null = null;
  let keyPressed: " " | "Enter" | null = null;
  let startX = 0;
  let startY = 0;

  let scaleX = 1;
  let velScaleX = 0;
  let targetScaleX = 1;

  let scaleY = 1;
  let velScaleY = 0;
  let targetScaleY = 1;

  let tx = 0;
  let velTx = 0;
  let targetTx = 0;

  let ty = 0;
  let velTy = 0;
  let targetTy = 0;

  let rx = 0;
  let velRx = 0;
  let targetRx = 0;

  let ry = 0;
  let velRy = 0;
  let targetRy = 0;

  let rafId: number | null = null;
  let lastTime = -1;

  function applyTransform(): void {
    const atRest =
      Math.abs(scaleX - 1) < EPSILON &&
      Math.abs(scaleY - 1) < EPSILON &&
      Math.abs(tx) < EPSILON &&
      Math.abs(ty) < EPSILON &&
      Math.abs(rx) < EPSILON &&
      Math.abs(ry) < EPSILON;
    if (atRest) {
      node.style.transform = "";
      return;
    }
    const parts: string[] = [];
    if (Math.abs(rx) >= EPSILON || Math.abs(ry) >= EPSILON) {
      parts.push(`perspective(600px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`);
    }
    if (Math.abs(tx) >= EPSILON || Math.abs(ty) >= EPSILON) {
      parts.push(`translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0)`);
    }
    const isotropic = Math.abs(scaleX - scaleY) < EPSILON;
    parts.push(
      isotropic
        ? `scale(${scaleX.toFixed(4)})`
        : `scaleX(${scaleX.toFixed(4)}) scaleY(${scaleY.toFixed(4)})`,
    );
    node.style.transform = parts.join(" ");
  }

  function stopLoop(): void {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    lastTime = -1;
    // Keep snapToRest registered while pressed so eco/suspension cleanup still resets settled holds.
    if (!pressed) {
      activePauseCallbacks.delete(snapToRest);
    }
  }

  function releaseSavedCapture(): void {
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
  }

  function snapToRest(): void {
    pressed = false;
    keyPressed = null;
    stopLoop();
    activePauseCallbacks.delete(snapToRest);
    if (node.dataset) delete node.dataset.pressed;
    releaseSavedCapture();
    scaleX = 1;
    velScaleX = 0;
    targetScaleX = 1;
    scaleY = 1;
    velScaleY = 0;
    targetScaleY = 1;
    tx = 0;
    velTx = 0;
    targetTx = 0;
    ty = 0;
    velTy = 0;
    targetTy = 0;
    rx = 0;
    velRx = 0;
    targetRx = 0;
    ry = 0;
    velRy = 0;
    targetRy = 0;
    node.style.transform = "";
  }

  function tick(now: number): void {
    rafId = null;
    const profile = currentPressProfile();
    const dt =
      (lastTime < 0 ? 1 / 60 : Math.min(MAX_FRAME_S, Math.max(0.001, (now - lastTime) / 1000))) *
      currentSpeedMultiplier();
    lastTime = now;

    [scaleX, velScaleX] = stepScalar(
      scaleX,
      velScaleX,
      targetScaleX,
      dt,
      profile.stiffness,
      profile.damping,
    );
    [scaleY, velScaleY] = stepScalar(
      scaleY,
      velScaleY,
      targetScaleY,
      dt,
      profile.stiffness,
      profile.damping,
    );
    [tx, velTx] = stepScalar(tx, velTx, targetTx, dt, profile.stiffness, profile.damping);
    [ty, velTy] = stepScalar(ty, velTy, targetTy, dt, profile.stiffness, profile.damping);
    // Always advance rotation springs so disabling tilt mid-animation never freezes
    // non-zero velocities above EPSILON in an infinite rAF loop.
    [rx, velRx] = stepScalar(rx, velRx, targetRx, dt, profile.stiffness, profile.damping);
    [ry, velRy] = stepScalar(ry, velRy, targetRy, dt, profile.stiffness, profile.damping);

    const settled =
      isSettled(scaleX, velScaleX, targetScaleX) &&
      isSettled(scaleY, velScaleY, targetScaleY) &&
      isSettled(tx, velTx, targetTx) &&
      isSettled(ty, velTy, targetTy) &&
      isSettled(rx, velRx, targetRx) &&
      isSettled(ry, velRy, targetRy);

    if (settled) {
      scaleX = targetScaleX;
      velScaleX = 0;
      scaleY = targetScaleY;
      velScaleY = 0;
      tx = targetTx;
      velTx = 0;
      ty = targetTy;
      velTy = 0;
      rx = targetRx;
      velRx = 0;
      ry = targetRy;
      velRy = 0;
      applyTransform();
      stopLoop();
      return;
    }

    applyTransform();
    scheduleFrame();
  }

  function resolveProfiledPressScale(): number {
    const profile = currentPressProfile();
    const baseScale = options.scale ?? resolveAdaptivePressScale(node);
    return 1 - (1 - baseScale) * profile.scaleMul;
  }

  function scheduleFrame(): void {
    if (rafId !== null) return;
    if (prefersReducedMotion() || isEcoMode() || typeof requestAnimationFrame !== "function") {
      scaleX = 1;
      velScaleX = 0;
      scaleY = 1;
      velScaleY = 0;
      tx = 0;
      velTx = 0;
      ty = 0;
      velTy = 0;
      rx = 0;
      velRx = 0;
      ry = 0;
      velRy = 0;
      applyTransform();
      stopLoop();
      return;
    }
    activePauseCallbacks.add(snapToRest);
    rafId = requestAnimationFrame(tick);
  }

  function updateTilt(clientX: number, clientY: number): void {
    if (!options.tilt || typeof node.getBoundingClientRect !== "function") {
      targetRx = 0;
      targetRy = 0;
      return;
    }
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.max(-1, Math.min(1, ((clientX - rect.left) / rect.width) * 2 - 1));
    const ny = Math.max(-1, Math.min(1, ((clientY - rect.top) / rect.height) * 2 - 1));
    targetRx = -ny * MAX_TILT_DEG;
    targetRy = nx * MAX_TILT_DEG;
  }

  function isControlDisabled(): boolean {
    if (options.disabled || currentPressProfile().disabled) return true;
    if ("disabled" in node && Boolean((node as HTMLButtonElement).disabled)) return true;
    if (typeof node.getAttribute === "function" && node.getAttribute("aria-disabled") === "true") {
      return true;
    }
    return false;
  }

  function onPointerDown(e: PointerEvent): void {
    if (isControlDisabled()) return;
    if (prefersReducedMotion() || isEcoMode()) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (pressed && pointerId !== null && e.pointerId !== pointerId) return;
    pressed = true;
    keyPressed = null;
    activePauseCallbacks.add(snapToRest);
    if (node.dataset) node.dataset.pressed = "true";
    pointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    const pressScale = resolveProfiledPressScale();
    targetScaleX = pressScale;
    targetScaleY = pressScale;
    targetTx = 0;
    targetTy = 0;
    updateTilt(e.clientX, e.clientY);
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
    if (!pressed || options.disabled) return;
    if (pointerId !== null && e.pointerId !== pointerId) return;
    if (options.tilt) updateTilt(e.clientX, e.clientY);
    if (!options.dragPull) {
      if (options.tilt) scheduleFrame();
      return;
    }
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    const pullX = Math.tanh(dx / 40) * MAX_DRAG_PULL_PX;
    const pullY = Math.tanh(dy / 40) * MAX_DRAG_PULL_PX;
    targetTx = pullX;
    targetTy = pullY;

    const pullDist = Math.hypot(pullX, pullY);
    const pullMag = Math.min(1, pullDist / MAX_DRAG_PULL_PX);
    if (pullMag < 0.02) {
      const pressScale = resolveProfiledPressScale();
      targetScaleX = pressScale;
      targetScaleY = pressScale;
    } else {
      const stretch = 1 + (MAX_JELLY_STRETCH - 1) * pullMag;
      const squash = Math.max(MIN_JELLY_SQUASH, 1 / stretch);
      const ux = Math.abs(pullX) / pullDist;
      const uy = Math.abs(pullY) / pullDist;
      const wx = ux * ux;
      const wy = uy * uy;
      targetScaleX = stretch * wx + squash * wy;
      targetScaleY = squash * wx + stretch * wy;
    }
    scheduleFrame();
  }

  function onPointerUp(e: PointerEvent): void {
    if (!pressed) return;
    if (pointerId !== null && e.pointerId !== pointerId) return;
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
      velScaleX += 0.16;
      velScaleY += 0.16;
    }
    targetScaleX = 1;
    targetScaleY = 1;
    targetTx = 0;
    targetTy = 0;
    targetRx = 0;
    targetRy = 0;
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

  function onKeyDown(e: KeyboardEvent): void {
    if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    const key = e.key === "Spacebar" ? " " : e.key;
    if (key !== " " && key !== "Enter") return;
    if (e.target && e.target !== node) return;
    if (isControlDisabled() || prefersReducedMotion() || isEcoMode()) return;
    if (pressed && pointerId !== null) return;
    pressed = true;
    keyPressed = key;
    activePauseCallbacks.add(snapToRest);
    if (node.dataset) node.dataset.pressed = "true";
    const pressScale = resolveProfiledPressScale();
    targetScaleX = pressScale;
    targetScaleY = pressScale;
    targetTx = 0;
    targetTy = 0;
    targetRx = 0;
    targetRy = 0;
    scheduleFrame();
  }

  function releaseKeyPress(withBounce: boolean): void {
    if (keyPressed === null) return;
    keyPressed = null;
    pressed = false;
    if (node.dataset) delete node.dataset.pressed;
    if (withBounce && !prefersReducedMotion() && !isEcoMode()) {
      velScaleX += 0.16;
      velScaleY += 0.16;
    }
    targetScaleX = 1;
    targetScaleY = 1;
    targetTx = 0;
    targetTy = 0;
    targetRx = 0;
    targetRy = 0;
    scheduleFrame();
  }

  function onKeyUp(e: KeyboardEvent): void {
    if (keyPressed === null) return;
    const key = e.key === "Spacebar" ? " " : e.key;
    if (key !== keyPressed) return;
    releaseKeyPress(true);
  }

  function onBlur(): void {
    if (keyPressed !== null) releaseKeyPress(false);
  }

  if (node.dataset) node.dataset.squishHost = "1";
  node.addEventListener("pointerdown", onPointerDown);
  node.addEventListener("pointermove", onPointerMove);
  node.addEventListener("pointerup", onPointerUp);
  node.addEventListener("pointerleave", onPointerLeave);
  node.addEventListener("pointercancel", onPointerCancel);
  node.addEventListener("lostpointercapture", onLostPointerCapture);
  node.addEventListener("keydown", onKeyDown);
  node.addEventListener("keyup", onKeyUp);
  node.addEventListener("blur", onBlur);

  const onMotionRestrictionChange = (): void => {
    if (prefersReducedMotion() || isEcoMode() || currentPressProfile().disabled) snapToRest();
  };
  const stopMotionPolicy = subscribeMotionPolicy(onMotionRestrictionChange);

  return {
    update(next: SquishOptions = {}) {
      const wasTilt = Boolean(options.tilt);
      options = { ...next };
      if (options.disabled) {
        snapToRest();
      } else if (wasTilt && !options.tilt) {
        targetRx = 0;
        targetRy = 0;
        if (Math.abs(rx) > 0.01 || Math.abs(ry) > 0.01) {
          scheduleFrame();
        }
      }
    },
    destroy() {
      stopMotionPolicy();
      snapToRest();
      if (node.dataset) delete node.dataset.squishHost;
      node.removeEventListener("pointerdown", onPointerDown);
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("pointerup", onPointerUp);
      node.removeEventListener("pointerleave", onPointerLeave);
      node.removeEventListener("pointercancel", onPointerCancel);
      node.removeEventListener("lostpointercapture", onLostPointerCapture);
      node.removeEventListener("keydown", onKeyDown);
      node.removeEventListener("keyup", onKeyUp);
      node.removeEventListener("blur", onBlur);
    },
  };
}

/** Drives an active selection pill along `"x"` (top tabs) or `"y"` (side folders) via compositor transforms. */
export function createPillSpring(
  container: HTMLElement,
  pill: HTMLElement,
  axis: "x" | "y" = "x",
  options?: { trail?: HTMLElement | null },
): {
  sync(target: HTMLElement | null, immediate?: boolean): void;
  setDragOffset(deltaMain: number, stretchFactor?: number): void;
  clearDragOffset(): void;
  setLift(lifted: boolean): void;
  throwWithVelocity(velocityMain: number): void;
  destroy(): void;
} {
  const trail = options?.trail ?? null;

  let pos = 0;
  let velPos = 0;
  let targetPos = 0;

  let crossPos = 0;
  let targetCross = 0;

  let scale = 1;
  let velScale = 0;
  let targetScale = 1;

  let lift = 0;
  let velLift = 0;
  let targetLift = 0;

  let trailPos = 0;
  let velTrail = 0;

  let dragOffset = 0;
  let dragStretch = 1;

  let baseSize = 0;
  let targetSize = 0;
  let targetCrossSize = 0;

  let hasSynced = false;
  let rafId: number | null = null;
  let lastTime = -1;

  pill.style.transformOrigin = "0 0";
  if (trail) {
    trail.style.transformOrigin = "0 0";
    trail.style.opacity = "0";
  }

  function applyPillTransform(): void {
    const effectivePos = pos + dragOffset;
    const velStretch = 1 + Math.min(0.14, Math.abs(velPos) * 0.00024);
    const stretch = Math.min(MAX_PILL_STRETCH, Math.max(velStretch, dragStretch));
    const liftMain = 1 + lift * 0.03;
    const liftCross = 1 + lift * 0.04;
    const totalMain = scale * stretch * liftMain;
    const crossSquash = (1 / Math.sqrt(stretch)) * liftCross;
    const atRestScale = Math.abs(totalMain - 1) < EPSILON && Math.abs(crossSquash - 1) < EPSILON;
    if (atRestScale) {
      pill.style.transform =
        axis === "x"
          ? `translate3d(${effectivePos.toFixed(2)}px, ${crossPos.toFixed(2)}px, 0)`
          : `translate3d(${crossPos.toFixed(2)}px, ${effectivePos.toFixed(2)}px, 0)`;
    } else {
      const mainOffset = -baseSize * scale * (stretch * liftMain - 1) * 0.5;
      const crossOffset = targetCrossSize * (1 - crossSquash) * 0.5;
      if (axis === "x") {
        pill.style.transform = `translate3d(${(effectivePos + mainOffset).toFixed(2)}px, ${(crossPos + crossOffset).toFixed(2)}px, 0) scaleX(${totalMain.toFixed(4)}) scaleY(${crossSquash.toFixed(4)})`;
      } else {
        pill.style.transform = `translate3d(${(crossPos + crossOffset).toFixed(2)}px, ${(effectivePos + mainOffset).toFixed(2)}px, 0) scaleY(${totalMain.toFixed(4)}) scaleX(${crossSquash.toFixed(4)})`;
      }
    }

    if (trail) {
      const trailOpacity = Math.min(0.4, Math.abs(velPos) * 0.00042 + lift * 0.14);
      trail.style.opacity = trailOpacity > 0.005 ? trailOpacity.toFixed(3) : "0";
      trail.style.transform =
        axis === "x"
          ? `translate3d(${trailPos.toFixed(2)}px, ${crossPos.toFixed(2)}px, 0)`
          : `translate3d(${crossPos.toFixed(2)}px, ${trailPos.toFixed(2)}px, 0)`;
    }
  }

  function commitRestDimensions(): void {
    if (targetSize > 0) {
      baseSize = targetSize;
      if (axis === "x") {
        pill.style.width = `${targetSize}px`;
        if (targetCrossSize > 0) pill.style.height = `${targetCrossSize}px`;
        if (trail) {
          trail.style.width = `${targetSize}px`;
          if (targetCrossSize > 0) trail.style.height = `${targetCrossSize}px`;
        }
      } else {
        pill.style.height = `${targetSize}px`;
        if (targetCrossSize > 0) pill.style.width = `${targetCrossSize}px`;
        if (trail) {
          trail.style.height = `${targetSize}px`;
          if (targetCrossSize > 0) trail.style.width = `${targetCrossSize}px`;
        }
      }
    }
    pos = targetPos;
    crossPos = targetCross;
    velPos = 0;
    scale = 1;
    velScale = 0;
    targetScale = 1;
    lift = targetLift;
    velLift = 0;
    trailPos = targetPos;
    velTrail = 0;
    dragOffset = 0;
    dragStretch = 1;
    pill.style.willChange = "auto";
    if (trail) {
      trail.style.willChange = "auto";
    }
    applyPillTransform();
    if (trail && targetLift === 0) {
      trail.style.opacity = "0";
    }
  }

  function stopLoop(): void {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    lastTime = -1;
    pill.style.willChange = "auto";
    if (trail) {
      trail.style.willChange = "auto";
      trail.style.opacity = "0";
    }
    if (targetLift === 0 && dragOffset === 0) {
      activePauseCallbacks.delete(pauseSnap);
    }
  }

  function pauseSnap(): void {
    targetLift = 0;
    lift = 0;
    velLift = 0;
    dragOffset = 0;
    dragStretch = 1;
    if (pill.dataset) delete pill.dataset.lifted;
    stopLoop();
    activePauseCallbacks.delete(pauseSnap);
    if (hasSynced) commitRestDimensions();
  }

  function tick(now: number): void {
    rafId = null;
    const dt =
      (lastTime < 0 ? 1 / 60 : Math.min(MAX_FRAME_S, Math.max(0.001, (now - lastTime) / 1000))) *
      currentSpeedMultiplier();
    lastTime = now;

    [pos, velPos] = stepScalar(pos, velPos, targetPos, dt, PILL_STIFFNESS, PILL_DAMPING);
    [scale, velScale] = stepScalar(scale, velScale, targetScale, dt, PILL_STIFFNESS, PILL_DAMPING);
    [lift, velLift] = stepScalar(lift, velLift, targetLift, dt, PILL_STIFFNESS * 0.9, PILL_DAMPING);
    if (trail) {
      [trailPos, velTrail] = stepScalar(
        trailPos,
        velTrail,
        targetPos,
        dt,
        PILL_STIFFNESS * 0.58,
        PILL_DAMPING * 0.96,
      );
    }

    const trailSettled = !trail || isSettled(trailPos, velTrail, targetPos, POS_EPSILON, VEL_EPSILON);
    if (
      isSettled(pos, velPos, targetPos, POS_EPSILON, VEL_EPSILON) &&
      isSettled(scale, velScale, targetScale) &&
      isSettled(lift, velLift, targetLift) &&
      trailSettled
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
    if (trail) trail.style.willChange = "transform, opacity";
    activePauseCallbacks.add(pauseSnap);
    rafId = requestAnimationFrame(tick);
  }

  function measureViaOffset(
    target: HTMLElement,
    root: HTMLElement,
  ): { x: number; y: number; w: number; h: number } | null {
    const w = target.offsetWidth;
    const h = target.offsetHeight;
    if (!(w > 0 || h > 0)) return null;
    if (target.offsetParent === root) {
      return { x: target.offsetLeft, y: target.offsetTop, w, h };
    }
    let x = 0;
    let y = 0;
    let cur: HTMLElement | null = target;
    for (let guard = 0; cur && guard < 16; guard += 1) {
      x += cur.offsetLeft;
      y += cur.offsetTop;
      const parent = cur.offsetParent as HTMLElement | null;
      if (!parent) return null;
      if (parent === root) return { x, y, w, h };
      x += parent.clientLeft - parent.scrollLeft;
      y += parent.clientTop - parent.scrollTop;
      cur = parent;
    }
    return null;
  }

  function measureTarget(target: HTMLElement): {
    mainPos: number;
    cross: number;
    mainSize: number;
    crossSize: number;
  } {
    const viaOffset = measureViaOffset(target, container);
    if (viaOffset) {
      const { x, y, w, h } = viaOffset;
      return axis === "x"
        ? { mainPos: x, cross: y, mainSize: w, crossSize: h }
        : { mainPos: y, cross: x, mainSize: h, crossSize: w };
    }
    const tRect = target.getBoundingClientRect();
    const cRect = container.getBoundingClientRect();
    const hasRect = tRect.width > 0 || tRect.height > 0;
    if (hasRect) {
      const host =
        typeof container.closest === "function"
          ? container.closest<HTMLElement>("[data-win-scale]")
          : null;
      const rawZoom = host ? Number(host.dataset?.winScale) : 1;
      const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
      const x = (tRect.left - cRect.left) / zoom + container.scrollLeft;
      const y = (tRect.top - cRect.top) / zoom + container.scrollTop;
      const w = tRect.width / zoom;
      const h = tRect.height / zoom;
      return axis === "x"
        ? { mainPos: x, cross: y, mainSize: w, crossSize: h }
        : { mainPos: y, cross: x, mainSize: h, crossSize: w };
    }
    const x = target.offsetLeft;
    const y = target.offsetTop;
    const w = target.offsetWidth;
    const h = target.offsetHeight;
    return axis === "x"
      ? { mainPos: x, cross: y, mainSize: w, crossSize: h }
      : { mainPos: y, cross: x, mainSize: h, crossSize: w };
  }

  const stopMotionPolicy = subscribeMotionPolicy((snapshot) => {
    if (snapshot.restricted) pauseSnap();
  });

  return {
    sync(target: HTMLElement | null, immediate = false) {
      if (!target) {
        dragOffset = 0;
        dragStretch = 1;
        targetLift = 0;
        lift = 0;
        velLift = 0;
        delete pill.dataset.lifted;
        stopLoop();
        pill.style.opacity = "0";
        if (trail) trail.style.opacity = "0";
        return;
      }

      if (dragOffset !== 0) {
        pos += dragOffset;
        dragOffset = 0;
      }
      dragStretch = 1;

      const m = measureTarget(target);
      if (m.mainSize <= 0 || m.crossSize <= 0) {
        dragOffset = 0;
        dragStretch = 1;
        targetLift = 0;
        lift = 0;
        velLift = 0;
        delete pill.dataset.lifted;
        stopLoop();
        pill.style.opacity = "0";
        if (trail) trail.style.opacity = "0";
        return;
      }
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
      activePauseCallbacks.add(pauseSnap);
      applyPillTransform();
    },
    clearDragOffset() {
      pos += dragOffset;
      dragOffset = 0;
      dragStretch = 1;
      if (hasSynced) {
        scheduleFrame();
      } else {
        pos = 0;
        pill.style.willChange = "auto";
        activePauseCallbacks.delete(pauseSnap);
        applyPillTransform();
      }
    },
    setLift(lifted: boolean) {
      const next = lifted ? 1 : 0;
      if (lifted) pill.dataset.lifted = "true";
      else delete pill.dataset.lifted;
      if (targetLift === next) return;
      targetLift = next;
      if (!hasSynced) return;
      if (prefersReducedMotion() || isEcoMode()) {
        lift = targetLift;
        velLift = 0;
        applyPillTransform();
        return;
      }
      scheduleFrame();
    },
    throwWithVelocity(velocityMain: number) {
      if (!Number.isFinite(velocityMain) || !hasSynced) return;
      if (prefersReducedMotion() || isEcoMode()) return;
      velPos = Math.max(-1100, Math.min(1100, velocityMain * 0.55));
      scheduleFrame();
    },
    destroy() {
      stopMotionPolicy();
      delete pill.dataset.lifted;
      stopLoop();
      activePauseCallbacks.delete(pauseSnap);
    },
  };
}

/** Cancels every active spring rAF loop and snaps controls cleanly to rest. */
export function pauseAllSprings(): void {
  const callbacks = [...activePauseCallbacks];
  activePauseCallbacks.clear();
  for (const pause of callbacks) pause();
}
