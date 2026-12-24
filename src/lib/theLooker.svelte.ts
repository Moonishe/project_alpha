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
  | "read"
  | "reaction"
  | "status";

export type LookerEntry = {
  peerId: number;
  chatTitle: string;
  action: LookerAction;
  at: number;
  direct?: true;
  ended?: true;
  source?: "telegram-status";
  statusAt?: number;
  messageId?: number;
  topicId?: number;
  emoji?: string;
};

const MAX_USERS_PER_SLOT = 500;
const MAX_CHATS_PER_USER = 5;
const ACTIVE_WINDOW_MS = 6_000;

const ACTIVE_ACTION_LABELS: Record<Exclude<LookerAction, "message" | "read" | "reaction" | "status">, string> = {
  typing: "печатает",
  voice: "записывает голосовое",
  round: "записывает кружок",
  video: "отправляет видео",
  photo: "отправляет фото",
  file: "отправляет файл",
  sticker: "выбирает стикер",
};

const slotUsers = new Map<string, Map<number, LookerEntry[]>>();
/** Separate per-slot LRU store for Telegram presence/status entries so presence
 *  never evicts or hides real group/channel activity. */
const slotStatuses = new Map<string, Map<number, LookerEntry>>();
const slotActivitySignals = new Map<string, Map<number, number>>();
const activitySubscribers = new Map<string, Set<() => void>>();
/** Active-expiry index keyed by `${slotKey}:${userId}:${peerId}` -> expiry timestamp (ms). */
const activeExpiries = new Map<string, number>();
let lookerVersion = $state(0);
let activitySignalVersion = $state(0);
/** Monotonic module-level signal counter so clearLookerSlot/LRU eviction never regresses counters. */
let nextActivitySignal = 0;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;
let expiryTargetMs = 0;
let expiryBatchPending = false;

function normalizeSlot(slot: string | undefined): string {
  const key = typeof slot === "string" ? slot.trim() : "";
  return key.includes("..") || /[\\/:]/.test(key) ? "" : key;
}

function expiryKey(slotKey: string, userId: number, peerId: number): string {
  return `${slotKey}:${userId}:${peerId}`;
}

function isActiveAction(action: LookerAction): boolean {
  return action !== "message" && action !== "read" && action !== "reaction" && action !== "status";
}

function scheduleNextExpiry(): void {
  const now = Date.now();
  let soonest = Infinity;
  for (const [key, exp] of activeExpiries) {
    if (exp <= now) {
      activeExpiries.delete(key);
      continue;
    }
    if (exp < soonest) soonest = exp;
  }
  if (soonest === Infinity) {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
      expiryTargetMs = 0;
    }
    return;
  }
  if (expiryTimer !== null && Math.abs(expiryTargetMs - soonest) <= 50) return;
  if (expiryTimer !== null) clearTimeout(expiryTimer);
  expiryTargetMs = soonest;
  const delay = Math.max(50, Math.min(ACTIVE_WINDOW_MS + 100, soonest - now + 25));
  expiryTimer = setTimeout(() => {
    expiryTimer = null;
    expiryTargetMs = 0;
    lookerVersion += 1;
    scheduleNextExpiry();
  }, delay);
}

function requestExpiryRecompute(): void {
  if (expiryBatchPending) return;
  expiryBatchPending = true;
  queueMicrotask(() => {
    if (!expiryBatchPending) return;
    expiryBatchPending = false;
    scheduleNextExpiry();
  });
}

/**
 * Record activity in a shared chat or an explicitly identified incoming DM.
 */
