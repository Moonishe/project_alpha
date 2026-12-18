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

  // Round-trips against the backend contract (src-tauri/src/markup.rs): the
  // `++` underline mark and the `[текст](target)` link form parse back into
  // the same entities, so an edit draft keeps them.
  it("serializes underline with ++ markers", () => {
    expect(toMarkup("under", [{ kind: "underline", offset: 0, length: 5 }])).toBe("++under++");
    expect(
      toMarkup("b u i", [
        { kind: "bold", offset: 0, length: 1 },
        { kind: "underline", offset: 2, length: 1 },
        { kind: "italic", offset: 4, length: 1 },
      ]),
    ).toBe("**b** ++u++ __i__");
  });

  it("serializes a textUrl as [текст](target) and keeps it opaque inside code", () => {
    expect(
      toMarkup("link", [{ kind: "textUrl", offset: 0, length: 4, target: "https://example.com" }]),
    ).toBe("[link](https://example.com)");
    // Inside code/pre the markers would be literal text, so the hidden target
    // cannot be typed back — the span is dropped and the text stays verbatim.
    expect(
      toMarkup("see link", [
        { kind: "code", offset: 4, length: 4 },
        { kind: "textUrl", offset: 4, length: 4, target: "https://example.com" },
      ]),
    ).toBe("see `link`");
  });

  // The backend parser balances parentheses and accepts only
  // http/https/tg/mailto/tel (markup.rs valid_url): anything else would turn
  // back into literal bracketed text on save — worse than dropping the span.
  it("serializes only targets the parser accepts; others stay verbatim with a loss warning", () => {
    // A foreign scheme (Telegram can deliver any) would not parse as a link.
    expect(toMarkup("l", [{ kind: "textUrl", offset: 0, length: 1, target: "viber://x" }])).toBe("l");
    expect(markupLoss([{ kind: "textUrl", offset: 0, length: 1, target: "viber://x" }])).toContain("textUrl");
    // Parentheses in the hostname are invalid even if balanced.
    expect(
      toMarkup("l", [{ kind: "textUrl", offset: 0, length: 1, target: "https://a(b)" }]),
    ).toBe("l");
    expect(markupLoss([{ kind: "textUrl", offset: 0, length: 1, target: "https://a(b)" }])).toContain("textUrl");
    // Whitespace is rejected by the parser too.
    expect(
      toMarkup("l", [{ kind: "textUrl", offset: 0, length: 1, target: "https://a b" }]),
    ).toBe("l");
    // Escape the unmatched opener so the final parenthesis still closes the link.
    expect(
      toMarkup("l", [{ kind: "textUrl", offset: 0, length: 1, target: "https://example.com/a(b" }]),
    ).toBe("[l](https://example.com/a%28b)");
    expect(markupLoss([{ kind: "textUrl", offset: 0, length: 1, target: "https://example.com/a(b" }])).toEqual([]);
  });

  it("keeps a link inside a longer bold span in plain and quoted drafts", () => {
    const text = "😀 see here now";
    const entities = spans(
      { kind: "bold", offset: 3, length: 12 },
      { kind: "textUrl", offset: 7, length: 4, target: "https://example.com" },
    );
    const draft = "😀 **see [here](https://example.com) now**";
    expect(toMarkup(text, entities)).toBe(draft);
    const quoted = [{ kind: "quote", offset: 0, length: text.length }, ...entities];
    expect(toMarkup(text, quoted)).toBe("> " + draft);
    expect(markupLoss(quoted, text)).toEqual([]);
  });

  it("escapes literal brackets and backslashes inside stored link labels", () => {
    const target = "https://example.com";
    const text = "outside [abc] issue [urgent] and \\";
    const label = "issue [urgent] and \\";
    const entities = spans(
      { kind: "textUrl", offset: text.length - label.length, length: label.length, target },
    );
    expect(toMarkup(text, entities)).toBe("outside [abc] [issue \\[urgent\\] and \\\\](https://example.com)");
    expect(markupLoss(entities, text)).toEqual([]);
  });

  it("serializes a representable quote as > line prefixes", () => {
    // A single-line quote round-trips: `> текст` parses back into the same
    // blockquote (markup.rs quote_lines_merge_into_one_blockquote).
    expect(toMarkup("quoted", [{ kind: "quote", offset: 0, length: 6 }])).toBe("> quoted");
    // A quote covering several lines prefixes every line; the plaintext
    // newlines between the lines stay (the parser strips only the `> `).
    expect(toMarkup("one\ntwo", [{ kind: "quote", offset: 0, length: 7 }])).toBe("> one\n> two");
    // A quote that starts mid-text prefixes the lines it covers and leaves
    // the earlier text verbatim.
    expect(toMarkup("a\nb\nc", [{ kind: "quote", offset: 2, length: 3 }])).toBe("a\n> b\n> c");
    // Bold nested inside the quote survives as markers inside the quoted line.
    expect(toMarkup("q bold", [
      { kind: "quote", offset: 0, length: 6 },
      { kind: "bold", offset: 2, length: 4 },
    ])).toBe("> q **bold**");
    expect(markupLoss([{ kind: "quote", offset: 0, length: 6 }], "quoted")).toEqual([]);
  });

  it("keeps a literal opening bracket at the start of a quote", () => {
    const text = "[note";
    const entities = spans({ kind: "quote", offset: 0, length: text.length });
    expect(toMarkup(text, entities)).toBe("> [note");
    expect(markupLoss(entities, text)).toEqual([]);
  });

  it("shifts each endpoint of a bold span across quote lines independently", () => {
    const text = "😀 bold\nmore!";
    const entities = spans(
      { kind: "quote", offset: 0, length: text.length },
      { kind: "bold", offset: 3, length: 9 },
    );
    expect(toMarkup(text, entities)).toBe("> 😀 **bold\n> more**!");
    expect(markupLoss(entities, text)).toEqual([]);
  });

  it("keeps marks at quote line boundaries and around quoted links", () => {
    const text = "top\n😀 x\nlink\nend";
    const entities = spans(
      { kind: "italic", offset: 0, length: 3 },
      { kind: "quote", offset: 4, length: 9 },
      { kind: "bold", offset: 4, length: 5 },
      { kind: "bold", offset: 9, length: 4 },
      { kind: "textUrl", offset: 9, length: 4, target: "https://example.com" },
      { kind: "strike", offset: 14, length: 3 },
    );
    expect(toMarkup(text, entities)).toBe(
      "__top__\n> **😀 x\n> **[**link**](https://example.com)\n~~end~~",
    );
    expect(markupLoss(entities, text)).toEqual([]);
  });

  it("keeps quote blocks separate when an unquoted line separates them", () => {
    const text = "a\nmiddle\nb";
    const entities = spans(
      { kind: "quote", offset: 9, length: 1 },
      { kind: "quote", offset: 0, length: 1 },
    );
    expect(toMarkup(text, entities)).toBe("> a\nmiddle\n> b");
    expect(markupLoss(entities, text)).toEqual([]);
  });

  it("warns when a quote covers an empty line or part of a line", () => {
    expect(toMarkup("a\n\nb", [{ kind: "quote", offset: 0, length: 4 }])).toBe("a\n\nb");
    expect(markupLoss([{ kind: "quote", offset: 0, length: 4 }], "a\n\nb")).toEqual(["quote"]);

    for (const offset of [0, 2]) {
      const entities = spans({ kind: "quote", offset, length: 1 });
      expect(toMarkup("a b", entities)).toBe("a b");
      expect(markupLoss(entities, "a b")).toEqual(["quote"]);
    }
  });

  it("warns when trimming the draft would leave a bare quote prefix", () => {
    const text = "a\n  \n";
    const entities = spans({ kind: "quote", offset: 0, length: 4 });
    expect(toMarkup(text, entities)).toBe(text);
    expect(markupLoss(entities, text)).toEqual(["quote"]);
  });

  it("warns when adjacent quote entities would merge", () => {
    const entities = spans(
      { kind: "quote", offset: 0, length: 1 },
      { kind: "quote", offset: 2, length: 1 },
    );
    expect(toMarkup("a\nb", entities)).toBe("a\nb");
    expect(markupLoss(entities, "a\nb")).toEqual(["quote"]);
  });

  it("warns when opaque markup would swallow a quote prefix", () => {
    const entities = spans(
      { kind: "quote", offset: 0, length: 3 },
      { kind: "pre", offset: 0, length: 3 },
    );
    expect(toMarkup("a\nb", entities)).toBe("```x\na\nb```");
    expect(markupLoss(entities, "a\nb")).toEqual(["quote"]);
  });
});

