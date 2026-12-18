/**
 * Local-only «Ждут ответа» (Owed Reply Rings) engine.
 *
 * Precise condition:
 * - Strictly 1-on-1 private chats (`kind === "user" && !bot && !archived`).
 * - The other person sent the last message (`!lastOutgoing`), you already read
 *   it (`unread === 0` or locally viewed in Ghost Mode), and it's older than the
 *   grace threshold (1 min).
 * - Privacy: stores ONLY peer IDs, lastId watermarks, and snooze timestamps in
 *   localStorage — NEVER stores message text or sends anything over the network.
 */

import type { Dialog } from "./ipc";

export type OwedTier = "calm" | "warm" | "urgent";

export type OwedStatus = {
  waitMs: number;
  label: string;
  /** 0.08..1.0 ring fill progress around avatar. */
  ratio: number;
  tier: OwedTier;
  stroke: string;
};

type OwedSlotState = {
  /** Peer ID -> lastId explicitly dismissed ("Ответ не нужен"). Auto-clears on newer message. */
  dismissed: Record<string, number>;
  /** Peer ID -> epoch ms until which the ring is snoozed. */
  snoozedUntil: Record<string, number>;
  /** Peer IDs permanently excluded from tracking. */
  ignored: number[];
  /** Peer ID -> highest lastId genuinely seen in the viewport under Ghost Mode. */
  locallyViewed: Record<string, number>;
};

const STORAGE_PREFIX = "project_alpha.owed.v1:";
const MIN_GRACE_MS = 60 * 1000;
const FULL_RING_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const LOW_URGENCY_ACK_RE =
  /^(?:(?:ок|окей|ok|okay|да|ага|угу|ясно|понял|поняла|понятно|спс|спасибо|благодарю|thx|thanks|лол|lol|кек|ахах+|хах+|👍|👌|❤️|❤|🙏|🔥|😂|🤣|🤝|✨|💯)(?:[\s!.)]+|$)){1,2}$/i;

function emptyState(): OwedSlotState {
  return { dismissed: {}, snoozedUntil: {}, ignored: [], locallyViewed: {} };
}

export function loadOwedState(slot: string): OwedSlotState {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${slot || "default"}`);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw) as Partial<OwedSlotState>;
    return {
      dismissed:
        parsed.dismissed && typeof parsed.dismissed === "object" ? { ...parsed.dismissed } : {},
      snoozedUntil:
        parsed.snoozedUntil && typeof parsed.snoozedUntil === "object"
          ? { ...parsed.snoozedUntil }
          : {},
      ignored: Array.isArray(parsed.ignored)
        ? parsed.ignored.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
        : [],
      locallyViewed:
        parsed.locallyViewed && typeof parsed.locallyViewed === "object"
          ? { ...parsed.locallyViewed }
          : {},
    };
  } catch {
    return emptyState();
  }
}

export function saveOwedState(slot: string, state: OwedSlotState): void {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${slot || "default"}`, JSON.stringify(state));
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

/** Removes account-local reply tracking during logout or a slot wipe. */
export function clearOwedState(slot: string): boolean {
  if (!slot) return true;
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(`${STORAGE_PREFIX}${slot}`);
    return true;
  } catch {
    return false;
  }
}

export function dismissOwedPeer(slot: string, peerId: number, lastId: number): OwedSlotState {
  const next = loadOwedState(slot);
  next.dismissed[String(peerId)] = lastId;
  saveOwedState(slot, next);
  return next;
}

export function snoozeOwedPeer(slot: string, peerId: number, durationMs: number, nowMs = Date.now()): OwedSlotState {
  const next = loadOwedState(slot);
  next.snoozedUntil[String(peerId)] = nowMs + durationMs;
  saveOwedState(slot, next);
  return next;
}

export function toggleIgnoreOwedPeer(slot: string, peerId: number): OwedSlotState {
  const next = loadOwedState(slot);
  const exists = next.ignored.includes(peerId);
  next.ignored = exists ? next.ignored.filter((id) => id !== peerId) : [...next.ignored, peerId];
  saveOwedState(slot, next);
  return next;
}

