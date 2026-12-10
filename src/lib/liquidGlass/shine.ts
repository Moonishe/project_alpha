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
      ds.hq === "false" ||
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

  function onPointerLeave() {
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    delete node.dataset.shining;
  }

  const onRestrictionChange = () => {
    if (!enabled()) onPointerLeave();
  };
  let rootObserver: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined" && document.documentElement) {
    rootObserver = new MutationObserver(onRestrictionChange);
    rootObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reduced-motion", "data-motion", "data-eco", "data-bg-idle", "data-hq", "data-touch-shine"],
    });
  }
  let reducedMql: MediaQueryList | null = null;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      reducedMql = window.matchMedia("(prefers-reduced-motion: reduce)");
      reducedMql.addEventListener?.("change", onRestrictionChange);
    } catch {
      reducedMql = null;
    }
  }

  node.addEventListener("pointermove", onPointerMove, { passive: true });
  node.addEventListener("pointerleave", onPointerLeave, { passive: true });
  node.addEventListener("pointercancel", onPointerLeave, { passive: true });

  return {
    destroy() {
      rootObserver?.disconnect();
      reducedMql?.removeEventListener?.("change", onRestrictionChange);
      onPointerLeave();
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("pointerleave", onPointerLeave);
      node.removeEventListener("pointercancel", onPointerLeave);
      node.classList.remove("glass-shine-host");
    },
  };
}
