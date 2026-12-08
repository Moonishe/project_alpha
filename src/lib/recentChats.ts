const VISIT_LIMIT = 25;

function recentChatsKey(slot: string): string {
  return `project_alpha.recentChatVisits:${slot}`;
}

export function loadRecentChatIds(slot: string): number[] {
  if (!slot) return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(recentChatsKey(slot)) ?? "[]");
    if (!Array.isArray(stored)) return [];
    const ids = stored.filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id !== 0);
    return [...new Set(ids)].slice(0, VISIT_LIMIT);
  } catch {
    return [];
  }
}

export function recordRecentChat(slot: string, peerId: number): void {
  if (!slot || !Number.isSafeInteger(peerId) || peerId === 0) return;
  const visited = loadRecentChatIds(slot);
  if (visited[0] === peerId) return;
  const next = [peerId, ...visited.filter((id) => id !== peerId)].slice(0, VISIT_LIMIT);
  try {
    localStorage.setItem(recentChatsKey(slot), JSON.stringify(next));
  } catch {
    // Visiting a chat should still work when local storage is unavailable.
  }
}

export function clearRecentChats(slot: string): void {
  try {
    localStorage.removeItem(recentChatsKey(slot));
  } catch {
    // Local storage can be unavailable.
  }
}

export function prioritizeRecentChats<T extends { id: number }>(dialogs: readonly T[], recentIds: readonly number[]): T[] {
  if (!recentIds.length) return [...dialogs];
  const remaining = new Map(dialogs.map((dialog) => [dialog.id, dialog]));
  const recent: T[] = [];
  for (const id of recentIds) {
    const dialog = remaining.get(id);
    if (!dialog) continue;
    recent.push(dialog);
    remaining.delete(id);
  }
  return [...recent, ...remaining.values()];
}
