/**
 * Local-only «Ждут ответа» (Owed Reply Rings) engine.
 *
 * Precise condition:
 * - Strictly 1-on-1 private chats (`kind === "user" && !bot && !archived`).
 * - The other person sent the last message (`!lastOutgoing`), you already read
 *   it (`unread === 0`), and it's older than the grace threshold (5 min).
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
};

const STORAGE_PREFIX = "project_alpha.owed.v1:";
const MIN_GRACE_MS = 5 * 60 * 1000;
const FULL_RING_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const LOW_URGENCY_ACK_RE =
  /^(?:(?:ок|окей|ok|okay|да|ага|угу|ясно|понял|поняла|понятно|спс|спасибо|благодарю|thx|thanks|лол|lol|кек|ахах+|хах+|👍|👌|❤️|❤|🙏|🔥|😂|🤣|🤝|✨|💯)(?:[\s!.?)]+|$)){1,2}$/i;

function emptyState(): OwedSlotState {
  return { dismissed: {}, snoozedUntil: {}, ignored: [] };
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

/**
 * Computes elapsed milliseconds excluding local quiet hours (23:00–08:00) so
 * overnight hours don't unfairly escalate rings by morning.
 */
export function activeWaitMsExcludingQuietHours(startMs: number, nowMs: number): number {
  if (nowMs <= startMs) return 0;
  const raw = nowMs - startMs;
  // For multi-day spans (>72h), apply proportional daytime factor (15/24) in O(1).
  if (raw > 72 * 3600 * 1000) {
    return Math.round(raw * (15 / 24));
  }
  let active = 0;
  let cursor = startMs;
  while (cursor < nowMs) {
    const d = new Date(cursor);
    const hour = d.getHours();
    const nextHour = new Date(d);
    nextHour.setMinutes(0, 0, 0);
    nextHour.setHours(hour + 1);
    const stepEnd = Math.min(nowMs, nextHour.getTime());
    const isQuiet = hour >= 23 || hour < 8;
    if (!isQuiet) {
      active += stepEnd - cursor;
    }
    cursor = stepEnd;
  }
  return active;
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
};

export function computeOwedStatus(
  dialog: Dialog,
  state: OwedSlotState,
  nowMs: number,
  opts: OwedComputeOptions,
): OwedStatus | null {
  if (opts.streamerMode) return null;
  if (dialog.kind !== "user" || dialog.bot || dialog.archived) return null;
  if (dialog.lastOutgoing || dialog.unread > 0 || dialog.lastDate <= 0) return null;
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
  if (text && LOW_URGENCY_ACK_RE.test(text)) return null;

  const waitMs = activeWaitMsExcludingQuietHours(lastMs, nowMs);
  if (waitMs < MIN_GRACE_MS) return null;

  // Transparent local heuristic: questions gently progress faster (1.35x).
  const isQuestion = text.includes("?");
  const weightedMs = isQuestion ? waitMs * 1.35 : waitMs;
  const ratio = Math.max(0.12, Math.min(1, weightedMs / FULL_RING_MS));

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
    waitMs,
    label: formatOwedDuration(waitMs),
    ratio,
    tier,
    stroke,
  };
}
