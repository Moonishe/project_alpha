import { describe, expect, it } from "vitest";
import { groupPieces, type Piece } from "./richText";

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