export function recordLookerEvent(
  slot: string | undefined,
  userId: number,
  entry: LookerEntry,
): void {
  const slotKey = normalizeSlot(slot);
  if (!slotKey) return;
  if (!Number.isFinite(userId) || userId <= 0) return;
  if (!entry || !Number.isFinite(entry.peerId) || entry.peerId === 0) return;
  if (!Number.isFinite(entry.at) || entry.at <= 0) return;
  if ((entry.peerId === userId) !== (entry.direct === true)) return;
  const chatTitle = entry.chatTitle?.trim();
  if (!chatTitle) return;

  const status = entry.action === "status";
  if (status) {
    if (!entry.direct) return;
    let statuses = slotStatuses.get(slotKey);
    if (!statuses) {
      statuses = new Map<number, LookerEntry>();
      slotStatuses.set(slotKey, statuses);
    }
    const previousStatus = statuses.get(userId);
    if (previousStatus && previousStatus.at >= entry.at) return;
    const nextStatus: LookerEntry = {
      peerId: entry.peerId,
      chatTitle,
      action: "status",
      at: entry.at,
      direct: true,
      ...(entry.source ? { source: entry.source } : {}),
      ...(Number.isFinite(entry.statusAt) && entry.statusAt! > 0 ? { statusAt: entry.statusAt } : {}),
    };
    if (statuses.has(userId)) {
      statuses.delete(userId);
    } else {
      while (statuses.size >= MAX_USERS_PER_SLOT) {
        const oldest = statuses.keys().next().value;
        if (oldest === undefined) break;
        statuses.delete(oldest);
      }
    }
    statuses.set(userId, nextStatus);
    lookerVersion += 1;
    return;
  }

  let users = slotUsers.get(slotKey);
  if (!users) {
    users = new Map<number, LookerEntry[]>();
    slotUsers.set(slotKey, users);
  }

  const existing = users.get(userId) ?? [];
  const sameRecord = (item: LookerEntry) => item.peerId === entry.peerId;
  const previous = existing.find(sameRecord);
  if (previous && previous.at > entry.at) return;
  // A replay of the same action must not undo a later cancellation.
  if (previous?.ended && previous.at === entry.at && previous.action === entry.action) return;

  const nextMessageId = entry.messageId || undefined;
  const nextEmoji = entry.emoji || undefined;
  // Deduplicate repeated old/identical reactions before updating LRU order or inserting.
  if (
    previous &&
    entry.action === "reaction" &&
    previous.action === "reaction" &&
    previous.at === entry.at &&
    previous.messageId === nextMessageId &&
    previous.emoji === nextEmoji
  ) {
    return;
  }

  const nextEntry: LookerEntry = {
    peerId: entry.peerId,
    chatTitle,
    action: entry.action,
    at: entry.at,
    ...(entry.direct ? { direct: true } : {}),
    ...(entry.source ? { source: entry.source } : {}),
    ...(Number.isFinite(entry.statusAt) && entry.statusAt! > 0 ? { statusAt: entry.statusAt } : {}),
    ...(nextMessageId ? { messageId: nextMessageId } : {}),
    ...(Number.isSafeInteger(entry.topicId) && entry.topicId! > 0 ? { topicId: entry.topicId } : {}),
    ...(nextEmoji ? { emoji: nextEmoji } : {}),
  };
  const sorted = [nextEntry, ...existing.filter((item) => !sameRecord(item))]
    .sort((a, b) => b.at - a.at);
  const updated = sorted.slice(0, MAX_CHATS_PER_USER);
  if (!updated.includes(nextEntry)) return;
  for (let i = MAX_CHATS_PER_USER; i < sorted.length; i += 1) {
    if (activeExpiries.delete(expiryKey(slotKey, userId, sorted[i].peerId))) requestExpiryRecompute();
  }

  // Re-insert so the user moves to the tail (most recently used) for LRU trimming.
  if (users.has(userId)) {
    users.delete(userId);
  } else {
    while (users.size >= MAX_USERS_PER_SLOT) {
      const oldestUserId = users.keys().next().value;
      if (oldestUserId === undefined) break;
      const evicted = users.get(oldestUserId);
      if (evicted) {
        for (const item of evicted) {
          if (activeExpiries.delete(expiryKey(slotKey, oldestUserId, item.peerId))) requestExpiryRecompute();
        }
      }
      users.delete(oldestUserId);
    }
  }
  users.set(userId, updated);
  lookerVersion += 1;
  const key = expiryKey(slotKey, userId, nextEntry.peerId);
  if (isActiveAction(nextEntry.action)) {
    activeExpiries.set(key, nextEntry.at + ACTIVE_WINDOW_MS);
    requestExpiryRecompute();
  } else if (activeExpiries.delete(key)) {
    requestExpiryRecompute();
  }
}

/**
 * Retracts an active typing/upload entry for `(userId, peerId)` (e.g. on Telegram `"cancel"`),
 * leaving past message/read activity untouched.
 */
