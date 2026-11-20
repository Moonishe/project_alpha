import { describe, expect, it } from "vitest";
import {
  markupLoss,
  mergeHistoryPage,
  toMarkup,
  type Entity,
  type Message,
} from "./ipc";

function message(id: number, over: Partial<Message> = {}): Message {
  return {
    id,
    peerId: 7,
    senderId: 7,
    senderName: "Ann",
    date: id,
    text: `message ${id}`,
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

describe("toMarkup interval serialization", () => {
  const spans = (...entities: Entity[]) => entities;

  it("closes coincident spans in reverse opener order", () => {
    expect(
      toMarkup("text", spans(
        { kind: "bold", offset: 0, length: 4 },
        { kind: "italic", offset: 0, length: 4 },
      )),
    ).toBe("**__text__**");
  });

  it("keeps nested spans balanced", () => {
    expect(
      toMarkup("abcdef", spans(
        { kind: "bold", offset: 0, length: 6 },
        { kind: "italic", offset: 2, length: 2 },
      )),
    ).toBe("**ab__cd__ef**");
  });

  it("splits a crossing span instead of emitting crossed closers", () => {
    expect(
      toMarkup("abcdef", spans(
        { kind: "bold", offset: 0, length: 4 },
        { kind: "italic", offset: 2, length: 4 },
      )),
    ).toBe("**ab__cd__**__ef__");
  });

  it("protects markup-looking text inside code and pre entities", () => {
    expect(toMarkup("x ** y", [{ kind: "code", offset: 0, length: 6 }])).toBe("`x ** y`");
    expect(toMarkup("fn **x**", [{ kind: "pre", offset: 0, length: 8 }])).toBe("```fn **x**```");
  });

  it("keeps entities that enclose code instead of dropping their outer markers", () => {
    expect(toMarkup("ab", [
      { kind: "bold", offset: 0, length: 2 },
      { kind: "code", offset: 0, length: 2 },
    ])).toBe("**`ab`**");
    expect(toMarkup("abc", [
      { kind: "bold", offset: 0, length: 3 },
      { kind: "code", offset: 1, length: 1 },
    ])).toBe("**a`b`c**");
  });

  it("protects a language-less pre first line from the parser's language-tag rule", () => {
    expect(toMarkup("hello\nworld", [{ kind: "pre", offset: 0, length: 11 }])).toBe(
      "```x\nhello\nworld```",
    );
  });

  it("uses UTF-16 offsets around emoji", () => {
    expect(toMarkup("😀 bold", [{ kind: "bold", offset: 3, length: 4 }])).toBe("😀 **bold**");
    expect(
      toMarkup("😀", [
        { kind: "bold", offset: 0, length: 2 },
        { kind: "italic", offset: 0, length: 2 },
      ]),
    ).toBe("**__😀__**");
  });

  // Characterization of the backend contract (src-tauri/src/markup.rs parses
  // only the six marks above): these entities cannot be typed back, so the
  // draft keeps their text but loses the formatting / hidden target.
  it("cannot represent underline or a hidden link target", () => {
    expect(toMarkup("under", [{ kind: "underline", offset: 0, length: 5 }])).toBe("under");
    expect(
      toMarkup("link", [{ kind: "textUrl", offset: 0, length: 4, target: "https://example.com" }]),
    ).toBe("link");
  });
});

describe("markupLoss: what an edit draft cannot keep", () => {
  it("flags formatting and hidden targets the typing markup cannot represent", () => {
    expect(
      markupLoss([
        { kind: "underline", offset: 0, length: 1 },
        { kind: "quote", offset: 0, length: 1 },
        { kind: "textUrl", offset: 0, length: 1, target: "https://example.com" },
        { kind: "mentionName", offset: 0, length: 1, target: "42" },
      ]),
    ).toEqual(["underline", "quote", "textUrl", "mentionName"]);
  });

  it("ignores marks the backend parses and links Telegram re-derives from text", () => {
    expect(
      markupLoss([
        { kind: "bold", offset: 0, length: 1 },
        { kind: "italic", offset: 0, length: 1 },
        { kind: "strike", offset: 0, length: 1 },
        { kind: "spoiler", offset: 0, length: 1 },
        { kind: "code", offset: 0, length: 1 },
        { kind: "pre", offset: 0, length: 1 },
        { kind: "url", offset: 0, length: 1 },
        { kind: "mention", offset: 0, length: 1 },
        { kind: "email", offset: 0, length: 1 },
        { kind: "phone", offset: 0, length: 1 },
        { kind: "hashtag", offset: 0, length: 1 },
        { kind: "command", offset: 0, length: 1 },
      ]),
    ).toEqual([]);
  });

  it("deduplicates repeated kinds and keeps a stable order", () => {
    expect(
      markupLoss([
        { kind: "textUrl", offset: 0, length: 1, target: "https://a.example" },
        { kind: "underline", offset: 0, length: 1 },
        { kind: "textUrl", offset: 1, length: 1, target: "https://b.example" },
      ]),
    ).toEqual(["underline", "textUrl"]);
  });

  it("returns nothing for an empty entity list", () => {
    expect(markupLoss([])).toEqual([]);
  });
});

describe("network history three-way merge", () => {
  it("keeps live rows newer than the fresh page upper bound", () => {
    const live = message(12, { text: "arrived during load" });
    const merged = mergeHistoryPage(
      [message(9, { text: "cached" }), message(11), live],
      [message(10, { text: "fresh 10" }), message(11, { text: "fresh 11" })],
    );

    expect(merged.map((row) => row.id)).toEqual([10, 11, 12]);
    expect(merged[1].text).toBe("fresh 11");
    expect(merged[2]).toBe(live);
  });

  it("keeps anti-delete and preserved-media metadata on keyed fresh rows", () => {
    const merged = mergeHistoryPage(
      [message(10, { deleted: true, deletedAt: 44, mediaPath: "C:/kept.jpg", ephemeral: true })],
      [message(10, { text: "server text", deleted: false })],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].text).toBe("server text");
    expect(merged[0].deleted).toBe(true);
    expect(merged[0].deletedAt).toBe(44);
    expect(merged[0].mediaPath).toBe("C:/kept.jpg");
    expect(merged[0].ephemeral).toBe(true);
  });

  it("retains preserved rows omitted by the server and all rows when fresh is empty", () => {
    const preserved = message(4, { deleted: true, mediaPath: "C:/kept.mp4" });
    const merged = mergeHistoryPage(
      [preserved, message(8)],
      [message(9), message(10)],
    );
    expect(merged.map((row) => row.id)).toEqual([4, 9, 10]);

    const empty = mergeHistoryPage([preserved, message(8)], []);
    expect(empty.map((row) => row.id)).toEqual([4, 8]);
  });
});
