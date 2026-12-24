import { liftIn, patchIn } from "./dialogBatch";
import { hasOwnMessageIds, type Dialog } from "./ipc";
import { sanitizeDisplayLabel } from "./textSanitize";

/** Keep IDs while a page can still arrive. If a burst exceeds the budget,
 * discard that response instead of losing earlier deletions. */
export class DialogPageChanges {
  private readonly deleted = new Set<string>();
  private readonly read = new Map<number, number>();
  private readonly muted = new Map<number, boolean>();
  private readonly presence = new Map<number, Dialog["presence"]>();
  get overflow() {
    return this.deleted.size + this.read.size + this.muted.size + this.presence.size > 4096;
  }

  remove(peerId: number | null, ids: number[]) {
    for (const id of ids) {
      if (this.overflow) break;
      this.deleted.add(peerId + ":" + id);
    }
  }

  readInbox(peerId: number, unread: number) {
    if (!this.overflow) this.read.set(peerId, unread);
  }

  observeMuted(peerId: number, muted: boolean) {
    if (!this.overflow) this.muted.set(peerId, muted);
  }

  hasMutedObservation(peerId: number): boolean {
    return this.muted.has(peerId);
  }

  observePresence(peerId: number, presence: Dialog["presence"]) {
    if (!this.overflow) this.presence.set(peerId, presence);
  }

  merge(page: Dialog, current: Dialog | undefined, initial: Dialog | undefined, deleted: boolean) {
    const removed = deleted || this.deleted.has(page.id + ":" + page.lastId) ||
      (!hasOwnMessageIds(page.id) && this.deleted.has("null:" + page.lastId));
    const unread = this.read.get(page.id);
    if (!current && unread !== undefined) page = applyInboxRead(page, unread);
    const merged = mergeDialogPageRow(page, current, initial, removed, unread !== undefined);
    // An event that repeats the displayed value is still a newer observation.
    // Keep it even if no immutable dialog row changed, or no row existed yet.
    const muted = this.muted.get(page.id) ?? merged.muted;
    const presence = this.presence.has(page.id) ? this.presence.get(page.id)! : merged.presence;
    return muted === merged.muted && presence === merged.presence ? merged : { ...merged, muted, presence };
  }
}

export function applyInboxRead(page: Dialog, unread: number): Dialog {
  return { ...page, unread, ...(unread === 0 ? { unreadMark: false } : {}) };
}

export const emptyPreview = {
  lastId: 0, lastText: "", lastDate: 0, lastOutgoing: false,
  lastSenderId: undefined, lastReplySenderId: undefined,
};

/** Merge independent live fields over a delayed dialog page. The snapshot
 * contains references to the immutable original rows, not a second deep copy. */
export function mergeDialogPageRow(
  page: Dialog,
  current: Dialog | undefined,
  initial: Dialog | undefined,
  deleted: boolean,
  readDuringLoad = false,
): Dialog {
  if (!current) return deleted ? { ...page, ...emptyPreview } : page;
  const live = current !== initial;
  const newer = current.lastDate > page.lastDate ||
    (current.lastDate === page.lastDate && current.lastId > page.lastId);
  const edited = live && current.lastId === page.lastId && initial?.lastText !== current.lastText;
  // A deletion can already have restored the previous head by the time this
  // page returns. The request snapshot survives eviction of the tombstone.
  const replaced = live && initial?.lastId === page.lastId && current.lastId !== page.lastId && page.lastId > 0;
  const keepHead = newer || edited || replaced || deleted;
  const unread = readDuringLoad || newer || replaced || deleted || (live && initial?.unread !== current.unread)
    ? current.unread : page.unread;
  const unreadMark = readDuringLoad || deleted || replaced || (live && initial?.unreadMark !== current.unreadMark)
    ? current.unreadMark : page.unreadMark;
  // A new placeholder's default false is not an authoritative mute observation.
  const muted = live && initial && initial.muted !== current.muted ? current.muted : page.muted;
  const archived = live && initial?.archived !== current.archived ? current.archived : page.archived;
  // A message can create a placeholder without pin or presence metadata.
  // Only override those fields when we observed a change to an existing row.
  const serverChanged = live && initial && (initial.serverPinned !== current.serverPinned ||
    initial.serverPinOrder !== current.serverPinOrder);
  const localChanged = live && initial && initial.localPinOrder !== current.localPinOrder;
  const pinnedChanged = serverChanged || localChanged || (live && initial && initial.pinned !== current.pinned);
  const presence = live && initial && initial.presence !== current.presence ? current.presence : page.presence;
  const readOutbox = Math.max(current.readOutbox, page.readOutbox);
  if (!keepHead && unread === page.unread && unreadMark === page.unreadMark && readOutbox === page.readOutbox &&
      muted === page.muted && archived === page.archived && !pinnedChanged && presence === page.presence) return page;
  const next = { ...page, unread, unreadMark, muted, archived, readOutbox, presence };
  if (pinnedChanged) next.pinned = current.pinned;
  if (serverChanged) {
    next.serverPinned = current.serverPinned;
    next.serverPinOrder = current.serverPinOrder;
  }
  if (localChanged) next.localPinOrder = current.localPinOrder;
  if (keepHead) {
    const head = deleted && current.lastId === page.lastId ? emptyPreview : current;
    next.lastId = head.lastId;
    next.lastText = head.lastText;
    next.lastDate = head.lastDate;
    next.lastOutgoing = head.lastOutgoing;
    next.lastSenderId = head.lastSenderId;
    next.lastReplySenderId = head.lastReplySenderId;
  }
  return next;
}

