import { describe, expect, it } from "vitest";
import { liftIn, patchIn } from "./dialogBatch";
import type { Dialog } from "./ipc";

function dialog(id: number, pinned = false): Dialog {
  return {
    id,
    kind: "user",
    title: `chat ${id}`,
    lastText: "",
    lastDate: 0,
    lastOutgoing: false,
    lastId: id,
    unread: 0,
    pinned,
    localPinOrder: 0,
    archived: false,
    photoId: null,
    readOutbox: 0,
    unreadReactions: 0,
    muted: false,
    contact: false,
    bot: false,
    presence: null,
  };
}

describe("liftIn pin transitions", () => {
  it("moves a previously unpinned row to the pinned block instead of keeping its old index", () => {
    const list = [dialog(1, true), dialog(2), dialog(3)];
    liftIn(list, dialog(3, true));
    expect(list.map((row) => row.id)).toEqual([3, 1, 2]);
  });
});

describe("patchIn", () => {
  it("returns false and leaves list untouched when the peer is absent", () => {
    const row1 = dialog(1);
    const list = [row1];
    expect(patchIn(list, 999, { unread: 5 })).toBe(false);
    expect(list[0]).toBe(row1);
  });

  it("replaces only the matching row and returns true", () => {
    const row1 = dialog(1);
    const row2 = dialog(2);
    const list = [row1, row2];
    expect(patchIn(list, 2, { unread: 3 })).toBe(true);
    expect(list[0]).toBe(row1);
    expect(list[1]).not.toBe(row2);
    expect(list[1].unread).toBe(3);
  });
});
