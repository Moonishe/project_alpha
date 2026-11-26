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
  anchor: ToastAnchor | null;
}>({
  text: "",
  kind: "info",
  seq: 0,
  leaving: false,
  anchor: null,
});

let timer: ReturnType<typeof setTimeout> | undefined;
let leaveTimer: ReturnType<typeof setTimeout> | undefined;
let lastAnchor: ToastAnchor | null = null;
let lastAnchorAt = 0;

function validAnchor(x: number, y: number): ToastAnchor | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !(x > 0 || y > 0)) return null;
  return { x, y };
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

export function showToast(
  text: string,
  kind: ToastKind = "info",
  durationMs = 2400,
  anchor: ToastAnchor | null = null,
) {
  clearTimeout(timer);
  clearTimeout(leaveTimer);
  toastState.text = text;
  toastState.kind = kind;
  toastState.anchor = anchor ? validAnchor(anchor.x, anchor.y) : null;
  toastState.seq += 1;
  toastState.leaving = false;
  timer = setTimeout(() => {
    toastState.leaving = true;
    leaveTimer = setTimeout(() => {
      toastState.text = "";
      toastState.leaving = false;
      toastState.anchor = null;
    }, 180);
  }, durationMs);
}
