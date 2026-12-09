import { lookupFeatureDescription } from "./featureDescriptions";
import { showHoldDescription } from "./holdDescriptionState.svelte";

export type HoldDescriptionRect = {
  left: number;
  top: number;
  width: number;
  height: number;
  bottom: number;
  right: number;
};

export type HoldDescriptionPointer = {
  x: number;
  y: number;
};

export type HoldDescriptionPayload = {
  title?: string;
  text: string;
  rect: HoldDescriptionRect;
  pointer?: HoldDescriptionPointer;
};

export type HoldPopoverLayout = {
  left: number;
  top: number;
  maxW: number;
  maxH: number;
  placement: "below" | "above";
};

function clampNum(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  if (hi <= lo) return lo;
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Computes viewport-safe fixed coordinates for a hold-description popover.
 * Anchors near the user's cursor on wide/tall elements, flips above/below based on
 * actual measured height (with a text-length pre-paint estimate), and strictly clamps
 * within the viewport margins so popovers never clip offscreen or under modals.
 */
export function computeHoldPopoverLayout(
  item: HoldDescriptionPayload,
  measuredW: number,
  measuredH: number,
  viewportW: number,
  viewportH: number,
): HoldPopoverLayout {
  const vw = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 1024;
  const vh = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 768;
  const margin = Math.min(12, Math.max(4, Math.floor(Math.min(vw, vh) * 0.08)));
  const gap = 10;
  const maxW = Math.min(340, Math.max(1, vw - margin * 2));
  const maxH = Math.max(1, vh - margin * 2);

  const charsPerLine = Math.max(22, Math.floor((maxW - 28) / 7.1));
  const estBodyLines = Math.max(1, Math.ceil((item.text?.length ?? 0) / charsPerLine));
  const estTitleLines = item.title ? Math.max(1, Math.ceil(item.title.length / Math.max(16, charsPerLine - 6))) : 0;
  const estH = Math.min(maxH, Math.max(84, 34 + estTitleLines * 20 + estBodyLines * 19));

  const popW = Number.isFinite(measuredW) && measuredW > 0 ? Math.min(maxW, Math.ceil(measuredW)) : maxW;
  const popH = Number.isFinite(measuredH) && measuredH > 0 ? Math.min(maxH, Math.ceil(measuredH)) : estH;

  const hasPointer =
    item.pointer !== undefined &&
    Number.isFinite(item.pointer.x) &&
    Number.isFinite(item.pointer.y) &&
    (item.pointer.x > 0 || item.pointer.y > 0);
  const px = hasPointer ? clampNum(item.pointer!.x, margin, vw - margin) : 0;
  const py = hasPointer ? clampNum(item.pointer!.y, margin, vh - margin) : 0;

  const hasRect =
    Number.isFinite(item.rect.width) &&
    Number.isFinite(item.rect.height) &&
    (item.rect.width > 0 || item.rect.height > 0);

  if (!hasRect) {
    const rawLeft = hasPointer ? px - popW * 0.42 : (vw - popW) * 0.5;
    const rawTop = hasPointer ? py + gap : vh * 0.32;
    const left = clampNum(rawLeft, margin, vw - popW - margin);
    const placement: "below" | "above" = rawTop + popH <= vh - margin ? "below" : "above";
    const top =
      placement === "below"
        ? clampNum(rawTop, margin, vh - popH - margin)
        : clampNum(hasPointer ? py - gap - popH : rawTop, margin, vh - popH - margin);
    return {
      left: Math.round(left),
      top: Math.round(top),
      maxW: Math.round(maxW),
      maxH: Math.round(maxH),
      placement,
    };
  }

  // Intersect partially scrolled elements with the visible viewport.
  const visLeft = clampNum(item.rect.left, 0, vw);
  const visRight = clampNum(item.rect.right, visLeft, vw);
  const visTop = clampNum(item.rect.top, 0, vh);
  const visBottom = clampNum(item.rect.bottom, visTop, vh);
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;

  // Horizontally: follow cursor on wide setting rows so the card appears right where the user pressed.
  let rawLeft: number;
  if (hasPointer && visW > popW + 24) {
    const cursorLeft = px - popW * 0.4;
    const rowMin = Math.max(margin, visLeft);
    const rowMax = Math.min(vw - popW - margin, visRight - popW);
    rawLeft = rowMax >= rowMin ? clampNum(cursorLeft, rowMin, rowMax) : cursorLeft;
  } else if (visW > 0) {
    rawLeft = visLeft + (visW - popW) * 0.5;
  } else {
    rawLeft = item.rect.left;
  }
  const left = clampNum(rawLeft, margin, vw - popW - margin);

  // Vertically: anchor around cursor on tall container blocks so popover never jumps far away.
  const anchorTop = hasPointer && visH > 140 ? Math.max(visTop, py - 18) : visTop;
  const anchorBottom = hasPointer && visH > 140 ? Math.min(visBottom, py + 18) : visBottom;

  const spaceBelow = vh - margin - (anchorBottom + gap);
  const spaceAbove = anchorTop - gap - margin;
  let placement: "below" | "above";
  if (spaceBelow >= popH) {
    placement = "below";
  } else if (spaceAbove >= popH) {
    placement = "above";
  } else {
    placement = spaceAbove > spaceBelow ? "above" : "below";
  }

  const rawTop = placement === "below" ? anchorBottom + gap : anchorTop - gap - popH;
  const top = clampNum(rawTop, margin, vh - popH - margin);

  return {
    left: Math.round(left),
    top: Math.round(top),
    maxW: Math.round(maxW),
    maxH: Math.round(maxH),
    placement,
  };
}

export type HoldDescriptionOptions = {
  title?: string;
  text?: string;
  delayMs?: number;
  disabled?: boolean;
  onshow?: (payload: HoldDescriptionPayload) => void;
};

export type HoldDescriptionScopeOptions = {
  delayMs?: number;
  disabled?: boolean;
  onshow?: (payload: HoldDescriptionPayload) => void;
};

const DEADZONE_MS = 140;
const DEFAULT_HOLD_DELAY_MS = 650;
const MOVE_CANCEL_PX = 8;
const SWALLOW_SAFETY_MS = 450;
const SWALLOW_HELD_MAX_MS = 10_000;
const SKIP_TARGET_SELECTOR = [
  "input[type=range]",
  'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"])',
  ".os-range",
  "select",
  "textarea",
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  ".os-btn-skip-hold",
  '[data-skip-hold-desc="true"]',
  ".drag-handle",
  ".ox-fw-handle",
].join(", ");

const SCOPE_CANDIDATE_SELECTOR = [
  "[data-hold-desc]",
  ".pref-row",
  ".pref-block",
  ".action-row",
  ".rail-tab",
  ".preset-chip",
  ".pm-set-row",
  ".pm-perm-row",
  ".pm-safe-toggle",
  ".pm-guard-btn",
  ".drawer-nav-item",
  ".empty-action",
  ".header-icon-btn",
  ".cleaner-icon-btn",
  ".search-btn",
  ".local-channels-btn",
  ".folders-manage-btn",
  ".hub-deeplink-btn",
  ".fb-btn",
  ".composer-pill button",
  ".attach",
  ".tile",
  ".net-head",
  ".sec-row",
  ".tr-row",
  ".header-unread-pill",
  ".pin-all",
  ".floating-day",
  ".audio-mini-player button",
  "header button.icon",
].join(", ");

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

function cleanText(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/g, " ").trim();
}

