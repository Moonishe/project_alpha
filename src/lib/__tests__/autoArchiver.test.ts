import { describe, expect, it, vi } from "vitest";
import { autoArchiveSummaryText, evaluateAutoArchive, runAutoArchiveSweep, type AutoArchiveSettings } from "../autoArchiver";
import { makeDialog } from "../test-setup/fixtures";

const cfg: AutoArchiveSettings = {
  autoArchiveEnabled: true,
  autoArchiveMuted: true,
  autoArchiveNonContacts: false,
  autoArchiveBots: false,
  autoArchiveInactive: false,
  autoArchiveInactiveHours: 24,
  autoArchiveSkipPinned: true,
  autoArchiveSkipUnread: true,
  autoArchiveOnlyPrivate: false,
};

describe("automatic archive", () => {
  it("respects a manual unread mark even when the numeric counter is zero", () => {
    const marked = makeDialog({ muted: true, unread: 0, unreadMark: true });
    expect(evaluateAutoArchive([marked], cfg)).toEqual([]);
    expect(evaluateAutoArchive([marked], { ...cfg, autoArchiveSkipUnread: false })).toEqual([marked]);
  });

  it("deduplicates peers and rechecks a moved, replaced or removed dialog", async () => {
    let rows = [1, 2, 3, 3, 4].map((id) => makeDialog({ id, muted: true }));
    const archive = vi.fn(async (id: number) => {
      if (id === 1) rows = [rows[2], { ...rows[1], unreadMark: true }, rows[0]];
    });
    const result = await runAutoArchiveSweep(rows, cfg, archive, {
      staggerMs: 0,
      getLiveState: () => ({ dialogs: rows, cfg }),
    });
    expect(result.archivedIds).toEqual([1, 3]);
    expect(archive).toHaveBeenCalledTimes(2);
  });

  it("does not re-filter every peer for each candidate in a stable list", async () => {
    let reads = 0;
    const rows = Array.from({ length: 200 }, (_, i) => ({
      ...makeDialog(),
      get id() { reads++; return i + 1; },
      muted: true,
    }));
    const result = await runAutoArchiveSweep(rows, cfg, async () => {}, { staggerMs: 0 });
    expect(result.archivedIds).toHaveLength(rows.length);
    expect(reads).toBeLessThan(rows.length * 10);
  });

  it("keeps lookup work linear after a new chat shifts all 500 candidates", async () => {
    const initial = Array.from({ length: 500 }, (_, i) => makeDialog({ id: i + 1, muted: true }));
    let reads = 0;
    const shifted = [makeDialog({ id: -1, muted: true }), ...initial].map((row) => ({
      ...row,
      get id() { reads++; return row.id; },
    }));
    let rows = initial;
    const result = await runAutoArchiveSweep(initial, cfg, async () => {
      rows = shifted.slice();
    }, { staggerMs: 0, getLiveState: () => ({ dialogs: rows, cfg }) });
    expect(result.archivedIds).toEqual(initial.map((row) => row.id));
    expect(reads).toBeLessThan(initial.length * 6);
  });

  it("rechecks missing, returning and changed candidates after in-place reorders", async () => {
    const initial = [1, 2, 3, 4, 5, 6, 7].map((id) => makeDialog({ id, muted: true }));
    const rows = initial.slice();
    const result = await runAutoArchiveSweep(rows, cfg, async (id) => {
      if (id === 1) rows.splice(0, rows.length, initial[6], initial[5], initial[2]);
      if (id === 3) rows.splice(0, rows.length,
        { ...initial[6], pinned: true }, initial[4], { ...initial[5], muted: false }, initial[3]);
    }, { staggerMs: 0, getLiveState: () => ({ dialogs: rows, cfg }) });
    expect(result.archivedIds).toEqual([1, 3, 4, 5]);
  });

  it("retains a flood wait received from an in-flight request after cancellation", async () => {
    const rows = [1, 2, 3].map((id) => makeDialog({ id, muted: true }));
    const controller = new AbortController();
    const archive = vi.fn(async (id: number) => {
      if (id === 2) {
        controller.abort();
        throw { code: "FLOOD_WAIT", waitSeconds: 300 };
      }
    });
    const result = await runAutoArchiveSweep(rows, cfg, archive, { staggerMs: 0, signal: controller.signal });
    expect(result).toEqual({ archivedIds: [1], floodWaitSec: 300 });
    expect(archive).toHaveBeenCalledTimes(2);
  });

  it("reports per-chat failures separately from an empty list and a flood wait", async () => {
    const rows = [1, 2, 3].map((id) => makeDialog({ id, muted: true }));
    const result = await runAutoArchiveSweep(rows, cfg, async (id) => {
      if (id === 1) throw new Error("not allowed");
      if (id === 3) throw new Error("FLOOD_WAIT_23");
    }, { staggerMs: 0 });
    expect(result).toMatchObject({ archivedIds: [2], failedCount: 1, floodWaitSec: 23 });
    const text = autoArchiveSummaryText(result);
    expect(text).toContain("Архивировано чатов: 1");
    expect(text).toContain("Не удалось архивировать: 1");
    expect(text).toContain("через 23 с");
    expect(autoArchiveSummaryText({ archivedIds: [], floodWaitSec: null, busy: true })).toContain("уже выполняется");
  });
});
