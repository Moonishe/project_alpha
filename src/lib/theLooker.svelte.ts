/**
 * Live per-slot user activity tracker («Наблюдатель / TheLooker») across shared
 * groups and channels. Stores bounded LRU state per account slot and exposes a
 * Svelte 5 `$state` version counter for reactive `$derived` consumers.
 */

export type LookerAction =
  | "typing"
  | "voice"
  | "round"
  | "video"
  | "photo"
  | "file"
  | "sticker"
  | "message"
  | "read";

export type LookerEntry = {
  peerId: number;
  chatTitle: string;
  action: LookerAction;
  at: number;
};

const MAX_USERS_PER_SLOT = 500;
const MAX_CHATS_PER_USER = 5;
const ACTIVE_WINDOW_MS = 8_000;

const ACTIVE_ACTION_LABELS: Record<Exclude<LookerAction, "message" | "read">, string> = {
  typing: "печатает",
  voice: "записывает голосовое",
  round: "записывает кружок",
  video: "отправляет видео",
  photo: "отправляет фото",
  file: "отправляет файл",
  sticker: "выбирает стикер",
};

const slotUsers = new Map<string, Map<number, LookerEntry[]>>();
let lookerVersion = $state(0);

/**
 * Record a user activity event in a shared chat for the given account slot.
 * Ignores invalid IDs, self-DMs (`entry.peerId === userId`), and empty titles/slots.
 */
export function recordLookerEvent(
  slot: string | undefined,
  userId: number,
  entry: LookerEntry,
): void {
  if (!slot || !slot.trim()) return;
  if (!Number.isFinite(userId) || userId <= 0) return;
  if (!entry || !Number.isFinite(entry.peerId) || entry.peerId <= 0) return;
  if (entry.peerId === userId) return;
  const chatTitle = entry.chatTitle?.trim();
  if (!chatTitle) return;

  let users = slotUsers.get(slot);
  if (!users) {
    users = new Map<number, LookerEntry[]>();
    slotUsers.set(slot, users);
  }

  const existing = users.get(userId) ?? [];
  const nextEntry: LookerEntry = {
    peerId: entry.peerId,
    chatTitle,
    action: entry.action,
    at: entry.at,
  };
  const updated = [
    nextEntry,
    ...existing.filter((item) => item.peerId !== entry.peerId),
  ].slice(0, MAX_CHATS_PER_USER);

  // Re-insert so the user moves to the tail (most recently used) for LRU trimming.
  if (users.has(userId)) {
    users.delete(userId);
  } else {
    while (users.size >= MAX_USERS_PER_SLOT) {
      const oldestUserId = users.keys().next().value;
      if (oldestUserId === undefined) break;
      users.delete(oldestUserId);
    }
  }
  users.set(userId, updated);
  lookerVersion += 1;
}

/**
 * Return the most recent shared-chat activity entry for `userId` in `slot`, or `null`.
 */
export function getLookerEntry(slot: string | undefined, userId: number): LookerEntry | null {
  void lookerVersion;
  if (!slot || !slot.trim() || !Number.isFinite(userId) || userId <= 0) return null;
  const list = slotUsers.get(slot)?.get(userId);
  if (!list || list.length === 0) return null;
  return list[0];
}

/**
 * Return a shallow copy of up to 5 recent shared-chat activity entries for `userId` in `slot`.
 */
export function getLookerHistory(slot: string | undefined, userId: number): LookerEntry[] {
  void lookerVersion;
  if (!slot || !slot.trim() || !Number.isFinite(userId) || userId <= 0) return [];
  const list = slotUsers.get(slot)?.get(userId);
  return list ? list.slice() : [];
}

/**
 * Format a `LookerEntry` into a localized status line (live action within 8s, otherwise past activity).
 */
export function formatLookerStatus(entry: LookerEntry, nowMs = Date.now()): string {
  const delta = nowMs - entry.at;
  if (delta < ACTIVE_WINDOW_MS && entry.action !== "message" && entry.action !== "read") {
    const label = ACTIVE_ACTION_LABELS[entry.action];
    if (label) {
      return `${label} в «${entry.chatTitle}»`;
    }
  }

  const age = Math.max(0, delta);
  if (age < 60_000) {
    return `был(а) активен в «${entry.chatTitle}» · только что`;
  }
  if (age < 3_600_000) {
    return `был(а) активен в «${entry.chatTitle}» · ${Math.floor(age / 60_000)} м назад`;
  }
  if (age < 86_400_000) {
    return `был(а) активен в «${entry.chatTitle}» · ${Math.floor(age / 3_600_000)} ч назад`;
  }
  return `был(а) активен в «${entry.chatTitle}» · ${Math.floor(age / 86_400_000)} дн назад`;
}

/**
 * Clear tracked activity for a specific account slot, or all slots when `slot` is omitted.
 */
export function clearLookerSlot(slot?: string): void {
  if (slot === undefined) {
    if (slotUsers.size > 0) {
      slotUsers.clear();
      lookerVersion += 1;
    }
    return;
  }
  if (slotUsers.delete(slot)) {
    lookerVersion += 1;
  }
}
