export type ToastKind = "info" | "ok" | "error" | "warn";

/** One short message at a time, hidden by itself after a moment. */
export const toastState = $state<{
  text: string;
  kind: ToastKind;
  seq: number;
  leaving: boolean;
}>({
  text: "",
  kind: "info",
  seq: 0,
  leaving: false,
});

let timer: ReturnType<typeof setTimeout> | undefined;
let leaveTimer: ReturnType<typeof setTimeout> | undefined;

export function showToast(text: string, kind: ToastKind = "info", durationMs = 2400) {
  clearTimeout(timer);
  clearTimeout(leaveTimer);
  toastState.text = text;
  toastState.kind = kind;
  toastState.seq += 1;
  toastState.leaving = false;
  timer = setTimeout(() => {
    toastState.leaving = true;
    leaveTimer = setTimeout(() => {
      toastState.text = "";
      toastState.leaving = false;
    }, 180);
  }, durationMs);
}
