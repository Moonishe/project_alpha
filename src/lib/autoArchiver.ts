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

function parseFloodWaitSec(err: unknown): number | null {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const m = msg.match(/FLOOD_WAIT[_\s:]*(\d+)/i);
  if (!m) return null;
  const sec = Number(m[1]);
  return Number.isFinite(sec) && sec > 0 ? sec : 1;
}

/**
 * Archives matching dialogs one by one with a stagger delay, halting cleanly on FLOOD_WAIT.
 */
export async function runAutoArchiveSweep(
  dialogs: Dialog[],
  cfg: AutoArchiveSettings,
  archiveFn: (dialogId: number) => Promise<void>,
  opts?: { staggerMs?: number; nowSec?: number; signal?: AbortSignal },
): Promise<{ archivedIds: number[]; floodWaitSec: number | null }> {
  const targets = evaluateAutoArchive(dialogs, cfg, opts?.nowSec);
  const staggerMs = opts?.staggerMs ?? 350;
  const archivedIds: number[] = [];

  for (let i = 0; i < targets.length; i += 1) {
    if (opts?.signal?.aborted) break;
    const target = targets[i];
    try {
      await archiveFn(target.id);
      archivedIds.push(target.id);
    } catch (err) {
      const flood = parseFloodWaitSec(err);
      if (flood !== null) {
        return { archivedIds, floodWaitSec: flood };
      }
      // Non-flood error on one chat should not abort remaining chats.
    }
    if (i + 1 < targets.length && staggerMs > 0 && !opts?.signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, staggerMs));
    }
  }

  return { archivedIds, floodWaitSec: null };
}
