import { isValidPrivacySlot } from './ghostModeState';
import { evaluateDialogSwipe } from './gestures/recognizer';

export interface ArchiveReceipt { slot: string; peerId: number; revision: number; before: boolean; archived: boolean }
export interface ArchiveRequest {
  slot: string; peerId: number; archived: boolean;
  current: () => boolean;
  read: () => boolean | undefined;
  write: () => Promise<void>;
  apply: () => void;
  expectedRevision?: number;
  automatic?: boolean;
  eligible?: () => boolean;
  /** Refresh an uncertain prior outcome before another write. */
  reconcile?: () => Promise<boolean>;
}
/** One serial lane per account/peer. Revision is reserved when intent arrives. */
export function createArchiveOperations() {
  const lanes = new Map<string, Promise<unknown>>();
  const revisions = new Map<string, number>();
  const uncertain = new Set<string>();
  const key = (slot: string, peer: number) => JSON.stringify([slot, peer]);
  const revision = (slot: string, peer: number) => revisions.get(key(slot, peer)) ?? 0;
  function set(request: ArchiveRequest): Promise<ArchiveReceipt | null> {
    const { slot, peerId, archived } = request;
    if (!isValidPrivacySlot(slot) || !Number.isSafeInteger(peerId) || !peerId || !request.current()) return Promise.resolve(null);
    const id = key(slot, peerId);
    if (request.expectedRevision !== undefined && revision(slot, peerId) !== request.expectedRevision) return Promise.resolve(null);
    if (request.automatic && lanes.has(id)) return Promise.resolve(null);
    let rev = revision(slot, peerId) + (request.automatic ? 0 : 1);
    if (!request.automatic) revisions.set(id, rev);
    const run = (lanes.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!request.current() || revision(slot, peerId) !== rev || request.eligible?.() === false) return null;
      if (uncertain.has(id)) {
        if (!request.reconcile) throw new Error('Не удалось уточнить состояние архива. Обновите список и повторите.');
        const reconciled = await request.reconcile();
        if (!request.current() || revision(slot, peerId) !== rev || request.eligible?.() === false) return null;
        if (!reconciled) throw new Error('Не удалось уточнить состояние архива. Обновите список и повторите.');
        uncertain.delete(id);
      }
      if (!request.current() || revision(slot, peerId) !== rev || request.eligible?.() === false) return null;
      const before = request.read();
      if (before === undefined || before === archived) return null;
      if (request.automatic) { rev += 1; revisions.set(id, rev); }
      try { await request.write(); } catch (error) { uncertain.add(id); throw error; }
      if (!request.current()) return null;
      request.apply();
      return revision(slot, peerId) === rev ? { slot, peerId, revision: rev, before, archived } : null;
    });
    lanes.set(id, run);
    void run.finally(() => { if (lanes.get(id) === run) lanes.delete(id); }).catch(() => {});
    return run;
  }
  return { set, revision, isLatest: (receipt: ArchiveReceipt) => revision(receipt.slot, receipt.peerId) === receipt.revision };
}

export async function findDialogAcrossPages<T extends { id: number }>(
  loadPage: (reset: boolean) => Promise<{ dialogs: T[]; done: boolean; resync_id?: number }>,
  peerId: number,
  isCurrent: () => boolean,
  maxPages = 20,
): Promise<T | null> {
  const seenIds = new Set<number>();
  let resyncId: number | undefined;
  for (let i = 0; i < maxPages; i++) {
    if (!isCurrent()) return null;
    const page = await loadPage(i === 0);
    if (!isCurrent()) return null;
    if (i === 0) {
      resyncId = page.resync_id;
    } else if (resyncId !== undefined && page.resync_id !== undefined && page.resync_id !== resyncId) {
      return null;
    }
    const found = page.dialogs.find((dialog) => dialog.id === peerId);
    if (found) return found;
    if (page.done || page.dialogs.length === 0) return null;
    const before = seenIds.size;
    for (const dialog of page.dialogs) seenIds.add(dialog.id);
    if (seenIds.size === before) return null;
  }
  return null;
}

export function archiveSwipeProgress(dx: number, width: number, wasReady = false) {
  const result = evaluateDialogSwipe(dx, width, { wasReady });
  return {
    threshold: result.threshold,
    ready: result.ready,
    progress: result.direction === 'right' ? result.progress : 0,
    x: result.direction === 'right' ? result.x : 0,
  };
}
