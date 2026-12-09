/**
 * Opt-in Fluid Liquid Glass click/tap ripple effect (adapted from animtou).
 *
 * Performance & accessibility invariants:
 * - Strictly composite-only animation (`transform` + `opacity`).
 * - Hard-capped pool of at most 6 active ripple nodes so RAM stays flat.
 * - Automatically inert when disabled, under `data-reduced-motion="true"`,
 *   `data-eco="true"`, `data-bg-idle="true"`, or OS `prefers-reduced-motion`.
 */

const MAX_ACTIVE_RIPPLES = 6;

function motionBlocked(): boolean {
  if (typeof document === "undefined") return true;
  const root = document.documentElement;
  if (
    root.dataset.reducedMotion === "true" ||
    root.dataset.eco === "true" ||
    root.dataset.bgIdle === "true"
  ) {
    return true;
  }
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

type RippleRecord = {
  el: HTMLSpanElement;
  timer: number;
  onDone: () => void;
};

function readAnimSpeedScale(): number {
  if (typeof document === "undefined") return 1;
  const parsed = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--anim-speed-scale"),
  );
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(4, parsed) : 1;
}

export function touchRippleFx(node: HTMLElement, enabled: boolean) {
  let isEnabled = enabled;
  const active: RippleRecord[] = [];

  const cleanupRecord = (rec: RippleRecord) => {
    window.clearTimeout(rec.timer);
    rec.el.removeEventListener("animationend", rec.onDone);
    rec.el.removeEventListener("animationcancel", rec.onDone);
    const idx = active.indexOf(rec);
    if (idx !== -1) active.splice(idx, 1);
    rec.el.remove();
  };

  const clearAll = () => {
    for (const rec of active.splice(0)) {
      window.clearTimeout(rec.timer);
      rec.el.removeEventListener("animationend", rec.onDone);
      rec.el.removeEventListener("animationcancel", rec.onDone);
      rec.el.remove();
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!isEnabled || event.button !== 0 || motionBlocked()) return;
    if (active.length >= MAX_ACTIVE_RIPPLES) {
      const oldest = active[0];
      if (oldest) cleanupRecord(oldest);
    }
    const ripple = document.createElement("span");
    ripple.className = "ox-touch-ripple";
    ripple.setAttribute("aria-hidden", "true");
    ripple.style.left = `${event.clientX}px`;
    ripple.style.top = `${event.clientY}px`;
    document.body.appendChild(ripple);

    const fallbackMs = Math.round(520 * readAnimSpeedScale()) + 80;
    const rec: RippleRecord = {
      el: ripple,
      timer: 0,
      onDone: () => cleanupRecord(rec),
    };
    rec.timer = window.setTimeout(rec.onDone, fallbackMs);
    ripple.addEventListener("animationend", rec.onDone, { once: true });
    ripple.addEventListener("animationcancel", rec.onDone, { once: true });
    active.push(rec);
  };

  node.addEventListener("pointerdown", onPointerDown, { passive: true });

  return {
    update(nextEnabled: boolean) {
      isEnabled = nextEnabled;
      if (!isEnabled && active.length > 0) {
        clearAll();
      }
    },
    destroy() {
      node.removeEventListener("pointerdown", onPointerDown);
      clearAll();
    },
  };
}
