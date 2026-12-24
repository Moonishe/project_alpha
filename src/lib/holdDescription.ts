import { lookupFeatureDescription } from "./featureDescriptions";
import {
  showHoldDescription,
  type HoldDescriptionPayload,
  type HoldDescriptionPointer,
  type HoldDescriptionRect,
} from "./holdDescriptionState.svelte";
export {
  computeHoldPopoverLayout,
  type HoldDescriptionPayload,
  type HoldDescriptionPointer,
  type HoldDescriptionRect,
  type HoldPopoverLayout,
} from "./holdDescriptionState.svelte";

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
  ".side-settings-btn",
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

type HoldTarget = { el: HTMLElement; title?: string; text: string };

function annotate(el: HTMLElement, text?: string): void {
  if (!text) {
    delete el.dataset.hasHoldDesc;
    delete el.dataset.searchNotes;
    el.removeAttribute("aria-description");
    return;
  }
  if (el.dataset.hasHoldDesc !== "true") el.dataset.hasHoldDesc = "true";
  if (el.dataset.searchNotes !== text) el.dataset.searchNotes = text;
  if (el.getAttribute("aria-description") !== text) el.setAttribute("aria-description", text);
}

/** A direct control and a delegated scope share one pointer/keyboard lifecycle. */
function bindHoldGesture(
  node: HTMLElement,
  options: () => HoldDescriptionOptions,
  find: (raw: Element) => HoldTarget | null,
) {
  let deadzoneTimer: ReturnType<typeof setTimeout> | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let swallowTimer: ReturnType<typeof setTimeout> | null = null;
  let active: HoldTarget | null = null;
  let pointerId: number | null = null;
  let suppressClick: HTMLElement | null = null;
  let x = 0;
  let y = 0;

  function show({ el, title, text }: HoldTarget, pointer?: HoldDescriptionPointer) {
    const current = options();
    // A direct action can receive a new label or translation during the hold.
    (current.onshow ?? showHoldDescription)({
      title: el === node ? current.title : title,
      text: current.text ?? text,
      rect: toPlainRect(el.getBoundingClientRect()),
      ...(pointer ? { pointer } : {}),
    });
  }

  function stopTracking() {
    if (deadzoneTimer !== null) clearTimeout(deadzoneTimer);
    if (holdTimer !== null) clearTimeout(holdTimer);
    deadzoneTimer = holdTimer = null;
    if (active) delete active.el.dataset.holding;
    active = null;
    pointerId = null;
    window.removeEventListener("pointerup", end, true);
    window.removeEventListener("pointercancel", end, true);
    node.removeEventListener("pointermove", move);
    node.removeEventListener("pointerleave", leave);
  }

  function cancel() {
    if (active) stopTracking();
    if (swallowTimer !== null) clearTimeout(swallowTimer);
    swallowTimer = null;
    suppressClick = null;
    window.removeEventListener("blur", cancel);
  }

  function start(e: PointerEvent) {
    if (active || options().disabled) return;
    if (suppressClick) cancel();
    if (e.pointerType !== "touch" && e.button > 0) return;
    if (!(e.target instanceof Element) || e.target.closest(SKIP_TARGET_SELECTOR)) return;
    const target = find(e.target);
    if (!target) return;
    active = target;
    pointerId = e.pointerId;
    x = e.clientX;
    y = e.clientY;
    window.addEventListener("blur", cancel);
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
    node.addEventListener("pointermove", move);
    node.addEventListener("pointerleave", leave);
    deadzoneTimer = setTimeout(() => {
      deadzoneTimer = null;
      target.el.dataset.holding = "true";
    }, DEADZONE_MS);
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (deadzoneTimer !== null) clearTimeout(deadzoneTimer);
      deadzoneTimer = null;
      delete target.el.dataset.holding;
      if (!target.el.isConnected || !node.contains(target.el) || target.el.closest("[inert]")) {
        cancel();
        return;
      }
      // Keep suppression until release, even if the user reads for a long time.
      suppressClick = target.el;
      show(target, { x, y });
    }, options().delayMs ?? DEFAULT_HOLD_DELAY_MS);
  }

  function move(e: PointerEvent) {
    if (!suppressClick && e.pointerId === pointerId && Math.hypot(e.clientX - x, e.clientY - y) > MOVE_CANCEL_PX) cancel();
  }

  function leave(e: PointerEvent) {
    if (!suppressClick && e.pointerId === pointerId) cancel();
  }

  function end(e: PointerEvent) {
    if (e.pointerId !== pointerId) return;
    if (e.type === "pointercancel" || !suppressClick) {
      cancel();
      return;
    }
    stopTracking();
    swallowTimer = setTimeout(cancel, SWALLOW_SAFETY_MS);
  }

  function click(e: MouseEvent) {
    if (!suppressClick || (e.isTrusted && e.detail === 0)) return;
    if (!(e.target instanceof Node) || !suppressClick.contains(e.target)) return;
    cancel();
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function keydown(e: KeyboardEvent) {
    if (options().disabled || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key !== "F1" && e.key !== "?") return;
    if (!(e.target instanceof Element) || isEditableTarget(e.target)) return;
    const target = find(e.target);
    if (!target) return;
    e.preventDefault();
    e.stopPropagation();
    show(target);
  }

  node.addEventListener("pointerdown", start);
  node.addEventListener("click", click, true);
  node.addEventListener("keydown", keydown);
  return {
    cancel,
    destroy() {
      cancel();
      node.removeEventListener("pointerdown", start);
      node.removeEventListener("click", click, true);
      node.removeEventListener("keydown", keydown);
    },
  };
}

