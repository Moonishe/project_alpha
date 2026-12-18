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

export function clearRecentChats(slot: string): boolean {
  try {
    localStorage.removeItem(recentChatsKey(slot));
    return true;
  } catch {
    return false;
  }
}

export function prioritizeRecentChats<T extends { id: number }>(
  dialogs: readonly T[], recentIds: readonly number[], limit = dialogs.length,
): T[] {
  if (limit <= 0) return [];
  if (!recentIds.length) return dialogs.slice(0, limit);
  // Only keep recent visits and enough ordinary rows to fill this page.
  // Repeated IDs retain the first position and the last value, as in a Map.
  const recent = new Map<number, T | undefined>();
  for (const id of recentIds) recent.set(id, undefined);
  const ordinary = new Map<number, T>();
  for (const dialog of dialogs) {
    if (recent.has(dialog.id)) recent.set(dialog.id, dialog);
    else if (ordinary.size < limit || ordinary.has(dialog.id)) ordinary.set(dialog.id, dialog);
  }
  return [...recent.values(), ...ordinary.values()]
    .filter((dialog): dialog is T => dialog !== undefined)
    .slice(0, limit);
}
