/**
 * Per-account, per-folder manual chat ordering persisted in localStorage.
 */

export function chatOrderKey(slot: string | undefined, folderId: number): string {
  return `project_alpha.chatOrder:${slot || "default"}:${folderId}`;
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

export function loadChatOrder(slot: string | undefined, folderId: number): number[] {
  try {
    const raw = localStorage.getItem(chatOrderKey(slot, folderId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sanitizeIds(parsed);
  } catch {
    return [];
  }
}

export function saveChatOrder(slot: string | undefined, folderId: number, ids: readonly number[]): void {
  try {
    const clean = sanitizeIds(ids);
    localStorage.setItem(chatOrderKey(slot, folderId), JSON.stringify(clean));
  } catch {
    // Storage may be unavailable or full; fail silently like other UI prefs.
  }
}

export function clearChatOrder(slot: string | undefined, folderId: number): void {
  try {
    localStorage.removeItem(chatOrderKey(slot, folderId));
  } catch {
    // Storage may be unavailable.
  }
}

/**
 * Applies a saved manual order (`orderIds`) to `items`.
 *
 * When `orderIds` is empty, returns a shallow copy of `items`.
 * Otherwise, newly appearing items not yet present in `orderIds` stay at the top
 * in their original relative order (so fresh incoming chats don't vanish to the
 * bottom), followed by tracked items sorted by their position in `orderIds`.
 */
export function applyChatOrder<T extends { id: number }>(
  items: readonly T[],
  orderIds: readonly number[],
): T[] {
  if (orderIds.length === 0) return [...items];

  const rank = new Map<number, number>();
  for (const id of orderIds) {
    if (!rank.has(id)) rank.set(id, rank.size);
  }

  const untracked: T[] = [];
  const tracked: T[] = [];
  for (const item of items) {
    if (rank.has(item.id)) tracked.push(item);
    else untracked.push(item);
  }

  tracked.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
  return [...untracked, ...tracked];
}

/**
 * Moves `peerId` to `targetIndex` within `currentIds`, returning a new
 * deduplicated order array. `targetIndex` is clamped to valid bounds.
 */
export function moveChatInOrder(
  currentIds: readonly number[],
  peerId: number,
  targetIndex: number,
): number[] {
  const clean = sanitizeIds(currentIds);
  if (typeof peerId !== "number" || !Number.isSafeInteger(peerId)) return clean;
  const next = clean.filter((id) => id !== peerId);
  const finiteTarget = Number.isFinite(targetIndex) ? Math.trunc(targetIndex) : 0;
  const clamped = Math.max(0, Math.min(next.length, finiteTarget));
  next.splice(clamped, 0, peerId);
  return next;
}
