import { describe, expect, it } from "vitest";
import { liftIn } from "./dialogBatch";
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
