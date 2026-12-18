import { isMotionRestricted, subscribeMotionPolicy } from "./motionPolicy";

const SHINE_RADIUS_PX = 110;
const SHINE_SIZE_PX = SHINE_RADIUS_PX * 2;
const DARK_SHINE_GRADIENT = "radial-gradient(circle, rgba(255, 255, 255, 0.14), transparent 70%)";
const LIGHT_SHINE_GRADIENT =
  "radial-gradient(circle, color-mix(in srgb, var(--accent) 16%, rgba(255, 255, 255, 0.45)), transparent 70%)";

/**
 * Lightweight cursor-following specular shine overlay for Glass Touch.
 * Uses a composited highlight child layer positioned via `transform: translate3d(...)`
 * at most once per animation frame, avoiding per-frame `radial-gradient` repaints.
 */
export function glassShine(node: HTMLElement): { destroy(): void } {
  node.classList.add("glass-shine-host");
  let rafId = 0;
  let lastX = 0;
  let lastY = 0;
  let layer: HTMLSpanElement | null = null;
  let appliedTheme: string | undefined;

  function enabled(): boolean {
    if (typeof document === "undefined") return false;
    const ds = document.documentElement.dataset;
    if (ds.touchShine !== "on" || ds.hq === "false") return false;
    return !isMotionRestricted();
  }

  function applyLayerTheme(el: HTMLSpanElement): void {
    const theme = typeof document !== "undefined" ? document.documentElement.dataset.theme : undefined;
    if (theme === appliedTheme && el.style.backgroundImage) return;
    appliedTheme = theme;
    el.style.backgroundImage = theme === "light" ? LIGHT_SHINE_GRADIENT : DARK_SHINE_GRADIENT;
  }

  function ensureLayer(): HTMLSpanElement {
    if (layer) return layer;
    const el = document.createElement("span");
    el.className = "glass-shine-layer";
    el.setAttribute("aria-hidden", "true");
    el.style.position = "absolute";
    el.style.left = "0";
    el.style.top = "0";
    el.style.width = `${SHINE_SIZE_PX}px`;
    el.style.height = `${SHINE_SIZE_PX}px`;
    el.style.borderRadius = "50%";
    el.style.pointerEvents = "none";
    el.style.zIndex = "1";
    el.style.opacity = "0";
    el.style.transformOrigin = "center center";
    el.style.transition = "opacity calc(160ms * var(--anim-speed-scale, 1)) ease";
    applyLayerTheme(el);
    node.appendChild(el);
    layer = el;
    return el;
  }

  function hideLayer(): void {
    delete node.dataset.shining;
    if (layer) {
      layer.style.opacity = "0";
      layer.style.willChange = "auto";
    }
  }

  function applyShine(): void {
    rafId = 0;
    if (!enabled()) {
      hideLayer();
      return;
    }
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      hideLayer();
      return;
    }
    const el = ensureLayer();
    applyLayerTheme(el);
    const tx = lastX - rect.left - SHINE_RADIUS_PX;
    const ty = lastY - rect.top - SHINE_RADIUS_PX;
    el.style.willChange = "transform, opacity";
    el.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0)`;
    el.style.opacity = "1";
  }

  function onPointerMove(event: PointerEvent): void {
    if (!enabled()) {
      onPointerLeave();
      return;
    }
    lastX = event.clientX;
    lastY = event.clientY;
    if (!rafId && typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(applyShine);
    }
  }

  function onPointerLeave(): void {
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    hideLayer();
  }

  const stopMotionPolicy = subscribeMotionPolicy(() => {
    if (!enabled()) {
      onPointerLeave();
    } else if (layer) {
      applyLayerTheme(layer);
    }
  });

  node.addEventListener("pointermove", onPointerMove, { passive: true });
  node.addEventListener("pointerleave", onPointerLeave, { passive: true });
  node.addEventListener("pointercancel", onPointerLeave, { passive: true });

  return {
    destroy() {
      stopMotionPolicy();
      onPointerLeave();
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("pointerleave", onPointerLeave);
      node.removeEventListener("pointercancel", onPointerLeave);
      if (layer) {
        layer.remove();
        layer = null;
      }
      node.classList.remove("glass-shine-host");
    },
  };
}