/** null disables folder badges, so no unread rows need to be retained. */
export function summarizeDialogs(rows: Dialog[], countMuted: boolean | null) {
  let unreadTotal = 0;
  let archivedCount = 0;
  const archivedPreviewNames: string[] = [];
  const unreadDialogs: Dialog[] = [];
  for (const d of rows) {
    if (d.archived) {
      archivedCount++;
      if (archivedPreviewNames.length < 3) {
        const title = sanitizeDisplayLabel(d.title).trim();
        if (title) archivedPreviewNames.push(title);
      }
    } else if (!d.muted) unreadTotal += d.unread;
    if (countMuted !== null && (d.unread > 0 || d.unreadMark) && (countMuted || !d.muted)) unreadDialogs.push(d);
  }
  return { unreadTotal, archivedCount, archivedPreviewNames, unreadDialogs };
}

// Keep only row positions, never the dialogs themselves. The first half
// holds bucket heads and the second links collisions. Zero ends a chain.
// Compare the original IDs, including negative channel IDs wider than 32 bits.
class DialogPositions {
  private readonly links: Uint16Array | Uint32Array;

  constructor(rows: Dialog[]) {
    const n = rows.length;
    const links = n <= 65535 ? new Uint16Array(2 * n) : new Uint32Array(2 * n);
    this.links = links;
    for (let i = 0; i < n; i++) {
      const bucket = Math.abs(rows[i].id % n);
      links[n + i] = links[bucket];
      links[bucket] = i + 1;
    }
  }

  find(rows: Dialog[], id: number) {
    const n = rows.length;
    for (let p = this.links[Math.abs(id % n)]; p; p = this.links[n + p - 1]) {
      if (rows[p - 1].id === id) return p - 1;
    }
    return -1;
  }
}

// Only immutable lists with the same order may share an index.
const positions = new WeakMap<Dialog[], DialogPositions>();

export function findDialog(rows: Dialog[], id: number) {
  const index = positions.get(rows);
  return index ? rows[index.find(rows, id)] : rows.find((row) => row.id === id);
}

/** Small batches scan directly. On a burst, index the order once and defer
 * moves until publication. Pin events supply a complete order via replace(). */
export class DialogUpdates {
  private writable = false;
  private lookups = 0;
  private lastAt = -1;
  private index?: DialogPositions;
  private moved?: Map<number, Dialog>;

  constructor(private base: Dialog[]) {
    this.index = positions.get(base);
  }

  private ensureIndex(id: number) {
    if (this.index || this.base.length < 64 || this.base[this.lastAt]?.id === id) return;
    // A read-only strip of recent chats often fits in the first few rows.
    if (++this.lookups < 6 || (!this.writable && this.lastAt >= 0 && this.lastAt < 64)) return;
    this.index = new DialogPositions(this.base);
  }

  get(id: number): Dialog | undefined {
    const moved = this.moved?.get(id);
    if (moved) return moved;
    if (this.base[this.lastAt]?.id === id) return this.base[this.lastAt];
    this.ensureIndex(id);
    this.lastAt = this.index?.find(this.base, id) ?? this.base.findIndex((row) => row.id === id);
    return this.base[this.lastAt];
  }

  private mutable() {
    if (!this.writable) {
      this.base = this.base.slice();
      this.writable = true;
    }
    return this.base;
  }

  /** Flag/preview updates keep identity and pin membership. */
  patch(id: number, change: Partial<Omit<Dialog, "id" | "pinned">>) {
    const current = this.get(id);
    if (!current) return;
    if (this.moved?.has(id)) this.moved.set(id, { ...current, ...change });
    else patchIn(this.mutable(), id, change, this.lastAt);
  }

  /** This path only receives messages. A new chat is always unpinned. */
  lift(updated: Dialog) {
    this.ensureIndex(updated.id);
    const at = this.index?.find(this.base, updated.id) ?? this.lastAt;
    if (!this.index || updated.pinned || this.base[at]?.pinned) {
      // A change of pin membership shifts unrelated positions too.
      if (this.index && this.base[at]?.pinned !== updated.pinned) {
        this.rows();
        this.index = undefined;
      }
      this.lastAt = liftIn(this.mutable(), updated, at);
      return;
    }
    this.moved ??= new Map();
    this.moved.delete(updated.id);
    this.moved.set(updated.id, updated);
  }

  replace(rows: Dialog[]) {
    this.base = rows;
    this.writable = false;
    this.index = positions.get(rows);
    this.moved = undefined;
    this.lookups = 0;
    this.lastAt = -1;
  }

  /** Preserve reference for read-only batches. Newest unpinned lifts come
   * immediately after pinned rows, just as with repeated liftIn calls. */
  rows(): Dialog[] {
    if (this.moved) {
      if (this.moved.size === 1) {
        const [row] = this.moved.values();
        liftIn(this.mutable(), row, this.index?.find(this.base, row.id));
        this.replace(this.base);
      } else {
        const result: Dialog[] = [];
        let i = 0;
        while (this.base[i]?.pinned) result.push(this.base[i++]);
        const moved = [...this.moved.values()];
        for (let j = moved.length - 1; j >= 0; j--) result.push(moved[j]);
        for (; i < this.base.length; i++) {
          if (!this.moved.has(this.base[i].id)) result.push(this.base[i]);
        }
        this.replace(result);
      }
    } else if (this.index) {
      positions.set(this.base, this.index);
    }
    this.writable = false;
    return this.base;
  }
}