export function retractLookerEvent(
  slot: string | undefined,
  userId: number,
  peerId: number,
): void {
  const slotKey = normalizeSlot(slot);
  if (!slotKey || !Number.isFinite(userId) || userId <= 0 || !Number.isFinite(peerId) || peerId === 0) {
    return;
  }
  const users = slotUsers.get(slotKey);
  const existing = users?.get(userId);
  if (!users || !existing || existing.length === 0) return;
  const idx = existing.findIndex(
    (item) => item.peerId === peerId && !item.ended && isActiveAction(item.action),
  );
  if (idx < 0) return;
  const next: LookerEntry[] = existing[idx].direct
    ? existing.map((item, i) => i === idx ? { ...item, ended: true as const } : item)
    : existing.filter((_, i) => i !== idx);
  if (next.length === 0) {
    users.delete(userId);
  } else {
    users.set(userId, next);
  }
  lookerVersion += 1;
  if (activeExpiries.delete(expiryKey(slotKey, userId, peerId))) {
    requestExpiryRecompute();
  }
}

/**
 * Return the most recent shared-chat activity entry for `userId` in `slot`,
 * falling back to the cached Telegram status only when no real activity exists.
 */
export function getLookerEntry(slot: string | undefined, userId: number): LookerEntry | null {
  void lookerVersion;
  const slotKey = normalizeSlot(slot);
  if (!slotKey || !Number.isFinite(userId) || userId <= 0) return null;
  const list = slotUsers.get(slotKey)?.get(userId);
  if (list && list.length > 0) return list[0];
  return slotStatuses.get(slotKey)?.get(userId) ?? null;
}

/**
 * Return a shallow copy of up to 5 recent shared-chat activity entries merged
 * with the separately stored Telegram status (if any) for `userId` in `slot`.
 */
export function getLookerHistory(slot: string | undefined, userId: number): LookerEntry[] {
  void lookerVersion;
  const slotKey = normalizeSlot(slot);
  if (!slotKey || !Number.isFinite(userId) || userId <= 0) return [];
  const list = slotUsers.get(slotKey)?.get(userId);
  const status = slotStatuses.get(slotKey)?.get(userId);
  if (!list || list.length === 0) return status ? [status] : [];
  if (!status) return list.slice();
  return [...list, status].sort(
    (a, b) => b.at - a.at || Number(b.action === "status") - Number(a.action === "status"),
  );
}

/**
 * Convert raw reaction identifiers (`custom:12345`, `paid`) into user-friendly
 * Russian labels while keeping regular Unicode emojis intact.
 */
export function formatLookerReaction(emoji?: string): string {
  const trimmed = typeof emoji === "string" ? emoji.trim() : "";
  if (!trimmed) return "";
  if (trimmed === "paid") return "платная реакция (Stars)";
  if (trimmed.startsWith("custom:")) return "кастомная реакция";
  return trimmed;
}

/**
 * Format a reaction action label for activity timelines/rows.
 */
export function formatLookerReactionLabel(emoji?: string): string {
  const trimmed = typeof emoji === "string" ? emoji.trim() : "";
  if (!trimmed) return "Реакция";
  if (trimmed === "paid") return "Платная реакция (Stars)";
  if (trimmed.startsWith("custom:")) return "Кастомная реакция";
  return `Реакция ${trimmed}`;
}

/**
 * Format a `LookerEntry` into a localized status line (live action within 6s).
 */
export function formatLookerStatus(entry: LookerEntry, nowMs = Date.now()): string {
  const rawDelta = Number.isFinite(entry.at) ? nowMs - entry.at : 0;
  const delta = Math.max(0, rawDelta);
  if (entry.action === "status" && entry.source === "telegram-status") {
    const seconds = Math.floor((entry.statusAt ?? entry.at) / 1000);
    const date = new Date(seconds * 1000);
    const time = new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", minute: "2-digit" }).format(date);
    const sameDay = new Date(nowMs).toDateString() === date.toDateString();
    return sameDay
      ? `Telegram: был(а) в сети в ${time}`
      : `Telegram: был(а) в сети ${new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short" }).format(date)} в ${time}`;
  }
  if (
    !entry.ended && rawDelta > -2_000 &&
    delta < ACTIVE_WINDOW_MS &&
    entry.action !== "message" &&
    entry.action !== "read" && entry.action !== "reaction"
  ) {
    if (entry.action === "status") return "";
    const label = ACTIVE_ACTION_LABELS[entry.action];
    if (label) {
      return `${label} в «${entry.chatTitle}»`;
    }
  }

  if (entry.action === "reaction") {
    return `${formatLookerReactionLabel(entry.emoji)} в «${entry.chatTitle}»`;
  }
  const age = delta;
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
    activeExpiries.clear();
    expiryBatchPending = false;
    let changed = false;
    if (slotUsers.size > 0) {
      slotUsers.clear();
      changed = true;
    }
    if (slotStatuses.size > 0) {
      slotStatuses.clear();
      changed = true;
    }
    if (changed) lookerVersion += 1;
    if (slotActivitySignals.size > 0) {
      slotActivitySignals.clear();
      activitySignalVersion += 1;
    }
    scheduleNextExpiry();
    return;
  }
  const slotKey = normalizeSlot(slot);
  if (slotKey && slotActivitySignals.delete(slotKey)) {
    activitySignalVersion += 1;
  }
  if (slotKey) {
    const deletedUsers = slotUsers.delete(slotKey);
    const deletedStatuses = slotStatuses.delete(slotKey);
    if (deletedUsers || deletedStatuses) {
      if (deletedUsers) {
        const prefix = `${slotKey}:`;
        for (const key of activeExpiries.keys()) {
          if (key.startsWith(prefix)) activeExpiries.delete(key);
        }
        requestExpiryRecompute();
      }
      lookerVersion += 1;
    }
  }
}

