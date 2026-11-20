import { describe, expect, it } from "vitest";
import { allowedLinkHref, autoLinkEntities, groupPieces, type Piece } from "./richText";

function piece(text: string, styles: string[] = [], spoiler = -1): Piece {
  return { text, styles: new Set(styles), spoiler };
}

describe("RichText blockquote grouping", () => {
  it("keeps nested inline entities in ONE quote container", () => {
    const groups = groupPieces([
      piece("bold", ["quote", "bold"]),
      piece(" and italic", ["quote", "italic"]),
      piece("plain"),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0].quote).toBe(true);
    expect(groups[0].pieces.map((part) => part.text).join("")).toBe("bold and italic");
    expect(groups[0].pieces.every((part) => !part.styles.has("quote"))).toBe(true);
    expect(groups[0].pieces[0].styles.has("bold")).toBe(true);
    expect(groups[0].pieces[1].styles.has("italic")).toBe(true);
    expect(groups[1].quote).toBe(false);
  });

  it("does not merge separate quotes across ordinary text", () => {
    const groups = groupPieces([
      piece("first", ["quote"]),
      piece("separator"),
      piece("second", ["quote"]),
    ]);

    expect(groups.map((group) => group.quote)).toEqual([true, false, true]);
  });

  it("returns no groups for empty input and preserves link metadata", () => {
    expect(groupPieces([])).toEqual([]);
    const linked = piece("https://example.com", ["quote"]);
    linked.link = { kind: "url", value: "https://example.com" };
    const groups = groupPieces([linked]);
    expect(groups[0].pieces[0].link).toEqual(linked.link);
  });
});

describe("RichText auto links", () => {
  function linkedText(source: string): string[] {
    return autoLinkEntities(source).map((entity) =>
      source.slice(entity.offset, entity.offset + entity.length),
    );
  }

  it("keeps balanced wiki parentheses", () => {
    expect(linkedText("see https://en.wikipedia.org/wiki/Foo_(bar) ok")).toEqual([
      "https://en.wikipedia.org/wiki/Foo_(bar)",
    ]);
  });

  it("strips trailing punctuation and unmatched closing brackets", () => {
    expect(linkedText("see https://example.com/a.")).toEqual(["https://example.com/a"]);
    expect(linkedText("(https://example.com/a)")).toEqual(["https://example.com/a"]);
    expect(linkedText("https://example.com/a), and more")).toEqual(["https://example.com/a"]);
  });

  it("passes only allowlisted schemes to the OS opener", () => {
    expect(allowedLinkHref("https://x.test/a")).toBe("https://x.test/a");
    expect(allowedLinkHref("tg://resolve?domain=x")).toBe("tg://resolve?domain=x");
    expect(allowedLinkHref("mailto:a@b.test")).toBe("mailto:a@b.test");
    expect(allowedLinkHref("tel:+100")).toBe("tel:+100");
    expect(allowedLinkHref("example.com/a")).toBe("https://example.com/a");
    for (const unsafe of ["javascript:alert(1)", "data:text/html,x", "file:///C:/x", "vbscript:msgbox"]) {
      expect(allowedLinkHref(unsafe)).toBeNull();
    }
  });
});
