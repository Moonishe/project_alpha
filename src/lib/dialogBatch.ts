import type { Dialog } from "./ipc";

/** In-place patch of one dialog; returns whether the list changed. Pure
 * enough to unit-test: the batch path applies many of these to one working
 * copy instead of copying the whole list per event. */
export function patchIn(list: Dialog[], id: number, change: Partial<Dialog>): boolean {
  const at = list.findIndex((dialog) => dialog.id === id);
  if (at < 0) return false;
  list[at] = { ...list[at], ...change };
  return true;
}

/** Puts `updated` first among the chats of its kind (pinned ones stay put):
 * a known pinned chat keeps its position, a new pinned chat goes first, an
 * unpinned chat lands right after the pinned block. */
export function liftIn(list: Dialog[], updated: Dialog): void {
  const at = list.findIndex((dialog) => dialog.id === updated.id);
  const wasPinned = at >= 0 && list[at].pinned;
  if (at >= 0) list.splice(at, 1);
  if (updated.pinned) {
    // Only an already-pinned row keeps its old slot. A transition from the
    // unpinned block must enter at the top of the pinned block instead.
    list.splice(at >= 0 && wasPinned ? at : 0, 0, updated);
    return;
  }
  const firstUnpinned = list.findIndex((dialog) => !dialog.pinned);
  const insertAt = firstUnpinned === -1 ? list.length : firstUnpinned;
  list.splice(insertAt, 0, updated);
}