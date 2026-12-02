import { describe, expect, it } from "vitest";
import { collapseSpamItems, spamSignature, type CollapsibleTimelineItem } from "./antiSpam";
import type { Message } from "./ipc";

function makeMsg(id: number, over: Partial<Message> = {}): Message {
  return {
    id,
    peerId: 1,
    senderId: 42,
    senderName: "Bob",
    date: 1_700_000_000 + id,
    text: "ping",
    kind: "text",
    outgoing: false,
    edited: false,
    imageW: 0,
    imageH: 0,
    fileName: "",
    fileSize: 0,
    playable: false,
    groupedId: null,
    reactions: [],
    duration: 0,
    entities: [],
    web: null,
    replyToId: null,
    deleted: false,
    deletedAt: null,
    mediaPath: null,
    ...over,
  };
}

function makeItem(msg: Message, extraParts: Message[] = []): CollapsibleTimelineItem {
  return {
    key: msg.id,
    first: msg,
    parts: [msg, ...extraParts],
    text: msg.text,
    out: msg.outgoing,
    joined: false,
    tail: true,
  };
}

describe("antiSpam", () => {
  it("normalizes consecutive text signatures and ignores special message kinds", () => {
    const a = makeMsg(1, { text: "  Hello   World " });
    const b = makeMsg(2, { text: "hello world" });
    expect(spamSignature(a)).toBe(spamSignature(b));

    expect(spamSignature(makeMsg(3, { deleted: true }))).toBeNull();
    expect(spamSignature(makeMsg(4, { ephemeral: true }))).toBeNull();
    expect(spamSignature(makeMsg(5, { groupedId: "999" }))).toBeNull();
    expect(spamSignature(makeMsg(6, { kind: "service" }))).toBeNull();
    expect(spamSignature(makeMsg(7, { kind: "poll" }))).toBeNull();
  });

  it("collapses consecutive identical messages while keeping all parts for revealMessage and selection", () => {
    const items = [
      makeItem(makeMsg(1, { text: "hello" })),
      makeItem(makeMsg(2, { text: "spam!" })),
      makeItem(makeMsg(3, { text: "SPAM!" })),
      makeItem(makeMsg(4, { text: "  spam!  " })),
      makeItem(makeMsg(5, { text: "other" })),
    ];

    const collapsed = collapseSpamItems(items, true, new Set());
    expect(collapsed).toHaveLength(3);
    expect(collapsed[0].spamCount).toBe(1);
    expect(collapsed[1].key).toBe(2);
    expect(collapsed[1].spamCount).toBe(3);
    expect(collapsed[1].parts.map((m) => m.id)).toEqual([2, 3, 4]);
    expect(collapsed[2].spamCount).toBe(1);

    // Expanding key 2 uncollapses the run cleanly
    const expanded = collapseSpamItems(items, true, new Set([2]));
    expect(expanded).toHaveLength(5);
    expect(expanded.every((it) => it.spamCount === 1)).toBe(true);

    // Disabled flag passes through unchanged with spamCount: 1
    const disabled = collapseSpamItems(items, false, new Set());
    expect(disabled).toHaveLength(5);
    expect(disabled.every((it) => it.spamCount === 1)).toBe(true);
  });

  it("does not collapse across different senders, day boundaries, or ignored types", () => {
    const day1 = 1_700_000_000;
    const day2 = day1 + 86_400;
    const items = [
      makeItem(makeMsg(1, { senderId: 10, date: day1, text: "bump" })),
      makeItem(makeMsg(2, { senderId: 11, date: day1, text: "bump" })),
      makeItem(makeMsg(3, { senderId: 11, date: day2, text: "bump" })),
      makeItem(makeMsg(4, { senderId: 11, date: day2, text: "bump", deleted: true })),
      makeItem(makeMsg(5, { senderId: 11, date: day2, text: "bump", ephemeral: true })),
      makeItem(makeMsg(6, { senderId: 11, date: day2, text: "bump", groupedId: "g1" })),
    ];

    const result = collapseSpamItems(items, true, new Set());
    expect(result).toHaveLength(6);
    expect(result.every((it) => it.spamCount === 1)).toBe(true);
  });

  it("smartFlood collapses >=4 consecutive short/sticker/round messages within 5 min in groups", () => {
    const t0 = 1_700_000_000;
    const items = [
      makeItem(makeMsg(1, { senderId: 10, date: t0, text: "да" })),
      makeItem(makeMsg(2, { senderId: 10, date: t0 + 10, text: "ща гляну" })),
      makeItem(makeMsg(3, { senderId: 10, date: t0 + 20, kind: "sticker" })),
      makeItem(makeMsg(4, { senderId: 10, date: t0 + 30, text: "сек" })),
      makeItem(makeMsg(5, { senderId: 10, date: t0 + 40, text: "вот длинное сообщение больше двадцати символов" })),
      makeItem(makeMsg(6, { senderId: 10, date: t0 + 50, text: "реплай", replyToId: 1 })),
    ];

    // Disabled without group or flag
    expect(collapseSpamItems(items, false, new Set(), { smartFlood: true, isGroup: false })).toHaveLength(6);

    const flood = collapseSpamItems(items, false, new Set(), { smartFlood: true, isGroup: true });
    expect(flood).toHaveLength(3);
    expect(flood[0].spamCount).toBe(4);
    expect(flood[0].floodCollapsed).toBe(true);
    expect(flood[0].parts.map((m) => m.id)).toEqual([1, 2, 3, 4]);
    expect(flood[1].key).toBe(5);
    expect(flood[2].key).toBe(6);

    // Expanding uncollapses cleanly
    const expanded = collapseSpamItems(items, false, new Set([1]), { smartFlood: true, isGroup: true });
    expect(expanded).toHaveLength(6);
  });
});
