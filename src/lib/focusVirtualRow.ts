import { tick } from "svelte";

/** Pending deferred-focus frame per viewport; a newer request supersedes the older one. */
const pendingFrames = new WeakMap<HTMLElement, number>();

function cancelPending(viewport: HTMLElement): void {
  const handle = pendingFrames.get(viewport);
  if (handle === undefined) return;
  pendingFrames.delete(viewport);
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(handle);
}

/** Focus an adjacent row or jump across VirtualList's rendered range.
 * Only do the scroll + animation frame path for an unmounted destination. */
export function focusVirtualRow(
  viewport: HTMLElement,
  selector: string,
  index: number,
  rowHeight: number,
  align: "start" | "end" = "start",
): void {
  cancelPending(viewport);
  const target = viewport.querySelector<HTMLElement>(selector);
  if (target) {
    target.focus();
    return;
  }
  const origin = document.activeElement;
  viewport.scrollTop = align === "start" ? index * rowHeight
    : Math.max(0, (index + 1) * rowHeight - viewport.clientHeight);
  viewport.dispatchEvent(new Event("scroll"));
  const handle = requestAnimationFrame(async () => {
    if (pendingFrames.get(viewport) === handle) pendingFrames.delete(viewport);
    await tick();
    if (!viewport.isConnected || (document.activeElement !== origin &&
        (origin?.isConnected || document.activeElement !== document.body))) return;
    viewport.querySelector<HTMLElement>(selector)?.focus();
  });
  pendingFrames.set(viewport, handle);
}
