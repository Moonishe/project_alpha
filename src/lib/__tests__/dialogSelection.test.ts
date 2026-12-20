import { describe, expect, it } from "vitest";
import { dialogIdsAlreadyInFolder, reconcileDialogSelection, updateDialogSelection } from "../dialogSelection";
import { planFolderDrop } from "../folderDrop";
import { makeDialog } from "../test-setup/fixtures";

function makeFolder(id: number) {
  return {
    id, title: `Folder ${id}`, emoticon: null, contacts: true, nonContacts: true,
    groups: true, channels: true, bots: true, excludeMuted: false, excludeRead: false,
    excludeArchived: false, include: [], pinnedPeers: [], exclude: [],
  };
}

describe("dialog selection", () => {
  it("toggles IDs with Ctrl or Meta and keeps an anchor", () => {
    const first = updateDialogSelection([], [10, 20, 30], 10, null, { ctrlKey: true });
    const second = updateDialogSelection(first.peerIds, [10, 20, 30], 30, first.anchorPeerId, { metaKey: true });
    expect(first).toEqual({ peerIds: [10], anchorPeerId: 10 });
    expect(second).toEqual({ peerIds: [10, 30], anchorPeerId: 30 });
    expect(updateDialogSelection(second.peerIds, [10, 20, 30], 10, 30, { ctrlKey: true }).peerIds).toEqual([30]);
  });

  it("selects the visible ID range from the anchor", () => {
    const result = updateDialogSelection([10, 30], [10, 20, 30, 40], 40, 20, { shiftKey: true });
    expect(result).toEqual({ peerIds: [20, 30, 40], anchorPeerId: 20 });
  });

  it("reconciles vanished rows by ID and reports how many were removed", () => {
    expect(reconcileDialogSelection([10, 20, 20, 30], [10, 30])).toEqual({ peerIds: [10, 30], removedCount: 2 });
  });

  it("counts explicit and pinned membership while respecting exclusions", () => {
    expect(dialogIdsAlreadyInFolder([1, 2, 3, 4], { include: [1, 2], pinnedPeers: [3], exclude: [2] })).toEqual([1, 3]);
  });

  it("passes all visible IDs for the server to recheck and counts vanished rows separately (groups: false)", () => {
    const folder = { ...makeFolder(12), groups: false, include: [1], exclude: [2] };
    const result = planFolderDrop([1, 2, 3, 4, 99], [
      makeDialog({ id: 1 }),
      makeDialog({ id: 2 }),
      makeDialog({ id: 3, kind: "user", contact: true }),
      makeDialog({ id: 4, kind: "group" }),
    ], folder);
    expect(result.peerIds).toEqual([1, 2, 3, 4]);
    expect(result.localAddPeerIds).toEqual([2, 4]);
    expect(result.already).toBe(2);
    expect(result.missing).toBe(1);
  });

  it("passes all visible IDs for the server to recheck and counts vanished rows separately (groups: true)", () => {
    const folder = { ...makeFolder(12), groups: true, include: [1], exclude: [2] };
    const result = planFolderDrop([1, 2, 3, 4, 99], [
      makeDialog({ id: 1 }),
      makeDialog({ id: 2 }),
      makeDialog({ id: 3, kind: "user", contact: true }),
      makeDialog({ id: 4, kind: "group" }),
    ], folder);
    expect(result.peerIds).toEqual([1, 2, 3, 4]);
    expect(result.localAddPeerIds).toEqual([2]);
    expect(result.already).toBe(3);
    expect(result.missing).toBe(1);
  });

  it("keeps duplicate IDs unique and still sends IDs that locally match rules", () => {
    const folder = { ...makeFolder(12), contacts: false, nonContacts: false, groups: false, channels: false, bots: false, include: [2] };
    const result = planFolderDrop([2, 2, 9, 9], [makeDialog({ id: 2 }), makeDialog({ id: 9 })], folder);
    expect(result).toEqual({ peerIds: [2, 9], localAddPeerIds: [9], already: 1, missing: 0 });
  });
});
