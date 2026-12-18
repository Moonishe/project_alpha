import type { Dialog } from "./ipc";

/** In-place patch of one dialog; returns whether the list changed. Pure
 * enough to unit-test: the batch path applies many of these to one working
 * copy instead of copying the whole list per event. */
export function patchIn(list: Dialog[], id: number, change: Partial<Dialog>, hint = -1): boolean {
  const at = list[hint]?.id === id ? hint : list.findIndex((dialog) => dialog.id === id);
  if (at < 0) return false;
  list[at] = { ...list[at], ...change };
  return true;
}

/** Puts `updated` first among the chats of its kind (pinned ones stay put):
 * a known pinned chat keeps its position, a new pinned chat goes first, an
 * unpinned chat lands right after the pinned block. */
export function liftIn(list: Dialog[], updated: Dialog, hint = -1): number {
  const id = updated.id;
  const at = list[hint]?.id === id ? hint : list.findIndex((dialog) => dialog.id === id);
  if (at >= 0 && list[at].pinned && updated.pinned) {
    list[at] = updated;
    return at;
  }
  let target = 0;
  if (!updated.pinned) {
    while (list[target]?.pinned) target++;
    if (at >= 0 && at < target) target--;
  }
  if (at !== target) {
    if (at >= 0) list.splice(at, 1);
    list.splice(target, 0, updated);
  } else list[at] = updated;
  return target;
}