export function holdDescription(node: HTMLElement, opts: HoldDescriptionOptions = {}) {
  let current = opts;
  const gesture = bindHoldGesture(node, () => current, () =>
    current.text ? { el: node, title: current.title, text: current.text } : null,
  );
  function update(next: HoldDescriptionOptions = {}) {
    current = next;
    if (current.text) node.dataset.holdExplicit = "true";
    else delete node.dataset.holdExplicit;
    annotate(node, current.text);
    if (current.disabled || !current.text) gesture.cancel();
  }
  update(opts);
  return {
    update,
    destroy() {
      gesture.destroy();
      delete node.dataset.holdExplicit;
      annotate(node);
    },
  };
}

/** One scope covers the entire chat or settings surface, except nested scopes
 * and controls which supply their own description. */
export function holdDescriptionScope(container: HTMLElement, opts: HoldDescriptionScopeOptions = {}) {
  let current = opts;
  let annotateTimer: ReturnType<typeof setTimeout> | null = null;
  const changed = new Set<Element>();
  const subtrees = new Set<Element>();
  container.dataset.holdDescScope = "true";

  function owns(el: Element): boolean {
    return el.closest('[data-hold-desc-scope="true"]') === container;
  }

  function find(raw: Element): HoldTarget | null {
    if (raw.closest(SKIP_TARGET_SELECTOR) || raw.closest('[data-hold-explicit="true"]')) return null;
    let el = raw.closest<HTMLElement>(SCOPE_CANDIDATE_SELECTOR);
    while (el && container.contains(el) && owns(el)) {
      const details = resolveElementHoldDescription(el);
      if (details) return { el, ...details };
      el = el.parentElement?.closest<HTMLElement>(SCOPE_CANDIDATE_SELECTOR) ?? null;
    }
    return null;
  }

  const gesture = bindHoldGesture(container, () => current, find);

  function annotateControl(el: HTMLElement) {
    if (!owns(el) || el.dataset.holdExplicit === "true") return;
    // Only the innermost control gets search notes and an accessible description.
    const details = el.querySelector(SCOPE_CANDIDATE_SELECTOR) ? null : resolveElementHoldDescription(el);
    annotate(el, details?.text);
  }

  function stripAnnotations() {
    for (const el of container.querySelectorAll<HTMLElement>('[data-has-hold-desc="true"]')) {
      if (owns(el) && el.dataset.holdExplicit !== "true") annotate(el);
    }
  }

  function refresh() {
    annotateTimer = null;
    const controls = new Set<HTMLElement>();
    // A text/label change affects its owning control, not every button in the chat.
    for (const node of changed) {
      if (!container.contains(node)) continue;
      const el = node.closest<HTMLElement>(SCOPE_CANDIDATE_SELECTOR);
      if (el && el !== container) controls.add(el);
    }
    for (const root of subtrees) {
      if (!container.contains(root) || !owns(root)) continue;
      if (root !== container && root.matches(SCOPE_CANDIDATE_SELECTOR)) controls.add(root as HTMLElement);
      if (root.firstElementChild) {
        for (const el of root.querySelectorAll<HTMLElement>(SCOPE_CANDIDATE_SELECTOR)) controls.add(el);
      }
    }
    changed.clear();
    subtrees.clear();
    for (const el of controls) annotateControl(el);
  }

  const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver((records) => {
    for (const record of records) {
      const el = record.target instanceof Element ? record.target : record.target.parentElement;
      if (!el || !owns(el)) continue;
      changed.add(el);
      if (record.type === "childList") {
        for (const child of record.addedNodes) if (child instanceof Element) subtrees.add(child);
      } else if (record.attributeName === "data-skip-hold-desc") {
        subtrees.add(el);
      } else if (record.attributeName === "data-hold-desc") {
        // Adding/removing the selector can change which ancestor is a leaf.
        if (el.parentElement) changed.add(el.parentElement);
        if (el instanceof HTMLElement && !el.matches(SCOPE_CANDIDATE_SELECTOR) && el.dataset.holdExplicit !== "true") {
          annotate(el);
        }
      }
    }
    if (changed.size && annotateTimer === null) annotateTimer = setTimeout(refresh, 60);
  });

  function enable() {
    subtrees.add(container);
    refresh();
    observer?.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-hold-desc", "data-hold-title", "data-skip-hold-desc", "aria-label", "title"],
    });
  }

  function disable() {
    observer?.disconnect();
    if (annotateTimer !== null) clearTimeout(annotateTimer);
    annotateTimer = null;
    changed.clear();
    subtrees.clear();
    gesture.cancel();
    stripAnnotations();
  }

  if (!current.disabled) enable();
  return {
    update(next: HoldDescriptionScopeOptions = {}) {
      const wasDisabled = current.disabled;
      current = next;
      if (!!wasDisabled !== !!current.disabled) {
        if (current.disabled) disable();
        else enable();
      }
    },
    destroy() {
      disable();
      gesture.destroy();
      delete container.dataset.holdDescScope;
    },
  };
}
