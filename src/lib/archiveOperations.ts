import { isValidPrivacySlot } from './ghostModeState';
import { evaluateDialogSwipe } from './gestures/recognizer';

export interface ArchiveReceipt { slot: string; peerId: number; revision: number; before: boolean; archived: boolean }
export type ArchiveResult = { status: 'applied'; receipt: ArchiveReceipt } | { status: 'unchanged' | 'skipped' };
const skipped = { status: 'skipped' } as const;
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
  function set(request: ArchiveRequest): Promise<ArchiveResult> {
    const { slot, peerId, archived } = request;
    if (!isValidPrivacySlot(slot) || !Number.isSafeInteger(peerId) || !peerId || !request.current()) return Promise.resolve(skipped);
    const id = key(slot, peerId);
    if (request.expectedRevision !== undefined && revision(slot, peerId) !== request.expectedRevision) return Promise.resolve(skipped);
    if (request.automatic && lanes.has(id)) return Promise.resolve(skipped);
    let rev = revision(slot, peerId) + (request.automatic ? 0 : 1);
    if (!request.automatic) revisions.set(id, rev);
    const run = (lanes.get(id) ?? Promise.resolve()).catch(() => {}).then(async (): Promise<ArchiveResult> => {
      if (!request.current() || revision(slot, peerId) !== rev || request.eligible?.() === false) return skipped;
      if (uncertain.has(id)) {
        if (!request.reconcile) throw new Error('Не удалось уточнить состояние архива. Обновите список и повторите.');
        const reconciled = await request.reconcile();
        if (!request.current() || revision(slot, peerId) !== rev || request.eligible?.() === false) return skipped;
        if (!reconciled) throw new Error('Не удалось уточнить состояние архива. Обновите список и повторите.');
        uncertain.delete(id);
      }
      if (!request.current() || revision(slot, peerId) !== rev || request.eligible?.() === false) return skipped;
      const before = request.read();
      if (before === undefined) return skipped;
      if (before === archived) return { status: 'unchanged' };
      if (request.automatic) { rev += 1; revisions.set(id, rev); }
      try { await request.write(); } catch (error) { uncertain.add(id); throw error; }
      if (!request.current()) return skipped;
      request.apply();
      return revision(slot, peerId) === rev ? { status: 'applied', receipt: { slot, peerId, revision: rev, before, archived } } : skipped;
    });
    lanes.set(id, run);
    void run.finally(() => { if (lanes.get(id) === run) lanes.delete(id); }).catch(() => {});
    return run;
  }
  return { set, revision, isLatest: (receipt: ArchiveReceipt) => revision(receipt.slot, receipt.peerId) === receipt.revision };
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
