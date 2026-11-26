import { beforeEach, describe, expect, it } from "vitest";
import {
  clearLookerSlot,
  formatLookerStatus,
  getLookerEntry,
  getLookerHistory,
  recordLookerEvent,
  type LookerAction,
} from "../theLooker.svelte";

describe("theLooker store", () => {
  beforeEach(() => {
    clearLookerSlot();
  });

  it("records events most-recent-first and deduplicates by peerId", () => {
    recordLookerEvent("slot1", 101, {
      peerId: 1001,
      chatTitle: "Alpha",
      action: "typing",
      at: 1_000,
    });
    recordLookerEvent("slot1", 101, {
      peerId: 1002,
      chatTitle: "Beta",
      action: "photo",
      at: 2_000,
    });
    recordLookerEvent("slot1", 101, {
      peerId: 1001,
      chatTitle: "Alpha",
      action: "message",
      at: 3_000,
    });

    expect(getLookerEntry("slot1", 101)).toEqual({
      peerId: 1001,
      chatTitle: "Alpha",
      action: "message",
      at: 3_000,
    });

    const history = getLookerHistory("slot1", 101);
    expect(history).toEqual([
      { peerId: 1001, chatTitle: "Alpha", action: "message", at: 3_000 },
      { peerId: 1002, chatTitle: "Beta", action: "photo", at: 2_000 },
    ]);

    // Returned history must be a shallow copy.
    history.pop();
    expect(getLookerHistory("slot1", 101)).toHaveLength(2);
  });

  it("caps recent chats per user at 5", () => {
    for (let i = 1; i <= 7; i += 1) {
      recordLookerEvent("slot1", 200, {
        peerId: 1000 + i,
        chatTitle: `Chat ${i}`,
        action: "message",
        at: i * 1_000,
      });
    }

    const history = getLookerHistory("slot1", 200);
    expect(history).toHaveLength(5);
    expect(history.map((e) => e.peerId)).toEqual([1007, 1006, 1005, 1004, 1003]);
  });

  it("isolates entries across account slots", () => {
    recordLookerEvent("slotA", 10, {
      peerId: 9001,
      chatTitle: "Group A",
      action: "typing",
      at: 5_000,
    });
    recordLookerEvent("slotB", 10, {
      peerId: 9002,
      chatTitle: "Group B",
      action: "voice",
      at: 6_000,
    });

    expect(getLookerEntry("slotA", 10)?.peerId).toBe(9001);
    expect(getLookerEntry("slotB", 10)?.peerId).toBe(9002);
    expect(getLookerEntry("slotC", 10)).toBeNull();
    expect(getLookerHistory("slotC", 10)).toEqual([]);
  });

  it("ignores invalid inputs and self-DM (peerId === userId)", () => {
    recordLookerEvent(undefined, 10, { peerId: 20, chatTitle: "Chat", action: "typing", at: 1 });
    recordLookerEvent("", 10, { peerId: 20, chatTitle: "Chat", action: "typing", at: 1 });
    recordLookerEvent("   ", 10, { peerId: 20, chatTitle: "Chat", action: "typing", at: 1 });
    recordLookerEvent("slot1", 0, { peerId: 20, chatTitle: "Chat", action: "typing", at: 1 });
    recordLookerEvent("slot1", -5, { peerId: 20, chatTitle: "Chat", action: "typing", at: 1 });
    recordLookerEvent("slot1", 10, { peerId: 0, chatTitle: "Chat", action: "typing", at: 1 });
    recordLookerEvent("slot1", 10, { peerId: -1, chatTitle: "Chat", action: "typing", at: 1 });
    recordLookerEvent("slot1", 10, { peerId: 10, chatTitle: "Saved", action: "typing", at: 1 });
    recordLookerEvent("slot1", 10, { peerId: 20, chatTitle: "   ", action: "typing", at: 1 });

    expect(getLookerEntry("slot1", 10)).toBeNull();
    expect(getLookerHistory("slot1", 10)).toEqual([]);
  });

  it("LRU-trims users per slot at 500 entries", () => {
    for (let userId = 1; userId <= 500; userId += 1) {
      recordLookerEvent("slot1", userId, {
        peerId: 9_000,
        chatTitle: "Big Chat",
        action: "read",
        at: userId,
      });
    }

    // Refresh userId=1 so userId=2 becomes the least recently used.
    recordLookerEvent("slot1", 1, {
      peerId: 9_000,
      chatTitle: "Big Chat",
      action: "message",
      at: 600,
    });

    // Adding 501st distinct user should evict userId=2, keeping userId=1.
    recordLookerEvent("slot1", 501, {
      peerId: 9_000,
      chatTitle: "Big Chat",
      action: "typing",
      at: 700,
    });

    expect(getLookerEntry("slot1", 2)).toBeNull();
    expect(getLookerEntry("slot1", 1)?.action).toBe("message");
    expect(getLookerEntry("slot1", 501)?.action).toBe("typing");
  });

  it("formats live actions within 8000ms and past activity afterwards", () => {
    const baseAt = 1_000_000;
    const liveCases: Array<[Exclude<LookerAction, "message" | "read">, string]> = [
      ["typing", "печатает в «Dev»"],
      ["voice", "записывает голосовое в «Dev»"],
      ["round", "записывает кружок в «Dev»"],
      ["video", "отправляет видео в «Dev»"],
      ["photo", "отправляет фото в «Dev»"],
      ["file", "отправляет файл в «Dev»"],
      ["sticker", "выбирает стикер в «Dev»"],
    ];

    for (const [action, expected] of liveCases) {
      expect(
        formatLookerStatus({ peerId: 55, chatTitle: "Dev", action, at: baseAt }, baseAt + 7_999),
      ).toBe(expected);
    }

    // Exactly 8000ms -> past activity ("только что")
    expect(
      formatLookerStatus(
        { peerId: 55, chatTitle: "Dev", action: "typing", at: baseAt },
        baseAt + 8_000,
      ),
    ).toBe("был(а) активен в «Dev» · только что");

    // "message" and "read" are always past activity even < 8000ms
    expect(
      formatLookerStatus(
        { peerId: 55, chatTitle: "Dev", action: "message", at: baseAt },
        baseAt + 500,
      ),
    ).toBe("был(а) активен в «Dev» · только что");
    expect(
      formatLookerStatus(
        { peerId: 55, chatTitle: "Dev", action: "read", at: baseAt },
        baseAt + 500,
      ),
    ).toBe("был(а) активен в «Dev» · только что");

    // Minutes, hours, days
    expect(
      formatLookerStatus(
        { peerId: 55, chatTitle: "Dev", action: "message", at: baseAt },
        baseAt + 5 * 60_000,
      ),
    ).toBe("был(а) активен в «Dev» · 5 м назад");
    expect(
      formatLookerStatus(
        { peerId: 55, chatTitle: "Dev", action: "message", at: baseAt },
        baseAt + 3 * 3_600_000,
      ),
    ).toBe("был(а) активен в «Dev» · 3 ч назад");
    expect(
      formatLookerStatus(
        { peerId: 55, chatTitle: "Dev", action: "message", at: baseAt },
        baseAt + 2 * 86_400_000,
      ),
    ).toBe("был(а) активен в «Dev» · 2 дн назад");
  });

  it("clears a single slot or all slots", () => {
    recordLookerEvent("slotA", 1, { peerId: 50, chatTitle: "A", action: "typing", at: 100 });
    recordLookerEvent("slotB", 1, { peerId: 51, chatTitle: "B", action: "typing", at: 100 });

    clearLookerSlot("slotA");
    expect(getLookerEntry("slotA", 1)).toBeNull();
    expect(getLookerEntry("slotB", 1)?.peerId).toBe(51);

    clearLookerSlot();
    expect(getLookerEntry("slotB", 1)).toBeNull();
  });
});