/**
 * Notify mounted profile panels that new direct-message or read-receipt
 * activity arrived for `(slot, peerId)` so cached `user_approx_activity`
 * snapshots can refresh while open.
 */
export function notifyPeerActivitySignal(slot: string | undefined, peerId: number): void {
  const slotKey = normalizeSlot(slot);
  if (!slotKey || !Number.isSafeInteger(peerId) || peerId <= 0) return;
  let peers = slotActivitySignals.get(slotKey);
  if (!peers) {
    peers = new Map<number, number>();
    slotActivitySignals.set(slotKey, peers);
  }
  const next = ++nextActivitySignal;
  if (peers.has(peerId)) {
    peers.delete(peerId);
  } else {
    while (peers.size >= MAX_USERS_PER_SLOT) {
      const oldest = peers.keys().next().value;
      if (oldest === undefined) break;
      peers.delete(oldest);
    }
  }
  peers.set(peerId, next);
  activitySignalVersion += 1;
  for (const listener of activitySubscribers.get(`${slotKey}:${peerId}`) ?? []) listener();
}

/** Only mounted consumers of this exact slot/peer are invalidated. */
export function subscribePeerActivitySignal(slot: string | undefined, peerId: number, listener: () => void): () => void {
  const slotKey = normalizeSlot(slot);
  if (!slotKey || !Number.isSafeInteger(peerId) || peerId <= 0) return () => {};
  const key = `${slotKey}:${peerId}`;
  let listeners = activitySubscribers.get(key);
  if (!listeners) activitySubscribers.set(key, listeners = new Set());
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && activitySubscribers.get(key) === listeners) activitySubscribers.delete(key);
  };
}

export function getPeerActivitySignal(slot: string | undefined, peerId: number): number {
  void activitySignalVersion;
  const slotKey = normalizeSlot(slot);
  if (!slotKey || !Number.isSafeInteger(peerId) || peerId <= 0) return 0;
  return slotActivitySignals.get(slotKey)?.get(peerId) ?? 0;
}

export function getLookerActiveExpiryCount(): number {
  return activeExpiries.size;
}

export function recordLookerReactions(slot: string, peerId: number, chatTitle: string, messageId: number, reactions: { emoji: string; recent?: { peerId: number; date: number }[] }[], selfId: number): void {
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return;
  // The actual reaction list keeps every emoji. This compact activity view
  // needs just one deterministic newest representative per actor.
  const newest = new Map<number, { date: number; emoji: string }>();
  for (const reaction of reactions) for (const actor of reaction.recent ?? []) {
    if (!Number.isSafeInteger(actor.peerId) || actor.peerId <= 0 || actor.peerId === selfId || !Number.isSafeInteger(actor.date) || actor.date <= 0 || actor.date * 1000 > Date.now() + 2000) continue;
    const prev = newest.get(actor.peerId);
    if (!prev || actor.date > prev.date || (actor.date === prev.date && reaction.emoji > prev.emoji)) {
      newest.set(actor.peerId, { date: actor.date, emoji: reaction.emoji });
    }
  }
  for (const [actor, item] of newest) {
    recordLookerEvent(slot, actor, { peerId, chatTitle, action: "reaction", at: item.date * 1000, messageId, emoji: item.emoji });
  }
}
