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

export function touchRippleFx(node: HTMLElement, enabled: boolean) {
  let isEnabled = enabled;
  const active: HTMLSpanElement[] = [];

  const cleanupNode = (el: HTMLSpanElement) => {
    const idx = active.indexOf(el);
    if (idx !== -1) active.splice(idx, 1);
    el.remove();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!isEnabled || event.button !== 0 || motionBlocked()) return;
    if (active.length >= MAX_ACTIVE_RIPPLES) {
      const oldest = active.shift();
      oldest?.remove();
    }
    const ripple = document.createElement("span");
    ripple.className = "ox-touch-ripple";
    ripple.setAttribute("aria-hidden", "true");
    ripple.style.left = `${event.clientX}px`;
    ripple.style.top = `${event.clientY}px`;
    active.push(ripple);
    document.body.appendChild(ripple);

    const timer = window.setTimeout(() => cleanupNode(ripple), 520);
    ripple.addEventListener(
      "animationend",
      () => {
        window.clearTimeout(timer);
        cleanupNode(ripple);
      },
      { once: true },
    );
  };

  node.addEventListener("pointerdown", onPointerDown, { passive: true });

  return {
    update(nextEnabled: boolean) {
      isEnabled = nextEnabled;
      if (!isEnabled && active.length > 0) {
        for (const el of active.splice(0)) el.remove();
      }
    },
    destroy() {
      node.removeEventListener("pointerdown", onPointerDown);
      for (const el of active.splice(0)) el.remove();
    },
  };
}