function extractElementTitle(el: HTMLElement): string {
  const explicit = cleanText(el.dataset.holdTitle);
  if (explicit) return explicit;

  const headings = el.querySelectorAll<HTMLElement>(
    ".pref-title, .action-title, .tr-title, .sec-title, .seg-label, .field-label, .rail-tab-label, .pm-set-title, .pm-perm-title",
  );
  for (const heading of headings) {
    const owner = heading.closest<HTMLElement>(SCOPE_CANDIDATE_SELECTOR);
    if (owner && owner !== el) continue;
    const t = cleanText(heading.textContent);
    if (t) return t;
  }

  const aria = cleanText(el.getAttribute("aria-label"));
  if (aria) return aria;

  const titleAttr = cleanText(el.getAttribute("title"));
  if (titleAttr) return titleAttr;

  // For simple buttons/chips/tabs with short direct text content.
  if (
    el.tagName === "BUTTON" ||
    el.classList.contains("rail-tab") ||
    el.classList.contains("preset-chip") ||
    el.classList.contains("drawer-nav-item") ||
    el.classList.contains("tile")
  ) {
    const t = cleanText(el.textContent);
    if (t.length >= 2 && t.length <= 80) return t;
  }
  return "";
}

function extractInlineNote(el: HTMLElement, title: string): string {
  const noteEls = el.querySelectorAll<HTMLElement>(
    ".pref-note, .tr-note, .sec-note, .action-desc, .pm-set-desc, .pm-perm-desc",
  );
  for (const noteEl of noteEls) {
    const owner = noteEl.closest<HTMLElement>(SCOPE_CANDIDATE_SELECTOR);
    if (owner && owner !== el) continue;
    const t = cleanText(noteEl.textContent);
    if (t && t.toLowerCase() !== title.toLowerCase()) return t;
  }
  const titleAttr = cleanText(el.getAttribute("title"));
  if (titleAttr && titleAttr.length >= 16 && titleAttr.toLowerCase() !== title.toLowerCase()) {
    return titleAttr;
  }
  return "";
}

