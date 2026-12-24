import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLookerSlot,
  formatLookerReaction,
  formatLookerReactionLabel,
  formatLookerStatus,
  getLookerActiveExpiryCount,
  getLookerEntry,
  getLookerHistory,
  getPeerActivitySignal,
  notifyPeerActivitySignal,
  recordLookerEvent,
  recordLookerReactions,
  retractLookerEvent,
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

  it("keeps the exact Telegram last-seen time separate from observation time", () => {
    const statusAt = Date.UTC(2025, 3, 9, 12, 34) / 1000;
    const observedAt = statusAt * 1000 + 5_000;
    recordLookerEvent("slot1", 77, {
      peerId: 77,
      chatTitle: "Alice",
      action: "status",
      at: statusAt * 1000,
      statusAt: statusAt * 1000,
      source: "telegram-status",
      direct: true,
    });
    const entry = getLookerEntry("slot1", 77)!;
    expect(entry).toMatchObject({ source: "telegram-status", statusAt: statusAt * 1000 });
    expect(formatLookerStatus(entry, observedAt)).toContain("Telegram: был(а) в сети");
    expect(formatLookerStatus(entry, observedAt)).not.toContain("только что");
    expect(getLookerActiveExpiryCount()).toBe(0);
  });

  it("keeps delayed Telegram status independent of DM typing and cancellation", () => {
    const at = Date.now();
    const dm = { peerId: 77, chatTitle: "Alice", direct: true } as const;
    const status = (time: number) => recordLookerEvent("slot1", 77, {
      ...dm, action: "status", source: "telegram-status", at: time, statusAt: time,
    });
    recordLookerEvent("slot1", 77, { ...dm, action: "typing", at });
    status(at - 1000);
    status(at - 2000);
    expect(getLookerHistory("slot1", 77).map(e => e.at)).toEqual([at, at - 1000]);
    status(at);
    status(at);
    expect(getLookerActiveExpiryCount()).toBe(1);
    retractLookerEvent("slot1", 77, 77);
    expect(getLookerActiveExpiryCount()).toBe(0);
    expect(getLookerHistory("slot1", 77)).toMatchObject([
      { action: "status", statusAt: at }, { action: "typing", ended: true },
    ]);
    recordLookerEvent("slot1", 77, { ...dm, action: "voice", at: at + 1 });
    expect(getLookerHistory("slot1", 77).map(e => e.action)).toEqual(["voice", "status"]);
  });

  it("retains one status alongside five chats and ignores evicted typing timers", () => {
    const at = Date.now();
    recordLookerEvent("slot1", 77, {
      peerId: 77, chatTitle: "Alice", direct: true, action: "status",
      source: "telegram-status", at: at - 100, statusAt: at - 100,
    });
    for (let i = 1; i <= 5; i++) {
      recordLookerEvent("slot1", 77, { peerId: i, chatTitle: "Group", action: "message", at: at + i });
    }
    recordLookerEvent("slot1", 77, { peerId: 6, chatTitle: "Older", action: "typing", at });
    expect(getLookerHistory("slot1", 77).map(e => e.peerId)).toEqual([5, 4, 3, 2, 1, 77]);
    expect(getLookerActiveExpiryCount()).toBe(0);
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
    recordLookerEvent("slot1", 10, { peerId: 10, chatTitle: "Saved", action: "typing", at: 1 });
    recordLookerEvent("slot1", 10, { peerId: 20, chatTitle: "   ", action: "typing", at: 1 });

    expect(getLookerEntry("slot1", 10)).toBeNull();
    expect(getLookerHistory("slot1", 10)).toEqual([]);
  });

  it("rejects invalid slot names before indexing activity or scheduling expiry", () => {
    for (const slot of ["..", "a..b", "a/b", "a\\b", "a:b"]) {
      recordLookerEvent(slot, 7, { peerId: -1, chatTitle: "Chat", action: "typing", at: Date.now() });
      expect(getLookerHistory(slot, 7)).toEqual([]);
    }
    expect(getLookerActiveExpiryCount()).toBe(0);
  });

  it("does not schedule expiry for a late action outside the five retained chats", () => {
    const now = Date.now();
    for (let i = 1; i <= 5; i++) {
      recordLookerEvent("42", 7, { peerId: -i, chatTitle: "Chat", action: "message", at: now - i });
    }
    const before = getLookerHistory("42", 7);
    recordLookerEvent("42", 7, { peerId: -6, chatTitle: "Late", action: "typing", at: now - 100 });
    expect(getLookerHistory("42", 7)).toEqual(before);
    expect(getLookerActiveExpiryCount()).toBe(0);
  });

  it("does not reactivate a cancelled DM when its original event is replayed", () => {
    const event = { peerId: 7, direct: true, chatTitle: "Alice", action: "typing", at: Date.now() } as const;
    recordLookerEvent("42", 7, event);
    retractLookerEvent("42", 7, 7);
    recordLookerEvent("42", 7, event);
    expect(getLookerEntry("42", 7)?.ended).toBe(true);
    expect(getLookerActiveExpiryCount()).toBe(0);
    recordLookerEvent("42", 7, { ...event, at: event.at + 1 });
    expect(getLookerEntry("42", 7)?.ended).toBeUndefined();
    expect(getLookerActiveExpiryCount()).toBe(1);
  });

  it("records negative Bot-API group/channel peerId while ignoring 0 and userId", () => {
    recordLookerEvent("slot1", 42, { peerId: 0, chatTitle: "Zero", action: "typing", at: 100 });
    recordLookerEvent("slot1", 42, { peerId: 42, chatTitle: "Self", action: "typing", at: 200 });
    recordLookerEvent("slot1", 42, {
      peerId: -100123456,
      chatTitle: "Group Chat",
      action: "typing",
      at: 300,
    });

    expect(getLookerEntry("slot1", 42)).toEqual({
      peerId: -100123456,
      chatTitle: "Group Chat",
      action: "typing",
      at: 300,
    });
  });

  it("records recent Telegram reactions with emoji, source message, and server time", () => {
    const now = Math.floor(Date.now() / 1000);
    recordLookerReactions("slot1", -10042, "Дизайн-чат", 731, [
      { emoji: "🔥", recent: [{ peerId: 101, date: now - 60 }, { peerId: 1000, date: now - 20 }] },
      { emoji: "❤️", recent: [{ peerId: 102, date: now - 30 }] },
    ], 1000);

    expect(getLookerEntry("slot1", 101)).toMatchObject({
      peerId: -10042, chatTitle: "Дизайн-чат", action: "reaction",
      at: (now - 60) * 1000, messageId: 731, emoji: "🔥",
    });
    expect(formatLookerStatus(getLookerEntry("slot1", 101)!, Date.now())).toBe("Реакция 🔥 в «Дизайн-чат»");
    expect(getLookerEntry("slot1", 102)).toMatchObject({ action: "reaction", messageId: 731, emoji: "❤️" });
    expect(getLookerEntry("slot1", 1000)).toBeNull();
  });

  it("ignores malformed reaction actors and future server timestamps", () => {
    const now = Math.floor(Date.now() / 1000);
    recordLookerReactions("slot1", -10, "Chat", 5, [
      { emoji: "👍", recent: [
        { peerId: 0, date: now }, { peerId: 2, date: 0 },
        { peerId: 3, date: now + 30 },
      ] },
    ], 1);
    expect(getLookerHistory("slot1", 0)).toEqual([]);
    expect(getLookerEntry("slot1", 2)).toBeNull();
    expect(getLookerEntry("slot1", 3)).toBeNull();
  });

  it("keeps the freshest entry first when an older event arrives late", () => {
    recordLookerEvent("slot1", 55, { peerId: -1001, chatTitle: "Newer", action: "typing", at: 2_000 });
    recordLookerEvent("slot1", 55, { peerId: -1002, chatTitle: "Older", action: "message", at: 1_000 });
    expect(getLookerEntry("slot1", 55)?.chatTitle).toBe("Newer");
    recordLookerEvent("slot1", 55, { peerId: -1001, chatTitle: "Newer", action: "read", at: 500 });
    expect(getLookerEntry("slot1", 55)?.action).toBe("typing");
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

  it("formats live actions within 6000ms and past activity afterwards", () => {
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
        formatLookerStatus({ peerId: 55, chatTitle: "Dev", action, at: baseAt }, baseAt + 5_999),
      ).toBe(expected);
    }

    // Exactly 6000ms -> past activity ("только что")
    expect(
      formatLookerStatus(
        { peerId: 55, chatTitle: "Dev", action: "typing", at: baseAt },
        baseAt + 6_000,
      ),
    ).toBe("был(а) активен в «Dev» · только что");

    // "message" and "read" are always past activity even < 6000ms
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

  it("retracts active typing while keeping message history, trims slots, and rejects invalid timestamps", () => {
    recordLookerEvent("  slot1  ", 42, { peerId: 500, chatTitle: "Dev", action: "message", at: 1_000 });
    recordLookerEvent("slot1", 42, { peerId: 501, chatTitle: "Ops", action: "typing", at: 2_000 });
    recordLookerEvent("slot1", 42, { peerId: 502, chatTitle: "Bad", action: "typing", at: Number.NaN });
    recordLookerEvent("slot1", 42, { peerId: 503, chatTitle: "Neg", action: "typing", at: -10 });

    expect(getLookerHistory("slot1", 42).map((e) => e.peerId)).toEqual([501, 500]);

    retractLookerEvent(" slot1 ", 42, 501);
    expect(getLookerHistory("slot1", 42).map((e) => e.peerId)).toEqual([500]);
    // Must not retract passive "message" entries.
    retractLookerEvent("slot1", 42, 500);
    expect(getLookerHistory("slot1", 42).map((e) => e.peerId)).toEqual([500]);

    // Clamps future timestamp skew cleanly in formatLookerStatus.
    expect(
      formatLookerStatus({ peerId: 500, chatTitle: "Dev", action: "message", at: 10_000 }, 9_000),
    ).toBe("был(а) активен в «Dev» · только что");
  });

  it("refreshes a DM once per repeat, cancels without changing its timestamp and isolates accounts", () => {
    const entry = { direct: true, peerId: 7, chatTitle: "Alice", action: "typing", at: 1000 } as const;
    recordLookerEvent("42", 7, entry);
    recordLookerEvent("42", 7, { ...entry, at: 6000 });
    recordLookerEvent("42", 7, entry);
    expect(getLookerHistory("42", 7)).toHaveLength(1);
    expect(getLookerEntry("43", 7)).toBeNull();
    expect(formatLookerStatus(getLookerEntry("42", 7)!, 7100)).toContain("печатает");
    retractLookerEvent("42", 7, 7);
    expect(getLookerEntry("42", 7)).toMatchObject({ ended: true, at: 6000 });
    expect(formatLookerStatus(getLookerEntry("42", 7)!, 7100)).not.toContain("печатает");
  });

  it("schedules 6s expiry timer to refresh active typing status", () => {
    vi.useFakeTimers();
    try {
      const start = 1_700_000_000_000;
      vi.setSystemTime(start);
      recordLookerEvent("slot1", 7, { peerId: 90, chatTitle: "Chat", action: "typing", at: start });
      const entry = getLookerEntry("slot1", 7)!;
      expect(formatLookerStatus(entry, Date.now())).toBe("печатает в «Chat»");

      vi.advanceTimersByTime(6_100);
      expect(formatLookerStatus(getLookerEntry("slot1", 7)!, Date.now())).toBe(
        "был(а) активен в «Chat» · только что",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks only active actions in the expiry index, preserves round-video captions, and batches burst recomputes", async () => {
    vi.useFakeTimers();
    try {
      const start = 1_700_000_000_000;
      vi.setSystemTime(start);

      for (let i = 1; i <= 50; i += 1) {
        recordLookerEvent("slot1", i, { peerId: 100, chatTitle: "Archive", action: "message", at: start - i });
      }
      expect(getLookerActiveExpiryCount()).toBe(0);

      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      try {
        recordLookerEvent("slot1", 1, { peerId: 201, chatTitle: "RoundRoom", action: "round", at: start });
        for (let u = 2; u <= 20; u += 1) {
          recordLookerEvent("slot1", u, { peerId: 202, chatTitle: "TypingRoom", action: "typing", at: start + u });
        }

        // Burst updates in the same turn coalesce into one batched timer recompute.
        expect(setTimeoutSpy).not.toHaveBeenCalled();
        expect(getLookerActiveExpiryCount()).toBe(20);

        await Promise.resolve();
        expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      } finally {
        setTimeoutSpy.mockRestore();
      }
      expect(formatLookerStatus(getLookerEntry("slot1", 1)!, Date.now())).toBe(
        "записывает кружок в «RoundRoom»",
      );

      // Retracting and replacing with passive "message" removes entries from the expiry index.
      retractLookerEvent("slot1", 2, 202);
      recordLookerEvent("slot1", 3, { peerId: 202, chatTitle: "TypingRoom", action: "message", at: start + 50 });
      expect(getLookerActiveExpiryCount()).toBe(18);

      vi.advanceTimersByTime(6_100);
      expect(formatLookerStatus(getLookerEntry("slot1", 1)!, Date.now())).toBe(
        "был(а) активен в «RoundRoom» · только что",
      );
      expect(getLookerActiveExpiryCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates repeated old reactions before updating LRU order", () => {
    for (let userId = 1; userId <= 500; userId += 1) {
      recordLookerEvent("slot1", userId, {
        peerId: -100,
        chatTitle: "Main Group",
        action: "reaction",
        at: userId * 1_000,
        messageId: 10,
        emoji: "👍",
      });
    }

    // Replaying the oldest user's exact reaction must NOT bump them to MRU.
    recordLookerEvent("slot1", 1, {
      peerId: -100,
      chatTitle: "Main Group",
      action: "reaction",
      at: 1_000,
      messageId: 10,
      emoji: "👍",
    });

    // Adding a 501st user must still evict userId=1 (LRU), preserving fresh userId=2.
    recordLookerEvent("slot1", 501, {
      peerId: -100,
      chatTitle: "Main Group",
      action: "message",
      at: 600_000,
    });

    expect(getLookerEntry("slot1", 1)).toBeNull();
    expect(getLookerEntry("slot1", 2)).not.toBeNull();
    expect(getLookerEntry("slot1", 501)?.action).toBe("message");
  });

  it("formats raw internal reaction IDs into human-readable labels", () => {
    expect(formatLookerReaction("custom:12345")).toBe("кастомная реакция");
    expect(formatLookerReaction("paid")).toBe("платная реакция (Stars)");
    expect(formatLookerReaction("🔥")).toBe("🔥");
    expect(formatLookerReaction("")).toBe("");

    expect(formatLookerReactionLabel("custom:12345")).toBe("Кастомная реакция");
    expect(formatLookerReactionLabel("paid")).toBe("Платная реакция (Stars)");
    expect(formatLookerReactionLabel("❤️")).toBe("Реакция ❤️");
    expect(formatLookerReactionLabel(undefined)).toBe("Реакция");

    expect(
      formatLookerStatus({ peerId: -10, chatTitle: "Dev", action: "reaction", at: 1_000, emoji: "custom:98765" }, 5_000),
    ).toBe("Кастомная реакция в «Dev»");
    expect(
      formatLookerStatus({ peerId: -10, chatTitle: "Dev", action: "reaction", at: 1_000, emoji: "paid" }, 5_000),
    ).toBe("Платная реакция (Stars) в «Dev»");
    expect(
      formatLookerStatus({ peerId: -10, chatTitle: "Dev", action: "reaction", at: 1_000 }, 5_000),
    ).toBe("Реакция в «Dev»");
  });

  it("separates presence storage from real group activity so late status never hides or evicts it", () => {
    recordLookerEvent("slot1", 42, {
      peerId: -200,
      chatTitle: "Work Chat",
      action: "message",
      at: 10_000,
    });
    // A newer Telegram status must NOT hide the real group activity in getLookerEntry.
    recordLookerEvent("slot1", 42, {
      peerId: 42,
      chatTitle: "Alice",
      action: "status",
      source: "telegram-status",
      at: 50_000,
      statusAt: 50_000,
      direct: true,
    });
    expect(getLookerEntry("slot1", 42)).toMatchObject({ peerId: -200, action: "message", at: 10_000 });
    expect(getLookerHistory("slot1", 42).map((item) => item.action)).toEqual(["status", "message"]);

    // Flooding 500 other users with presence updates must NOT evict user 42's real group activity.
    for (let userId = 1000; userId < 1500; userId += 1) {
      recordLookerEvent("slot1", userId, {
        peerId: userId,
        chatTitle: `User ${userId}`,
        action: "status",
        source: "telegram-status",
        at: 60_000 + userId,
        statusAt: 60_000 + userId,
        direct: true,
      });
    }
    expect(getLookerEntry("slot1", 42)).toMatchObject({ peerId: -200, action: "message", at: 10_000 });
  });

  it("uses a monotonic module counter for activity signals across clearLookerSlot and LRU eviction", () => {
    notifyPeerActivitySignal("slot1", 7);
    const first = getPeerActivitySignal("slot1", 7);
    expect(first).toBeGreaterThan(0);

    clearLookerSlot("slot1");
    expect(getPeerActivitySignal("slot1", 7)).toBe(0);

    notifyPeerActivitySignal("slot1", 7);
    const afterClear = getPeerActivitySignal("slot1", 7);
    expect(afterClear).toBeGreaterThan(first);

    // Evict peer 7 via 500 other peers and confirm its next signal is strictly higher.
    for (let peerId = 100; peerId < 600; peerId += 1) {
      notifyPeerActivitySignal("slot1", peerId);
    }
    expect(getPeerActivitySignal("slot1", 7)).toBe(0);
    notifyPeerActivitySignal("slot1", 7);
    expect(getPeerActivitySignal("slot1", 7)).toBeGreaterThan(afterClear);
  });
});

it("replaying a multi-emoji snapshot in either order does not move its actor to the LRU tail", () => {
  clearLookerSlot();
  const reactions = [
    { emoji: "🟡", recent: [{ peerId: 2, date: 300 }] },
    { emoji: "🟣", recent: [{ peerId: 2, date: 300 }] },
  ];
  try {
    recordLookerReactions("s", -77, "Группа", 37, reactions, 888);
    for (let id = 3; id <= 501; id++) recordLookerEvent("s", id, { peerId: -77, chatTitle: "Группа", action: "message", at: 330000 });
    recordLookerReactions("s", -77, "Группа", 37, [...reactions].reverse(), 888);
    recordLookerEvent("s", 502, { peerId: -77, chatTitle: "Группа", action: "message", at: 340000 });
    expect(getLookerEntry("s", 2)).toBeNull();
    expect(getLookerEntry("s", 3)).not.toBeNull();
  } finally { clearLookerSlot(); }
});
