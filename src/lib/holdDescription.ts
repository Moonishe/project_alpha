export type HoldDescriptionRect = {
  left: number;
  top: number;
  width: number;
  height: number;
  bottom: number;
  right: number;
};

export type HoldDescriptionPayload = {
  title?: string;
  text: string;
  rect: HoldDescriptionRect;
};

export type HoldDescriptionOptions = {
  title?: string;
  text?: string;
  delayMs?: number;
  disabled?: boolean;
  onshow?: (payload: HoldDescriptionPayload) => void;
};

const DEADZONE_MS = 180;
const DEFAULT_HOLD_DELAY_MS = 1100;
const MOVE_CANCEL_PX = 8;
const SWALLOW_SAFETY_MS = 400;
const SKIP_TARGET_SELECTOR = "input[type=range], .os-range, select, textarea, .os-btn-skip-hold";

function toPlainRect(domRect: DOMRect): HoldDescriptionRect {
  return {
    left: domRect.left,
    top: domRect.top,
    width: domRect.width,
    height: domRect.height,
    bottom: domRect.bottom,
    right: domRect.right,
  };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.tagName === "TEXTAREA" || target.tagName === "SELECT") return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (target.tagName === "INPUT") {
    const type = (target.getAttribute("type") ?? "text").toLowerCase();
    return !["checkbox", "radio", "button", "submit", "reset", "range"].includes(type);
  }
  return false;
}

/**
 * Svelte action that shows a floating description popover after a sustained press-and-hold
 * (with deadzone visual feedback and post-hold click suppression) or via `F1` / `?`.
 */
export function holdDescription(
  node: HTMLElement,
  opts: HoldDescriptionOptions = {},
): {
  update: (next?: HoldDescriptionOptions) => void;
  destroy: () => void;
} {
  let current: HoldDescriptionOptions = { ...opts };
  let deadzoneTimer: ReturnType<typeof setTimeout> | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let swallowTimer: ReturnType<typeof setTimeout> | null = null;
  let swallowNextClick = false;
  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;

  function syncAttributes(): void {
    const text = current.text ?? "";
    if (text.length > 0) {
      node.dataset.hasHoldDesc = "true";
      node.dataset.searchNotes = text;
      node.setAttribute("aria-description", text);
    } else {
      delete node.dataset.hasHoldDesc;
      delete node.dataset.searchNotes;
      node.removeAttribute("aria-description");
    }
  }

  function clearHoldTimers(): void {
    if (deadzoneTimer !== null) {
      clearTimeout(deadzoneTimer);
      deadzoneTimer = null;
    }
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    activePointerId = null;
    delete node.dataset.holding;
  }

  function clearSwallow(): void {
    swallowNextClick = false;
    if (swallowTimer !== null) {
      clearTimeout(swallowTimer);
      swallowTimer = null;
    }
  }

  function triggerShow(): void {
    if (!current.text || !current.onshow) return;
    current.onshow({
      title: current.title,
      text: current.text,
      rect: toPlainRect(node.getBoundingClientRect()),
    });
  }

  function onPointerDown(e: PointerEvent): void {
    if (current.disabled || !current.text || !current.onshow) return;
    if (e.pointerType !== "touch" && e.button !== 0) return;
    const targetEl = e.target instanceof Element ? e.target : null;
    if (targetEl?.closest(SKIP_TARGET_SELECTOR)) return;

    clearHoldTimers();
    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;

    deadzoneTimer = setTimeout(() => {
      deadzoneTimer = null;
      if (activePointerId !== null) {
        node.dataset.holding = "true";
      }
    }, DEADZONE_MS);

    const delayMs = current.delayMs ?? DEFAULT_HOLD_DELAY_MS;
    holdTimer = setTimeout(() => {
      holdTimer = null;
      clearHoldTimers();
      clearSwallow();
      swallowNextClick = true;
      swallowTimer = setTimeout(() => {
        swallowTimer = null;
        swallowNextClick = false;
      }, SWALLOW_SAFETY_MS);
      triggerShow();
    }, delayMs);
  }

  function onPointerMove(e: PointerEvent): void {
    if (activePointerId === null) return;
    if (e.pointerId !== activePointerId) return;
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > MOVE_CANCEL_PX) {
      clearHoldTimers();
    }
  }

  function onPointerEnd(e: PointerEvent): void {
    if (activePointerId === null) return;
    if (e.type === "pointerup" && e.pointerId !== activePointerId) return;
    clearHoldTimers();
  }

  function onClickCapture(e: MouseEvent): void {
    if (!swallowNextClick) return;
    clearSwallow();
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (current.disabled || !current.text || !current.onshow) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key !== "F1" && e.key !== "?") return;
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    triggerShow();
  }

  syncAttributes();
  node.addEventListener("pointerdown", onPointerDown);
  node.addEventListener("pointermove", onPointerMove);
  node.addEventListener("pointerup", onPointerEnd);
  node.addEventListener("pointercancel", onPointerEnd);
  node.addEventListener("pointerleave", onPointerEnd);
  node.addEventListener("click", onClickCapture, true);
  node.addEventListener("keydown", onKeyDown);

  return {
    update(next: HoldDescriptionOptions = {}) {
      current = { ...next };
      syncAttributes();
      if (current.disabled || !current.text) {
        clearHoldTimers();
      }
    },
    destroy() {
      clearHoldTimers();
      clearSwallow();
      node.removeEventListener("pointerdown", onPointerDown);
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("pointerup", onPointerEnd);
      node.removeEventListener("pointercancel", onPointerEnd);
      node.removeEventListener("pointerleave", onPointerEnd);
      node.removeEventListener("click", onClickCapture, true);
      node.removeEventListener("keydown", onKeyDown);
    },
  };
}