describe("markupLoss: what an edit draft cannot keep", () => {
  it("flags quote formatting and hidden mention IDs the typing markup cannot represent", () => {
    expect(
      markupLoss([
        { kind: "quote", offset: 0, length: 1 },
        { kind: "mentionName", offset: 0, length: 1, target: "42" },
      ]),
    ).toEqual(["quote", "mentionName"]);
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
        { kind: "quote", offset: 0, length: 1 },
        { kind: "mentionName", offset: 0, length: 1, target: "42" },
        { kind: "quote", offset: 1, length: 1 },
      ]),
    ).toEqual(["quote", "mentionName"]);
  });

  it("returns nothing for an empty entity list", () => {
    expect(markupLoss([])).toEqual([]);
  });

  it("flags textUrl when it overlaps a code or pre span", () => {
    expect(
      markupLoss([
        { kind: "code", offset: 0, length: 2 },
        { kind: "textUrl", offset: 0, length: 2, target: "https://example.com" },
      ]),
    ).toContain("textUrl");
    expect(
      markupLoss([
        { kind: "textUrl", offset: 0, length: 3, target: "https://example.com" },
        { kind: "code", offset: 1, length: 1 },
      ]),
    ).toContain("textUrl");
    expect(
      markupLoss([
        { kind: "textUrl", offset: 0, length: 2, target: "https://example.com" },
        { kind: "code", offset: 3, length: 2 },
      ]),
    ).toEqual([]);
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

  it("drops rows deleted during an in-flight history refresh", () => {
    const merged = mergeHistoryPage(
      [message(10)],
      [message(10), message(11)],
      undefined,
      new Set([11]),
    );
    expect(merged.map((row) => row.id)).toEqual([10]);
  });
});
