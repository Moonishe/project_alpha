import { describe, expect, it } from "vitest";
import { liftIn, patchIn } from "./dialogBatch";
import { DialogPageChanges, DialogUpdates, findDialog, mergeDialogPageRow } from "./dialogUpdates";
import { makeDialog } from "./test-setup/fixtures";

function list(size: number) {
  return Array.from({ length: size }, (_, i) => makeDialog({ id: i + 1, pinned: i < 5 }));
}

describe("DialogUpdates", () => {
  it.each([0, 63, 64, 2000])("matches sequential moves and patches across a %i-row list", (size) => {
    const initial = list(size);
    let expected = initial.slice();
    const batch = new DialogUpdates(initial);
    let seed = 13579;
    for (let i = 1; i <= 600; i++) {
      seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
      const id = i % 7 === 0 ? 1 : 1 + seed % (size + 12);
      const row = expected.find((d) => d.id === id);
      expect(batch.get(id)).toEqual(row);
      if (i % 3 === 0) {
        const patch = { muted: i % 2 === 0, unread: i };
        patchIn(expected, id, patch);
        batch.patch(id, patch);
      } else {
        const next = { ...(row ?? makeDialog({ id })), lastId: i, lastText: String(i) };
        liftIn(expected, next);
        batch.lift(next);
      }
      if (i % 125 === 0) expect(batch.rows()).toEqual(expected);
      if (i % 213 === 0) {
        const [pinned, ...tail] = expected;
        expected = [...tail, { ...pinned, pinned: false }];
        batch.replace(expected.slice());
      }
    }
    expect(batch.rows()).toEqual(expected);
    expect(initial).toEqual(list(size));
  });

  it("keeps the original array for read-only lookups and missing peers", () => {
    const initial = list(120);
    const batch = new DialogUpdates(initial);
    for (let id = 130; id < 230; id++) batch.patch(id, { unread: 55 });
    expect(batch.get(7)).toBe(initial[6]);
    expect(batch.rows()).toBe(initial);
  });

  it.each([3, 8])("does not index the full list for repeated updates of peer %i", (peer) => {
    let reads = 0;
    const initial = list(2000).map((row) => ({ ...row, get id() { reads++; return row.id; } }));
    const batch = new DialogUpdates(initial);
    for (let i = 0; i < 100; i++) batch.lift({ ...batch.get(peer)!, lastId: i });
    expect(batch.rows()[peer === 3 ? 2 : 5]).toMatchObject({ id: peer, lastId: 99 });
    expect(reads).toBeLessThan(1000);
    expect(initial[peer - 1].lastId).not.toBe(99);
  });

  it("reads a short list of recent chats without touching the tail", () => {
    const rows = list(2000);
    Object.defineProperty(rows[1999], "id", { get() { throw new Error("unnecessary scan"); } });
    const batch = new DialogUpdates(rows);
    for (let id = 1; id <= 24; id++) expect(batch.get(id)).toBe(rows[id - 1]);
  });

  it("reuses positions across flag batches but never after reordering or between lists", () => {
    let visits = 0;
    const initial = list(2000).map((row) => ({ ...row, get id() { visits++; return row.id; } }));
    const warm = new DialogUpdates(initial);
    for (let id = 1; id <= 10; id++) warm.patch(id, { muted: true });
    const first = warm.rows();
    visits = 0;
    const later = new DialogUpdates(first);
    for (let id = 1990; id <= 2000; id++) later.patch(id, { unread: id });
    const second = later.rows();
    expect(visits).toBeLessThan(50);
    expect(first.at(-1)?.unread).not.toBe(2000);
    expect(second.at(-1)?.unread).toBe(2000);
    later.lift(second.at(-1)!);
    const reordered = later.rows();
    expect(reordered[5]).toBe(second.at(-1));
    expect(new DialogUpdates(reordered).get(6)).toBe(first[5]);
    expect(new DialogUpdates(first).get(2000)).toBe(initial.at(-1));
    const other = list(2000);
    expect(new DialogUpdates(other).get(2000)).toBe(other.at(-1));
  });

  it("resolves collisions without truncating IDs or reusing positions after pin changes", () => {
    const rows = list(64).map((row, i) => ({ ...row, id: (i % 2 ? -1 : 1) * (1_000_000_000_001 + 64 * i) }));
    const batch = new DialogUpdates(rows);
    for (const row of rows) batch.patch(row.id, { unread: 2 });
    const original = batch.rows();
    for (const row of original) expect(findDialog(original, row.id)).toBe(row);
    expect(findDialog(original, 1)).toBeUndefined();
    batch.lift(original[55]);
    batch.lift({ ...original[40], pinned: true });
    batch.lift({ ...original[3], pinned: false });
    const result = batch.rows();
    expect(result).toHaveLength(64);
    expect(result[0].id).toBe(original[40].id);
    for (const row of result) expect(batch.get(row.id)).toBe(row);
    expect(findDialog(original, original[40].id)).toBe(original[40]);
  });

  it("bounds row visits for large bursts, including repeated moves of one peer", () => {
    let reads = 0;
    const initial = list(2000).map((row) => {
      const id = row.id;
      return { ...row, get id() { reads++; return id; } };
    });
    const batch = new DialogUpdates(initial);
    for (let i = 0; i < 500; i++) {
      const id = i % 2 ? 1999 : 2000 - i;
      const current = batch.get(id)!;
      batch.lift({ ...current, lastId: i + 1 });
      batch.patch(id, { unread: i + 1 });
    }
    const rows = batch.rows();
    expect(rows).toHaveLength(2000);
    expect(rows[5]).toMatchObject({ id: 1999, unread: 500 });
    expect(reads).toBeLessThan(20000);
  });
});

