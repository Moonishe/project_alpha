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

function eligible(dialog: Dialog, cfg: AutoArchiveSettings, nowSec: number): boolean {
  if (!cfg.autoArchiveEnabled || dialog.id === TELEGRAM_SERVICE_PEER_ID || dialog.kind === "saved" || dialog.archived) return false;
  if (cfg.autoArchiveSkipPinned && dialog.pinned) return false;
  if (cfg.autoArchiveSkipUnread && (dialog.unread > 0 || dialog.unreadMark)) return false;
  if (cfg.autoArchiveOnlyPrivate && dialog.kind !== "user") return false;
  return (
    (cfg.autoArchiveMuted && dialog.muted) ||
    (cfg.autoArchiveNonContacts && dialog.kind === "user" && !dialog.contact && !dialog.bot) ||
    (cfg.autoArchiveBots && dialog.bot) ||
    (cfg.autoArchiveInactive && dialog.lastDate > 0 &&
      nowSec - dialog.lastDate >= Math.max(1, cfg.autoArchiveInactiveHours) * 3600)
  );
}

/** Pure filter for previews and incoming dialog updates. */
export function evaluateAutoArchive(
  dialogs: Dialog[],
  cfg: AutoArchiveSettings,
  nowSec = Math.floor(Date.now() / 1000),
): Dialog[] {
  return cfg.autoArchiveEnabled ? dialogs.filter((d) => eligible(d, cfg, nowSec)) : [];
}

export type AutoArchiveResult = {
  archivedIds: number[];
  floodWaitSec: number | null;
  failedCount?: number;
  busy?: boolean;
};

export function autoArchiveSummaryText(result: AutoArchiveResult): string {
  if (result.busy) return "Архивация уже выполняется";
  const parts: string[] = [];
  if (result.archivedIds.length) parts.push(`Архивировано чатов: ${result.archivedIds.length}`);
  if (result.failedCount) parts.push(`Не удалось архивировать: ${result.failedCount}`);
  if (result.floodWaitSec !== null) parts.push(`Повторите через ${result.floodWaitSec} с`);
  return parts.join(". ") || "Подходящих чатов не найдено";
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
): Promise<AutoArchiveResult> {
  const readLive = () => opts?.getLiveState?.() ?? { dialogs, cfg };
  const initial = readLive();
  const candidates = new Map<number, number>();
  const initialNow = opts?.nowSec ?? Math.floor(Date.now() / 1000);
  initial.dialogs.forEach((dialog, index) => {
    if (eligible(dialog, initial.cfg, initialNow)) candidates.set(dialog.id, index);
  });
  const staggerMs = opts?.staggerMs ?? 350;
  const archivedIds: number[] = [];

  let failedCount = 0;
  let remaining = candidates.size;
  let reindexed: Dialog[] | undefined;
  const result = (floodWaitSec: number | null): AutoArchiveResult =>
    failedCount ? { archivedIds, floodWaitSec, failedCount } : { archivedIds, floodWaitSec };
  for (const [targetId, index] of candidates) {
    if (opts?.signal?.aborted) break;
    remaining--;
    const live = readLive();
    if (!live.cfg.autoArchiveEnabled) break;
    // Flag patches replace the array but usually preserve positions. On a move,
    // refresh only existing keys so the original set and order stay intact.
    let current = live.dialogs[index];
    if (current?.id !== targetId) {
      if (reindexed === live.dialogs) continue;
      live.dialogs.forEach(({ id }, position) => {
        if (candidates.has(id)) candidates.set(id, position);
      });
      reindexed = live.dialogs;
      current = live.dialogs[candidates.get(targetId)!];
      if (current?.id !== targetId) continue;
    }
    if (!eligible(current, live.cfg, opts?.nowSec ?? Math.floor(Date.now() / 1000))) continue;
    // An await can allow even the same array to change in place.
    reindexed = undefined;
    try {
      await archiveFn(targetId);
      archivedIds.push(targetId);
    } catch (err) {
      // An in-flight RPC can report a real cooldown after an account switch.
      const flood = parseFloodWaitSec(err);
      if (flood !== null) return result(flood);
      if (opts?.signal?.aborted) break;
      failedCount++;
    }
    if (remaining > 0 && staggerMs > 0) {
      const ok = await sleepAbortable(staggerMs, opts?.signal);
      if (!ok) break;
    }
  }

  return result(null);
}
