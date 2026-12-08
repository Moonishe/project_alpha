/**
 * Lightweight cursor-following specular shine overlay for Glass Touch.
 * Uses CSS variables (`--shine-x`, `--shine-y`) updated at most once per animation frame.
 */
export function glassShine(node: HTMLElement): { destroy(): void } {
  node.classList.add("glass-shine-host");
  let rafId = 0;
  let lastX = 0;
  let lastY = 0;

  function enabled(): boolean {
    if (typeof document === "undefined") return false;
    const ds = document.documentElement.dataset;
    if (
      ds.touchShine !== "on" ||
      ds.eco === "true" ||
      ds.bgIdle === "true" ||
      ds.reducedMotion === "true"
    ) {
      return false;
    }
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      try {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
      } catch {
        // Ignore matchMedia errors in test environments.
      }
    }
    return true;
  }

  function applyShine() {
    rafId = 0;
    if (!enabled()) {
      delete node.dataset.shining;
      return;
    }
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      delete node.dataset.shining;
      return;
    }
    node.style.setProperty("--shine-x", `${(lastX - rect.left).toFixed(1)}px`);
    node.style.setProperty("--shine-y", `${(lastY - rect.top).toFixed(1)}px`);
    node.dataset.shining = "true";
  }

  function onPointerMove(event: PointerEvent) {
    if (!enabled()) return;
    lastX = event.clientX;
    lastY = event.clientY;
    if (!rafId && typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(applyShine);
    }
  }

  function onPointerLeave() {
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    delete node.dataset.shining;
  }

  node.addEventListener("pointermove", onPointerMove, { passive: true });
  node.addEventListener("pointerleave", onPointerLeave, { passive: true });
  node.addEventListener("pointercancel", onPointerLeave, { passive: true });

  return {
    destroy() {
      onPointerLeave();
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("pointerleave", onPointerLeave);
      node.removeEventListener("pointercancel", onPointerLeave);
      node.classList.remove("glass-shine-host");
    },
  };
}