export function markLocallyViewedPeer(slot: string, peerId: number, maxId: number): OwedSlotState {
  const next = loadOwedState(slot);
  const key = String(peerId);
  if ((next.locallyViewed[key] ?? 0) < maxId) {
    next.locallyViewed[key] = maxId;
    saveOwedState(slot, next);
  }
  return next;
}

/**
 * Computes elapsed milliseconds excluding local quiet hours (23:00–08:00) so
 * overnight hours don't unfairly escalate rings by morning.
 */
export function activeWaitMsExcludingQuietHours(startMs: number, nowMs: number, limit = Infinity): number {
  if (nowMs <= startMs || !Number.isFinite(startMs) || !Number.isFinite(nowMs)) return 0;
  let active = 0;
  let cursor = startMs;
  const boundary = new Date(startMs);
  while (cursor < nowMs && active < limit) {
    const hour = boundary.getHours();
    const daytime = hour >= 8 && hour < 23;
    // Jump to the next local time boundary. Calendar arithmetic keeps the
    // 08:00 start correct across daylight-saving changes during the night.
    const end = boundary.setHours(daytime ? 23 : hour < 8 ? 8 : 24 + 8, 0, 0, 0);
    if (!(end > cursor)) break;
    if (daytime) active += Math.min(end, nowMs) - cursor;
    cursor = end;
  }
  return Math.min(active, limit);
}

export function formatOwedDuration(ms: number): string {
  const mins = Math.max(1, Math.floor(ms / 60_000));
  if (mins < 60) return `${mins}м`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}ч`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}д`;
  const weeks = Math.floor(days / 7);
  return `${weeks}н`;
}

export type OwedComputeOptions = {
  /** Required central privacy gate: always suppresses rings when streamer mode is active. */
  streamerMode: boolean;
  /** True when the user opened this chat locally under Ghost Mode (unread stays >0 on server). */
  locallyViewed?: boolean;
};

export function computeOwedStatus(
  dialog: Dialog,
  state: OwedSlotState,
  nowMs: number,
  opts: OwedComputeOptions,
): OwedStatus | null {
  if (opts.streamerMode) return null;
  if (dialog.kind !== "user" || dialog.bot || dialog.archived) return null;
  if (dialog.lastOutgoing || dialog.lastDate <= 0) return null;
  if (dialog.unread > 0 && !opts.locallyViewed) return null;
  if (state.ignored.includes(dialog.id)) return null;

  const key = String(dialog.id);
  const dismissedAt = state.dismissed[key];
  if (typeof dismissedAt === "number" && dialog.lastId <= dismissedAt) return null;

  const snoozedUntil = state.snoozedUntil[key];
  if (typeof snoozedUntil === "number" && snoozedUntil > nowMs) return null;

  const lastMs = dialog.lastDate * 1000;
  const rawElapsed = nowMs - lastMs;
  if (rawElapsed < MIN_GRACE_MS || rawElapsed > MAX_TRACKED_AGE_MS) return null;

  const text = (dialog.lastText || "").trim();
  if (text && !text.includes("?") && LOW_URGENCY_ACK_RE.test(text)) return null;

  // Quiet hours (23:00-08:00) pause urgency escalation, NOT initial visibility:
  // `rawElapsed` drives the continuous displayed duration (never jumping after 08:00),
  // while `activeMs` drives urgency tier & arc progression.
  // No later boundary can affect the tier or arc once the ring is full.
  const activeMs = activeWaitMsExcludingQuietHours(lastMs, nowMs, FULL_RING_MS);

  // Transparent local heuristic: questions gently progress faster (1.35x).
  const isQuestion = text.includes("?");
  const weightedMs = isQuestion ? activeMs * 1.35 : activeMs;
  const ratio = 0.16 + 0.84 * Math.min(1, weightedMs / FULL_RING_MS);

  let tier: OwedTier = "calm";
  let stroke = "var(--cat-emerald-fg, #3ecf8e)";
  if (weightedMs >= 12 * 3600 * 1000) {
    tier = "urgent";
    stroke = "var(--danger, #ff6b7a)";
  } else if (weightedMs >= 3 * 3600 * 1000) {
    tier = "warm";
    stroke = "var(--warning-fg, #f0a43c)";
  }

  return {
    waitMs: rawElapsed,
    label: formatOwedDuration(rawElapsed),
    ratio,
    tier,
    stroke,
  };
}
