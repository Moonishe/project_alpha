import type { Dialog } from "./ipc";

export type AutoArchiveSettings = {
  autoArchiveEnabled: boolean;
  autoArchiveMuted: boolean;
  autoArchiveNonContacts: boolean;
  autoArchiveBots: boolean;
  autoArchiveInactive: boolean;
  autoArchiveInactiveHours: number;
  autoArchiveSkipPinned: boolean;
  autoArchiveSkipUnread: boolean;
  autoArchiveOnlyPrivate: boolean;
};

const TELEGRAM_SERVICE_PEER_ID = 777000;

/**
 * Pure filter returning dialogs that should be archived under the given settings.
 */
export function evaluateAutoArchive(
  dialogs: Dialog[],
  cfg: AutoArchiveSettings,
  nowSec = Math.floor(Date.now() / 1000),
): Dialog[] {
  if (!cfg.autoArchiveEnabled) return [];

  const inactiveThresholdSec = Math.max(1, cfg.autoArchiveInactiveHours) * 3600;
  const result: Dialog[] = [];

  for (const dialog of dialogs) {
    if (dialog.id === TELEGRAM_SERVICE_PEER_ID) continue;
    if (dialog.kind === "saved") continue;
    if (dialog.archived) continue;
    if (cfg.autoArchiveSkipPinned && dialog.pinned) continue;
    if (cfg.autoArchiveSkipUnread && dialog.unread > 0) continue;
    if (cfg.autoArchiveOnlyPrivate && dialog.kind !== "user") continue;

    const matchMuted = cfg.autoArchiveMuted && dialog.muted;
    const matchNonContacts =
      cfg.autoArchiveNonContacts && dialog.kind === "user" && !dialog.contact && !dialog.bot;
    const matchBots = cfg.autoArchiveBots && dialog.bot;
    const matchInactive =
      cfg.autoArchiveInactive &&
      dialog.lastDate > 0 &&
      nowSec - dialog.lastDate >= inactiveThresholdSec;

    if (matchMuted || matchNonContacts || matchBots || matchInactive) {
      result.push(dialog);
    }
  }

  return result;
}

export function parseFloodWaitSec(err: unknown): number | null {
  if (err && typeof err === "object") {
    const obj = err as { code?: unknown; waitSeconds?: unknown; message?: unknown };
    const code = typeof obj.code === "string" ? obj.code.trim().toUpperCase() : "";
    const wait =
      typeof obj.waitSeconds === "number" && Number.isFinite(obj.waitSeconds)
        ? obj.waitSeconds
        : null;
    if (
      code === "FLOOD_WAIT" ||
      code === "FLOOD_PREMIUM_WAIT" ||
      code === "SLOWMODE_WAIT" ||
      code.startsWith("FLOOD_WAIT") ||
      code.startsWith("FLOOD_PREMIUM_WAIT") ||
      code.startsWith("SLOWMODE_WAIT")
    ) {
      if (wait !== null) return wait > 0 ? Math.ceil(wait) : 1;
      const fromCode = parseFloodWaitFromText(code);
      if (fromCode !== null) return fromCode;
      const fromMsg = parseFloodWaitFromText(typeof obj.message === "string" ? obj.message : "");
      return fromMsg ?? 30;
    }
    if (wait !== null && wait > 0 && /FLOOD|SLOWMODE/i.test(code)) {
      return Math.ceil(wait);
    }
    if (typeof obj.message === "string") {
      const fromMsg = parseFloodWaitFromText(obj.message);
      if (fromMsg !== null) return fromMsg;
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return parseFloodWaitFromText(msg);
}

function parseFloodWaitFromText(msg: string): number | null {
  if (!msg) return null;
  const m =
    msg.match(/(?:FLOOD_(?:PREMIUM_)?WAIT|SLOWMODE_WAIT)[_\s:]*(\d+)/i) ??
    msg.match(/wait of (\d+)\s*seconds?/i);
  if (!m) return null;
  const sec = Number(m[1]);
  return Number.isFinite(sec) && sec > 0 ? Math.ceil(sec) : 1;
}

export async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return true;
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Archives matching dialogs one by one with an abortable stagger delay,
 * re-checking live dialog/settings state right before each RPC and halting cleanly on FLOOD_WAIT.
 */
export async function runAutoArchiveSweep(
  dialogs: Dialog[],
  cfg: AutoArchiveSettings,
  archiveFn: (dialogId: number) => Promise<void>,
  opts?: {
    staggerMs?: number;
    nowSec?: number;
    signal?: AbortSignal;
    getLiveState?: () => { dialogs: Dialog[]; cfg: AutoArchiveSettings };
  },
): Promise<{ archivedIds: number[]; floodWaitSec: number | null }> {
  const readLive = () => opts?.getLiveState?.() ?? { dialogs, cfg };
  const initial = readLive();
  const candidateIds = evaluateAutoArchive(initial.dialogs, initial.cfg, opts?.nowSec).map((d) => d.id);
  const staggerMs = opts?.staggerMs ?? 350;
  const archivedIds: number[] = [];

  for (let i = 0; i < candidateIds.length; i += 1) {
    if (opts?.signal?.aborted) break;
    const targetId = candidateIds[i];
    const live = readLive();
    const stillEligible = evaluateAutoArchive(live.dialogs, live.cfg, opts?.nowSec).some(
      (d) => d.id === targetId,
    );
    if (!stillEligible) continue;
    try {
      await archiveFn(targetId);
      archivedIds.push(targetId);
    } catch (err) {
      if (opts?.signal?.aborted) break;
      const flood = parseFloodWaitSec(err);
      if (flood !== null) {
        return { archivedIds, floodWaitSec: flood };
      }
      // Non-flood error on one chat should not abort remaining chats.
    }
    if (i + 1 < candidateIds.length && staggerMs > 0) {
      const ok = await sleepAbortable(staggerMs, opts?.signal);
      if (!ok) break;
    }
  }

  return { archivedIds, floodWaitSec: null };
}
