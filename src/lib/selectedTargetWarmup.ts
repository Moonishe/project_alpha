import { api } from "./ipc";

export type WarmTarget = { slot?: string; peerId: number; enabled?: boolean };

/** Hover and keyboard focus share one debounce; a virtual row update cancels it. */
export function createSelectedTargetWarmup(
  node: HTMLElement,
  initial: WarmTarget,
  warm: (slot: string, peerId: number) => Promise<unknown>,
) {
  let target = initial;
  let hovered = false;
  let focused = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let warmed = "";
  const cancel = () => { clearTimeout(timer); timer = undefined; };
  const schedule = () => {
    cancel();
    if ((!hovered && !focused) || !target.slot || target.enabled === false) return;
    const key = `${target.slot}:${target.peerId}`;
    if (key === warmed) return;
    const { slot, peerId } = target;
    timer = setTimeout(() => {
      timer = undefined;
      warmed = key;
      void warm(slot!, peerId).catch(() => { if (warmed === key) warmed = ""; });
    }, 80);
  };
  const enter = () => { hovered = true; schedule(); };
  const leave = () => { hovered = false; if (!focused) cancel(); };
  const focus = () => { focused = true; schedule(); };
  const blur = () => { focused = false; if (!hovered) cancel(); };
  node.addEventListener("pointerenter", enter);
  node.addEventListener("pointerleave", leave);
  node.addEventListener("focus", focus);
  node.addEventListener("blur", blur);
  return {
    update(next: WarmTarget) { target = next; schedule(); },
    destroy() {
      cancel();
      node.removeEventListener("pointerenter", enter);
      node.removeEventListener("pointerleave", leave);
      node.removeEventListener("focus", focus);
      node.removeEventListener("blur", blur);
    },
  };
}

export function selectedTargetWarmup(node: HTMLElement, target: WarmTarget) {
  return createSelectedTargetWarmup(node, target, (slot, peerId) => api.warmChatPreview(peerId, slot));
}
