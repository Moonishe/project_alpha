export type ToastKind = "info" | "ok" | "error" | "warn";

export interface ToastAnchor {
  x: number;
  y: number;
}

/** One short message at a time, hidden by itself after a moment. */
export const toastState = $state<{
  text: string;
  kind: ToastKind;
  seq: number;
  leaving: boolean;
  paused: boolean;
  anchor: ToastAnchor | null;
}>({
  text: "",
  kind: "info",
  seq: 0,
  leaving: false,
  paused: false,
  anchor: null,
});

const DEFAULT_INFO_MS = 2400;
const MIN_WARN_MS = 4000;
const MIN_ERROR_MS = 5500;
const LEAVE_ANIM_MS = 180;
const MIN_RESUME_MS = 500;

let timer: ReturnType<typeof setTimeout> | undefined;
let leaveTimer: ReturnType<typeof setTimeout> | undefined;
let lastAnchor: ToastAnchor | null = null;
let lastAnchorAt = 0;
let remainingMs = 0;
let startedAt: number | null = null;
let manualPaused = false;
let hoverPaused = false;
let focusPaused = false;
let interactionListenersAttached = false;

function validAnchor(x: number, y: number): ToastAnchor | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(x > 0 || y > 0)) return null;
  return { x, y };
}

/** Scales default reading duration by severity and message length when no explicit duration is given. */
export function computeToastDurationMs(
  text: string,
  kind: ToastKind,
  durationMs?: number,
): number {
  if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) {
    return durationMs;
  }
  const len = text.trim().length;
  if (kind === "error") {
    return MIN_ERROR_MS + Math.min(9500, Math.max(0, len - 40) * 45);
  }
  if (kind === "warn") {
    return MIN_WARN_MS + Math.min(6000, Math.max(0, len - 40) * 35);
  }
  return DEFAULT_INFO_MS + Math.min(3600, Math.max(0, len - 60) * 30);
}

function closestToast(node: EventTarget | null): Element | null {
  return node instanceof Element ? node.closest(".toast") : null;
}

function isInteractionPaused(): boolean {
  return manualPaused || hoverPaused || focusPaused;
}

function startCountdown(ms: number) {
  clearTimeout(timer);
  clearTimeout(leaveTimer);
  timer = undefined;
  leaveTimer = undefined;
  remainingMs = Math.max(0, ms);
  startedAt = Date.now();
  timer = setTimeout(() => {
    timer = undefined;
    startedAt = null;
    remainingMs = 0;
    toastState.leaving = true;
    leaveTimer = setTimeout(() => {
      leaveTimer = undefined;
      clearToast();
    }, LEAVE_ANIM_MS);
  }, remainingMs);
}

function syncPauseState() {
  if (!toastState.text) {
    manualPaused = false;
    hoverPaused = false;
    focusPaused = false;
    toastState.paused = false;
    detachInteractionListeners();
    return;
  }
  if (isInteractionPaused()) {
    if (!toastState.paused) {
      clearTimeout(timer);
      timer = undefined;
      if (toastState.leaving) {
        clearTimeout(leaveTimer);
        leaveTimer = undefined;
        toastState.leaving = false;
        remainingMs = Math.max(remainingMs, 1200);
      } else if (startedAt !== null) {
        const elapsed = Math.max(0, Date.now() - startedAt);
        remainingMs = Math.max(MIN_RESUME_MS, remainingMs - elapsed);
        startedAt = null;
      }
      toastState.paused = true;
    }
  } else if (toastState.paused) {
    toastState.paused = false;
    startCountdown(Math.max(MIN_RESUME_MS, remainingMs));
  }
}

function onToastMouseOver(event: MouseEvent) {
  if (!toastState.text) return;
  if (closestToast(event.target)) {
    hoverPaused = true;
    syncPauseState();
  }
}

function onToastMouseOut(event: MouseEvent) {
  if (!hoverPaused) return;
  if (closestToast(event.target) && !closestToast(event.relatedTarget)) {
    hoverPaused = false;
    syncPauseState();
  }
}

function onToastFocusIn(event: FocusEvent) {
  if (!toastState.text) return;
  if (closestToast(event.target)) {
    focusPaused = true;
    syncPauseState();
  }
}

function onToastFocusOut(event: FocusEvent) {
  if (!focusPaused) return;
  if (!closestToast(event.relatedTarget)) {
    focusPaused = false;
    syncPauseState();
  }
}

function attachInteractionListeners() {
  if (interactionListenersAttached || typeof document === "undefined") return;
  interactionListenersAttached = true;
  document.addEventListener("mouseover", onToastMouseOver, true);
  document.addEventListener("mouseout", onToastMouseOut, true);
  document.addEventListener("focusin", onToastFocusIn, true);
  document.addEventListener("focusout", onToastFocusOut, true);
}

function detachInteractionListeners() {
  if (!interactionListenersAttached || typeof document === "undefined") return;
  interactionListenersAttached = false;
  document.removeEventListener("mouseover", onToastMouseOver, true);
  document.removeEventListener("mouseout", onToastMouseOut, true);
  document.removeEventListener("focusin", onToastFocusIn, true);
  document.removeEventListener("focusout", onToastFocusOut, true);
}

/** Records a recent pointer coordinate so indirect actions (e.g. menu copy) can anchor their toast. */
export function rememberToastAnchor(x: number, y: number) {
  const next = validAnchor(x, y);
  if (!next) return;
  lastAnchor = next;
  lastAnchorAt = Date.now();
}

/** Returns the last recorded pointer coordinate if it is still fresh. */
export function getRecentToastAnchor(maxAgeMs = 1500): ToastAnchor | null {
  if (!lastAnchor || Date.now() - lastAnchorAt > maxAgeMs) return null;
  return lastAnchor;
}

/** Pauses the active toast auto-dismiss timer so detailed messages can be read without disappearing. */
export function pauseToast() {
  if (!toastState.text) return;
  manualPaused = true;
  syncPauseState();
}

/** Resumes the active toast auto-dismiss timer after a reading pause. */
export function resumeToast() {
  manualPaused = false;
  hoverPaused = false;
  focusPaused = false;
  syncPauseState();
}

/** Remove an existing preview immediately, including during its exit animation. */
export function clearToast() {
  clearTimeout(timer);
  clearTimeout(leaveTimer);
  timer = undefined;
  leaveTimer = undefined;
  remainingMs = 0;
  startedAt = null;
  manualPaused = false;
  hoverPaused = false;
  focusPaused = false;
  detachInteractionListeners();
  toastState.text = "";
  toastState.leaving = false;
  toastState.paused = false;
  toastState.anchor = null;
}

export function showToast(
  text: string,
  kind: ToastKind = "info",
  durationMs?: number,
  anchor: ToastAnchor | null = null,
) {
  clearTimeout(timer);
  clearTimeout(leaveTimer);
  timer = undefined;
  leaveTimer = undefined;
  manualPaused = false;
  hoverPaused = false;
  focusPaused = false;
  toastState.text = text;
  toastState.kind = kind;
  toastState.anchor = anchor ? validAnchor(anchor.x, anchor.y) : null;
  toastState.seq += 1;
  toastState.leaving = false;
  toastState.paused = false;
  if (!text) {
    remainingMs = 0;
    startedAt = null;
    detachInteractionListeners();
    return;
  }
  attachInteractionListeners();
  startCountdown(computeToastDurationMs(text, kind, durationMs));
}
