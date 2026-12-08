// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyChatOrder,
  chatOrderKey,
  clearChatOrder,
  loadChatOrder,
  moveChatInOrder,
  saveChatOrder,
} from "../chatOrder";

describe("chatOrder", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("builds slot- and folder-scoped storage keys", () => {
    expect(chatOrderKey(undefined, 0)).toBe("project_alpha.chatOrder:default:0");
    expect(chatOrderKey("", 5)).toBe("project_alpha.chatOrder:default:5");
    expect(chatOrderKey("acc1", 12)).toBe("project_alpha.chatOrder:acc1:12");
  });

  it("saves, loads, and clears order independently per slot and folder", () => {
    saveChatOrder("acc1", 0, [30, 10, 20, 10]);
    saveChatOrder("acc1", 4, [99, 88]);
    saveChatOrder("acc2", 0, [7, 8]);

    expect(loadChatOrder("acc1", 0)).toEqual([30, 10, 20]);
    expect(loadChatOrder("acc1", 4)).toEqual([99, 88]);
    expect(loadChatOrder("acc2", 0)).toEqual([7, 8]);
    expect(loadChatOrder(undefined, 0)).toEqual([]);

    clearChatOrder("acc1", 0);
    expect(loadChatOrder("acc1", 0)).toEqual([]);
    expect(loadChatOrder("acc1", 4)).toEqual([99, 88]);
    expect(loadChatOrder("acc2", 0)).toEqual([7, 8]);
  });

  it("ignores corrupted or non-integer storage entries", () => {
    localStorage.setItem(chatOrderKey("acc1", 0), "{bad json");
    expect(loadChatOrder("acc1", 0)).toEqual([]);

    localStorage.setItem(chatOrderKey("acc1", 0), JSON.stringify([1, "2", 1.5, null, 3, 1]));
    expect(loadChatOrder("acc1", 0)).toEqual([1, 3]);
  });

  it("applyChatOrder preserves original order when orderIds is empty", () => {
    const items = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const result = applyChatOrder(items, []);
    expect(result).toEqual(items);
    expect(result).not.toBe(items);
  });

  it("applyChatOrder places untracked chats first and orders tracked chats by orderIds", () => {
    const items = [
      { id: 1, name: "A" },
      { id: 5, name: "New1" },
      { id: 2, name: "B" },
      { id: 6, name: "New2" },
      { id: 3, name: "C" },
    ];
    // 99 is stale/absent and should be ignored cleanly.
    const result = applyChatOrder(items, [3, 99, 1, 2]);
    expect(result.map((x) => x.id)).toEqual([5, 6, 3, 1, 2]);
  });

  it("moveChatInOrder moves peers up, down, clamps bounds, and inserts unknown peers", () => {
    expect(moveChatInOrder([10, 20, 30, 40], 10, 2)).toEqual([20, 30, 10, 40]);
    expect(moveChatInOrder([10, 20, 30, 40], 30, 0)).toEqual([30, 10, 20, 40]);
    expect(moveChatInOrder([10, 20, 30, 40], 10, 99)).toEqual([20, 30, 40, 10]);
    expect(moveChatInOrder([10, 20, 30, 40], 40, -3)).toEqual([40, 10, 20, 30]);
    expect(moveChatInOrder([10, 20, 30], 77, 1)).toEqual([10, 77, 20, 30]);
  });
});