export function resolveElementHoldDescription(
  el: HTMLElement,
): { title?: string; text: string } | null {
  if (el.dataset.skipHoldDesc === "true" || el.closest('[data-skip-hold-desc="true"]')) {
    return null;
  }

  const title = extractElementTitle(el);
  const explicitDesc = cleanText(el.dataset.holdDesc);
  if (explicitDesc) {
    return { title: title || undefined, text: explicitDesc };
  }

  // Prefer curated human-readable Russian catalog over terse inline notes.
  const fromCatalog =
    lookupFeatureDescription(title) ??
    lookupFeatureDescription(el.getAttribute("aria-label")) ??
    lookupFeatureDescription(el.getAttribute("title"));
  if (fromCatalog) {
    return { title: title || undefined, text: fromCatalog };
  }

  const note = extractInlineNote(el, title);
  if (note) {
    return { title: title || undefined, text: note };
  }

  return null;
}

/**
 * Svelte action that shows a floating description popover after a sustained LMB press-and-hold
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
  let holdTriggered = false;
  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;

  function syncAttributes(): void {
    const text = current.text ?? "";
    if (text.length > 0) {
      if (node.dataset.hasHoldDesc !== "true") node.dataset.hasHoldDesc = "true";
      if (node.dataset.holdExplicit !== "true") node.dataset.holdExplicit = "true";
      if (node.dataset.searchNotes !== text) node.dataset.searchNotes = text;
      if (node.getAttribute("aria-description") !== text) {
        node.setAttribute("aria-description", text);
      }
    } else {
      delete node.dataset.hasHoldDesc;
      delete node.dataset.holdExplicit;
      delete node.dataset.searchNotes;
      node.removeAttribute("aria-description");
    }
  }

  function detachWindowEnd(): void {
    window.removeEventListener("pointerup", onPointerEnd, true);
    window.removeEventListener("pointercancel", onPointerEnd, true);
  }

  function attachWindowEnd(): void {
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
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
    detachWindowEnd();
    delete node.dataset.holding;
  }

  function clearSwallow(): void {
    swallowNextClick = false;
    holdTriggered = false;
    if (swallowTimer !== null) {
      clearTimeout(swallowTimer);
      swallowTimer = null;
    }
  }

  function armSwallow(timeoutMs: number): void {
    swallowNextClick = true;
    if (swallowTimer !== null) clearTimeout(swallowTimer);
    swallowTimer = setTimeout(() => {
      swallowTimer = null;
      if (activePointerId !== null) {
        // Button is still held down while user reads the description; stay armed until release or window blur.
        armSwallow(timeoutMs);
        return;
      }
      swallowNextClick = false;
      holdTriggered = false;
    }, timeoutMs);
  }

  function onWindowBlur(): void {
    clearHoldTimers();
    clearSwallow();
  }

  function triggerShow(pointer?: HoldDescriptionPointer): void {
    if (!current.text) return;
    const payload: HoldDescriptionPayload = {
      title: current.title,
      text: current.text,
      rect: toPlainRect(node.getBoundingClientRect()),
      ...(pointer ? { pointer } : {}),
    };
    if (current.onshow) {
      current.onshow(payload);
    } else {
      showHoldDescription(payload);
    }
  }

  function onPointerDown(e: PointerEvent): void {
    clearSwallow();
    if (current.disabled || !current.text) return;
    if (activePointerId !== null) return;
    if (e.pointerType !== "touch" && e.button > 0) return;
    const targetEl = e.target instanceof Element ? e.target : null;
    if (targetEl?.closest(SKIP_TARGET_SELECTOR)) return;

    clearHoldTimers();
    holdTriggered = false;
    activePointerId = e.pointerId;
    attachWindowEnd();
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
      if (deadzoneTimer !== null) {
        clearTimeout(deadzoneTimer);
        deadzoneTimer = null;
      }
      delete node.dataset.holding;
      holdTriggered = true;
      armSwallow(SWALLOW_HELD_MAX_MS);
      triggerShow({ x: startX, y: startY });
    }, delayMs);
  }

  function onPointerMove(e: PointerEvent): void {
    if (activePointerId === null) return;
    if (e.pointerId !== activePointerId) return;
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > MOVE_CANCEL_PX) {
      if (holdTriggered) {
        // Keep activePointerId alive while button stays pressed so release arms the short post-release swallow.
        return;
      }
      clearHoldTimers();
    }
  }

  function onPointerLeave(e: PointerEvent): void {
    if (activePointerId === null) return;
    if (e.pointerId !== activePointerId) return;
    if (!holdTriggered) {
      clearHoldTimers();
    }
  }

  function onPointerEnd(e: PointerEvent): void {
    if (activePointerId === null) return;
    if (e.pointerId !== activePointerId) return;
    const triggered = holdTriggered;
    clearHoldTimers();
    if (e.type === "pointercancel") {
      holdTriggered = false;
      clearSwallow();
      return;
    }
    if (triggered) {
      holdTriggered = false;
      armSwallow(SWALLOW_SAFETY_MS);
    }
  }

  function onClickCapture(e: MouseEvent): void {
    if (!swallowNextClick || (e.isTrusted && e.detail === 0)) return;
    clearSwallow();
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (current.disabled || !current.text) return;
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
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
  node.addEventListener("pointerleave", onPointerLeave);
  node.addEventListener("click", onClickCapture, true);
  node.addEventListener("keydown", onKeyDown);
  window.addEventListener("blur", onWindowBlur);

  return {
    update(next: HoldDescriptionOptions = {}) {
      current = { ...next };
      syncAttributes();
      if (current.disabled || !current.text) {
        clearHoldTimers();
        clearSwallow();
      }
    },
    destroy() {
      clearHoldTimers();
      clearSwallow();
      node.removeEventListener("pointerdown", onPointerDown);
      node.removeEventListener("pointermove", onPointerMove);
      node.removeEventListener("pointerup", onPointerEnd);
      node.removeEventListener("pointercancel", onPointerEnd);
      node.removeEventListener("pointerleave", onPointerLeave);
      node.removeEventListener("click", onClickCapture, true);
      node.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onWindowBlur);
    },
  };
}

/**
 * Delegated container action that automatically attaches press-and-hold LMB
 * descriptions (plus `F1`/`?` and `data-search-notes`) to every matching
 * interactive feature inside `container`, skipping controls that already have
 * explicit `use:holdDescription`, nested scopes, or `[data-skip-hold-desc="true"]`.
 */