describe("DialogPageChanges", () => {
  it("preserves identical mute and presence observations, even when the row was absent", () => {
    const changes = new DialogPageChanges();
    const offline = { kind: "offline" as const, at: 100 };
    const initial = makeDialog({ id: 7, muted: false, presence: offline });
    const stale = makeDialog({ id: 7, muted: true, presence: { kind: "online", at: 200 } });
    changes.observeMuted(7, false);
    changes.observePresence(7, offline);
    expect(changes.merge(stale, initial, initial, false)).toMatchObject({ muted: false, presence: offline });
    expect(changes.merge(stale, undefined, undefined, false)).toMatchObject({ muted: false, presence: offline });
    expect(new DialogPageChanges().merge(stale, initial, initial, false)).toBe(stale);
    changes.observeMuted(7, true);
    expect(changes.merge(stale, initial, initial, false).muted).toBe(true);
  });

  it("does not let a new placeholder's default mute overwrite an authoritative page", () => {
    const page = makeDialog({ id: 7, muted: true });
    const stub = makeDialog({ id: 7, muted: false });
    expect(new DialogPageChanges().merge(page, stub, undefined, false).muted).toBe(true);
  });

  it("deduplicates repeated observations and shares the existing overflow budget", () => {
    const changes = new DialogPageChanges();
    for (let i = 0; i < 8192; i++) changes.observeMuted(7, i % 2 === 0);
    expect(changes.overflow).toBe(false);
    for (let id = 1; id <= 4096; id++) changes.observePresence(id, null);
    expect(changes.overflow).toBe(true);
  });

  it("respects channel message namespaces even after outbox eviction", () => {
    const changes = new DialogPageChanges();
    changes.remove(null, [12]);
    changes.remove(7, [13]);
    const channel = makeDialog({ id: -1000000000005, lastId: 12 });
    const other = makeDialog({ id: 8, lastId: 13 });
    expect(changes.merge(channel, undefined, undefined, false)).toBe(channel);
    expect(changes.merge(other, undefined, undefined, false)).toBe(other);
    expect(changes.merge({ ...other, lastId: 12 }, undefined, undefined, false).lastId).toBe(0);
    expect(changes.merge({ ...other, id: 7 }, undefined, undefined, false).lastId).toBe(0);
  });

  it("preserves a read even when it returns to the original value, only for the pending request", () => {
    const changes = new DialogPageChanges();
    changes.readInbox(7, 0);
    const initial = makeDialog({ id: 7, unread: 0 });
    const stale = { ...initial, unread: 5, unreadMark: true };
    expect(changes.merge(stale, initial, initial, false).unread).toBe(0);
    expect(changes.merge(stale, undefined, undefined, false)).toMatchObject({ unread: 0, unreadMark: false });
    expect(new DialogPageChanges().merge(stale, initial, initial, false)).toBe(stale);
  });
});

describe("mergeDialogPageRow", () => {
  it("preserves server pin reordering and presence changes across a delayed page", () => {
    const initial = makeDialog({ pinned: true, serverPinned: true, serverPinOrder: 3, presence: null });
    const now = makeDialog({ ...initial, serverPinOrder: 1, presence: { kind: "online", at: 500 } });
    const page = { ...initial, title: "new title", localPinOrder: 9 };
    expect(mergeDialogPageRow(page, now, initial, false)).toEqual({ ...page, serverPinOrder: 1, presence: now.presence });
  });

  it("keeps a live unpin but accepts authoritative pins for a newly seen peer", () => {
    const page = makeDialog({ pinned: true, serverPinned: true, serverPinOrder: 3 });
    const now = { ...page, pinned: false, serverPinned: false, serverPinOrder: 0 };
    expect(mergeDialogPageRow(page, now, page, false)).toEqual(now);
    expect(mergeDialogPageRow(page, now, undefined, false)).toEqual(page);
  });
  it("keeps message and read changes while accepting unrelated fresh metadata", () => {
    const initial = makeDialog({ lastId: 8, lastText: "before", unread: 8 });
    const now = { ...initial, lastText: "after", muted: true, unread: 0, readOutbox: 15 };
    const page = { ...initial, title: "new", readOutbox: 9 };
    expect(mergeDialogPageRow(page, now, initial, false)).toEqual({ ...now, title: "new" });
    expect(mergeDialogPageRow(page, initial, initial, false)).toBe(page);
  });

  it("never reveals a removed head on cold start or after the previous message is restored", () => {
    const page = makeDialog({ lastId: 8, lastText: "removed", lastDate: 123, lastSenderId: 6 });
    const prev = makeDialog({ lastId: 7, lastText: "previous", lastDate: 100 });
    expect(mergeDialogPageRow(page, undefined, undefined, true)).toMatchObject({
      lastId: 0, lastDate: 0, lastText: "", lastSenderId: undefined,
    });
    expect(mergeDialogPageRow(page, prev, page, true)).toMatchObject(prev);
    expect(mergeDialogPageRow({ ...page, unread: 1 }, prev, prev, true)).toMatchObject(prev);
  });
});
