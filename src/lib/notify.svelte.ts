export type ToastKind = "info" | "ok" | "error" | "warn";

/** One short message at a time, hidden by itself after a moment. */
export const toastState = $state<{ text: string; kind: ToastKind }>({
  text: "",
  kind: "info",
});

let timer: ReturnType<typeof setTimeout> | undefined;

export function showToast(text: string, kind: ToastKind = "info") {
  toastState.text = text;
  toastState.kind = kind;
  clearTimeout(timer);
  timer = setTimeout(() => {
    toastState.text = "";
  }, 2500);
}