export function holdDescriptionScope(
  container: HTMLElement,
  opts: HoldDescriptionScopeOptions = {},
): {
  update: (next?: HoldDescriptionScopeOptions) => void;
  destroy: () => void;
} {
  let current: HoldDescriptionScopeOptions = { ...opts };
  let deadzoneTimer: ReturnType<typeof setTimeout> | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let swallowTimer: ReturnType<typeof setTimeout> | null = null;
  let annotateTimer: ReturnType<typeof setTimeout> | null = null;
  let activeEl: HTMLElement | null = null;
  let activePointerId: number | null = null;
  let swallowEl: HTMLElement | null = null;
  let holdTriggered = false;
  let startX = 0;
  let startY = 0;

  container.dataset.holdDescScope = "true";

  function belongsToThisScope(el: Element): boolean {
    const nearestScope = el.closest('[data-hold-desc-scope="true"]');
    return nearestScope === container;
  }

  function findScopeTarget(raw: EventTarget | null): HTMLElement | null {
    if (!(raw instanceof Element)) return null;
    if (raw.closest(SKIP_TARGET_SELECTOR)) return null;
    // Do not intercept elements that already manage their own explicit holdDescription.
    const explicitOwner = raw.closest('[data-hold-explicit="true"]');
    if (explicitOwner && container.contains(explicitOwner)) return null;

    let candidate = raw.closest<HTMLElement>(SCOPE_CANDIDATE_SELECTOR);
    while (candidate && container.contains(candidate)) {
      if (!belongsToThisScope(candidate)) return null;
      if (candidate.dataset.holdExplicit === "true") return null;
      if (resolveElementHoldDescription(candidate)) return candidate;
      candidate = candidate.parentElement?.closest<HTMLElement>(SCOPE_CANDIDATE_SELECTOR) ?? null;
    }
    return null;
  }

  function clearElementAnnotation(el: HTMLElement): void {
    if (el.dataset.holdExplicit === "true") return;
    delete el.dataset.hasHoldDesc;
    delete el.dataset.searchNotes;
    el.removeAttribute("aria-description");
  }

  function stripAnnotations(): void {
    const nodes = container.querySelectorAll<HTMLElement>('[data-has-hold-desc="true"]');
    for (const el of nodes) {
      if (!belongsToThisScope(el)) continue;
      clearElementAnnotation(el);
    }
  }

  function annotateAll(): void {
    if (current.disabled) {
      stripAnnotations();
      return;
    }
    const nodes = container.querySelectorAll<HTMLElement>(SCOPE_CANDIDATE_SELECTOR);
    for (const el of nodes) {
      if (el.dataset.holdExplicit === "true") continue;
      if (!belongsToThisScope(el)) continue;
      // Innermost candidate wins: do not stamp wrapper blocks that own child candidates.
      if (el.querySelector(SCOPE_CANDIDATE_SELECTOR)) {
        clearElementAnnotation(el);
        continue;
      }
      const resolved = resolveElementHoldDescription(el);
      if (resolved) {
        if (el.dataset.hasHoldDesc !== "true") {
          el.dataset.hasHoldDesc = "true";
        }
        if (el.dataset.searchNotes !== resolved.text) {
          el.dataset.searchNotes = resolved.text;
        }
        if (el.getAttribute("aria-description") !== resolved.text) {
          el.setAttribute("aria-description", resolved.text);
        }
      } else {
        clearElementAnnotation(el);
      }
    }
  }

  function scheduleAnnotate(): void {
    if (annotateTimer !== null) clearTimeout(annotateTimer);
    annotateTimer = setTimeout(() => {
      annotateTimer = null;
      annotateAll();
    }, 60);
  }

  function detachWindowEnd(): void {
    window.removeEventListener("pointerup", onPointerEnd, true);
    window.removeEventListener("pointercancel", onPointerEnd, true);
  }

  function attachWindowEnd(): void {
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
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
    if (activeEl) {
      delete activeEl.dataset.holding;
    }
    activeEl = null;
    activePointerId = null;
    detachWindowEnd();
  }

  function clearSwallow(): void {
    swallowEl = null;
    holdTriggered = false;
    if (swallowTimer !== null) {
      clearTimeout(swallowTimer);
      swallowTimer = null;
    }
  }

  function armSwallow(el: HTMLElement, timeoutMs: number): void {
    swallowEl = el;
    if (swallowTimer !== null) clearTimeout(swallowTimer);
    swallowTimer = setTimeout(() => {
      swallowTimer = null;
      if (activePointerId !== null) {
        // Button is still held down while user reads the description; stay armed until release or window blur.
        armSwallow(el, timeoutMs);
        return;
      }
      swallowEl = null;
      holdTriggered = false;
    }, timeoutMs);
  }

  function onWindowBlur(): void {
    clearHoldTimers();
    clearSwallow();
  }

  function emitShow(
    el: HTMLElement,
    resolved: { title?: string; text: string },
    pointer?: HoldDescriptionPointer,
  ): void {
    const payload: HoldDescriptionPayload = {
      title: resolved.title,
      text: resolved.text,
      rect: toPlainRect(el.getBoundingClientRect()),
      ...(pointer ? { pointer } : {}),
    };
    if (current.onshow) {
      current.onshow(payload);
    } else {
      showHoldDescription(payload);
    }
  }

  function onPointerDown(e: PointerEvent): void {
    clearSwallow();
    if (current.disabled) return;
    if (activePointerId !== null) return;
    if (e.pointerType !== "touch" && e.button > 0) return;
    const target = findScopeTarget(e.target);
    if (!target) return;
    const resolved = resolveElementHoldDescription(target);
    if (!resolved) return;

    clearHoldTimers();
    holdTriggered = false;
    activeEl = target;
    activePointerId = e.pointerId;
    attachWindowEnd();
    startX = e.clientX;
    startY = e.clientY;

    deadzoneTimer = setTimeout(() => {
      deadzoneTimer = null;
      if (activeEl === target && activePointerId !== null) {
        target.dataset.holding = "true";
      }
    }, DEADZONE_MS);

    const delayMs = current.delayMs ?? DEFAULT_HOLD_DELAY_MS;
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (deadzoneTimer !== null) {
        clearTimeout(deadzoneTimer);
        deadzoneTimer = null;
      }
      delete target.dataset.holding;
      if (!target.isConnected || target.closest("[inert]")) {
        clearHoldTimers();
        return;
      }
      holdTriggered = true;
      armSwallow(target, SWALLOW_HELD_MAX_MS);
      emitShow(target, resolved, { x: startX, y: startY });
    }, delayMs);
  }

  function onPointerMove(e: PointerEvent): void {
    if (activePointerId === null || !activeEl) return;
    if (e.pointerId !== activePointerId) return;
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > MOVE_CANCEL_PX) {
      if (holdTriggered) {
        // Keep session alive while pointer stays down so real pointerup arms the 450ms post-release swallow.
        return;
      }
      clearHoldTimers();
    }
  }

  function onPointerLeave(e: PointerEvent): void {
    if (activePointerId === null || !activeEl) return;
    if (e.pointerId !== activePointerId) return;
    if (!holdTriggered) {
      clearHoldTimers();
    }
  }

  function onPointerEnd(e: PointerEvent): void {
    if (activePointerId === null || !activeEl) return;
    if (e.pointerId !== activePointerId) return;
    const target = activeEl;
    const triggered = holdTriggered;
    clearHoldTimers();
    if (e.type === "pointercancel") {
      holdTriggered = false;
      clearSwallow();
      return;
    }
    if (triggered) {
      holdTriggered = false;
      armSwallow(target, SWALLOW_SAFETY_MS);
    }
  }

  function onClickCapture(e: MouseEvent): void {
    if (!swallowEl || (e.isTrusted && e.detail === 0)) return;
    const target = e.target instanceof Node ? e.target : null;
    if (target && (target === swallowEl || swallowEl.contains(target))) {
      clearSwallow();
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (current.disabled) return;
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key !== "F1" && e.key !== "?") return;
    if (isEditableTarget(e.target)) return;
    const target = findScopeTarget(e.target);
    if (!target) return;
    const resolved = resolveElementHoldDescription(target);
    if (!resolved) return;
    e.preventDefault();
    e.stopPropagation();
    emitShow(target, resolved);
  }

  annotateAll();
  const observer =
    typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          if (!current.disabled) scheduleAnnotate();
        })
      : null;
  observer?.observe(container, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["data-hold-desc", "data-hold-title", "data-skip-hold-desc", "aria-label", "title"],
  });

  container.addEventListener("pointerdown", onPointerDown);
  container.addEventListener("pointermove", onPointerMove);
  container.addEventListener("pointerup", onPointerEnd);
  container.addEventListener("pointercancel", onPointerEnd);
  container.addEventListener("pointerleave", onPointerLeave);
  container.addEventListener("click", onClickCapture, true);
  container.addEventListener("keydown", onKeyDown);
  window.addEventListener("blur", onWindowBlur);

  return {
    update(next: HoldDescriptionScopeOptions = {}) {
      current = { ...next };
      if (current.disabled) {
        clearHoldTimers();
        clearSwallow();
        stripAnnotations();
      } else {
        scheduleAnnotate();
      }
    },
    destroy() {
      if (annotateTimer !== null) {
        clearTimeout(annotateTimer);
        annotateTimer = null;
      }
      observer?.disconnect();
      clearHoldTimers();
      clearSwallow();
      stripAnnotations();
      delete container.dataset.holdDescScope;
      container.removeEventListener("pointerdown", onPointerDown);
      container.removeEventListener("pointermove", onPointerMove);
      container.removeEventListener("pointerup", onPointerEnd);
      container.removeEventListener("pointercancel", onPointerEnd);
      container.removeEventListener("pointerleave", onPointerLeave);
      container.removeEventListener("click", onClickCapture, true);
      container.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onWindowBlur);
    },
  };
}
