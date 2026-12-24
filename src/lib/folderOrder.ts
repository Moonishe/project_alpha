/**
 * Per-account folder ordering persisted in localStorage.
 */

export type FolderRefreshStatus = "idle" | "refreshing" | "failed";

export function folderOrderKey(slot: string | undefined): string {
  return `project_alpha.folderOrder:${slot || "default"}`;
}

function sanitizeIds(raw: readonly unknown[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const entry of raw) {
    if (typeof entry === "number" && Number.isSafeInteger(entry) && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

export function loadFolderOrder(slot: string | undefined): number[] {
  try {
    const raw = localStorage.getItem(folderOrderKey(slot));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sanitizeIds(parsed);
  } catch {
    return [];
  }
}

export function saveFolderOrder(slot: string | undefined, ids: readonly number[]): void {
  try {
    const clean = sanitizeIds(ids);
    localStorage.setItem(folderOrderKey(slot), JSON.stringify(clean));
  } catch {
    // Storage may be unavailable or full; fail silently like other UI prefs.
  }
}

/**
 * Applies a saved folder order (`orderIds`) to `folders`.
 *
 * When `orderIds` is empty, returns a shallow copy of `folders`.
 * Tracked folders appear first in `orderIds` order, followed by any newly
 * discovered untracked folders in their original relative order.
 */
export function applyFolderOrder<T extends { id: number }>(
  folders: readonly T[],
  orderIds: readonly number[],
): T[] {
  if (orderIds.length === 0) return [...folders];

  const rank = new Map<number, number>();
  for (const id of orderIds) {
    if (!rank.has(id)) rank.set(id, rank.size);
  }

  const tracked: T[] = [];
  const untracked: T[] = [];
  for (const folder of folders) {
    if (rank.has(folder.id)) tracked.push(folder);
    else untracked.push(folder);
  }

  tracked.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
  return [...tracked, ...untracked];
}

/**
 * Moves `folderId` to `targetIndex` within `currentIds`, returning a new
 * deduplicated order array. `targetIndex` is clamped to valid bounds.
 */
export function moveFolderInOrder(
  currentIds: readonly number[],
  folderId: number,
  targetIndex: number,
): number[] {
  const clean = sanitizeIds(currentIds);
  if (typeof folderId !== "number" || !Number.isSafeInteger(folderId)) return clean;
  const next = clean.filter((id) => id !== folderId);
  const finiteTarget = Number.isFinite(targetIndex) ? Math.trunc(targetIndex) : 0;
  const clamped = Math.max(0, Math.min(next.length, finiteTarget));
  next.splice(clamped, 0, folderId);
  return next;
}
