import { beforeEach, describe, expect, it } from "vitest";
import { loadRecentChatIds, prioritizeRecentChats, recordRecentChat } from "../recentChats";

beforeEach(() => localStorage.clear());

describe("recent chat visits", () => {
  it("moves revisits to the front for the account that opened them", () => {
    recordRecentChat("11", 60);
    recordRecentChat("11", -20);
    recordRecentChat("22", 60);
    recordRecentChat("11", 35);
    recordRecentChat("11", -20);

    expect(loadRecentChatIds("11")).toEqual([-20, 35, 60]);
    expect(loadRecentChatIds("22")).toEqual([60]);
  });

  it("puts known visits first and preserves ordinary order for remaining chats", () => {
    const chats = [{ id: 7 }, { id: 3 }, { id: 8 }, { id: 2 }];
    expect(prioritizeRecentChats(chats, [8, 99, 8, 2]).map((chat) => chat.id)).toEqual([8, 2, 7, 3]);
  });

  it("limits the page without losing late visits or updates to early rows", () => {
    const chats = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 1, updated: true }];
    expect(prioritizeRecentChats(chats, [99, 4, 4], 3)).toEqual([chats[3], chats[4], chats[1]]);
    expect(prioritizeRecentChats(chats, [4, 3, 2], 2)).toEqual([chats[3], chats[2]]);
    expect(prioritizeRecentChats(chats, [], 2)).toEqual(chats.slice(0, 2));
  });
});
