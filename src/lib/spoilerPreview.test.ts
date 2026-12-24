import { describe, expect, it } from "vitest";
import { extractUrlsFromTextAndEntities } from "./linkGuard";
import { maskMessageSpoilers, safeSpoilerPreview } from "./spoilerPreview";

describe("spoilerPreview", () => {
  it("returns text unchanged when entities are missing or contain no spoilers", () => {
    expect(maskMessageSpoilers({ text: "hello" })).toBe("hello");
    expect(maskMessageSpoilers({ text: "hello", entities: [] })).toBe("hello");
    expect(
      maskMessageSpoilers({
        text: "hello world",
        entities: [{ kind: "bold", offset: 0, length: 5 }],
      }),
    ).toBe("hello world");
  });

  it("masks spoiler ranges with UTF-16 offsets and clamps out-of-bounds spans", () => {
    expect(
      maskMessageSpoilers({
        text: "Code: 1234!",
        entities: [{ kind: "spoiler", offset: 6, length: 4 }],
      }),
    ).toBe("Code: ••••!");

    expect(
      maskMessageSpoilers(
        {
          text: "Secret",
          entities: [{ kind: "spoiler", offset: -3, length: 99 }],
        },
        " ",
      ),
    ).toBe("      ");
  });

  it("masks spoilers before taking the first line for previews", () => {
    expect(
      safeSpoilerPreview({
        text: "Top secret\nSecond line secret",
        entities: [
          { kind: "spoiler", offset: 4, length: 6 },
          { kind: "spoiler", offset: 23, length: 6 },
        ],
      }),
    ).toBe("Top ••••••");
  });

  it("preserves newlines in multiline spoilers and avoids splitting surrogate pairs", () => {
    expect(
      safeSpoilerPreview({
        text: "Hi 🔒!\r\nSecond hidden line",
        entities: [{ kind: "spoiler", offset: 3, length: 22 }],
      }),
    ).toBe("Hi ••");
    // Misaligned offset inside an astral emoji masks the whole code point with no lone surrogate.
    const masked = maskMessageSpoilers({
      text: "A🔒B",
      entities: [{ kind: "spoiler", offset: 2, length: 1 }],
    });
    expect(masked).toBe("A•B");
    expect(/[\uD800-\uDFFF]/.test(masked)).toBe(false);
  });

  it("preserves UTF-16 code-unit length for surrogate pairs when preserveUtf16Length is enabled", () => {
    const text = "🔥 secret https://example.com";
    const safeText = maskMessageSpoilers(
      {
        text,
        entities: [{ kind: "spoiler", offset: 0, length: 9 }],
      },
      " ",
      { preserveUtf16Length: true },
    );
    expect(safeText.length).toBe(text.length);
    expect(safeText).toBe("          https://example.com");
    expect(
      extractUrlsFromTextAndEntities(safeText, [
        { kind: "url", offset: 10, length: 19 },
      ]),
    ).toEqual([{ href: "https://example.com", label: "https://example.com" }]);

    // Compound ZWJ emoji inside a spoiler keeps subsequent textUrl label aligned.
    const zwjText = "👩‍💻 secret click";
    const safeZwj = maskMessageSpoilers(
      {
        text: zwjText,
        entities: [{ kind: "spoiler", offset: 0, length: 12 }],
      },
      " ",
      { preserveUtf16Length: true },
    );
    expect(safeZwj.length).toBe(zwjText.length);
    expect(
      extractUrlsFromTextAndEntities(safeZwj, [
        { kind: "textUrl", offset: 13, length: 5, target: "https://example.com" },
      ]),
    ).toEqual([{ href: "https://example.com", label: "click" }]);

    // Misaligned offset inside an astral emoji still preserves UTF-16 length without lone surrogates.
    const misaligned = maskMessageSpoilers(
      {
        text: "A🔒B",
        entities: [{ kind: "spoiler", offset: 2, length: 1 }],
      },
      " ",
      { preserveUtf16Length: true },
    );
    expect(misaligned).toBe("A  B");
    expect(misaligned.length).toBe("A🔒B".length);
    expect(/[\uD800-\uDFFF]/.test(misaligned)).toBe(false);
  });
});

it("suppresses an entire overlapping detected or explicit URL, preserving adjacent links", () => {
  const text = "🎲 https://example.com/private https://example.com/public";
  const offset = text.indexOf("/private");
  const links = extractUrlsFromTextAndEntities(text, [{ kind: "spoiler", offset, length: 8 }], true);
  expect(links.map((link) => link.href)).toEqual(["https://example.com/public"]);
  expect(extractUrlsFromTextAndEntities("public-label", [
    { kind: "textUrl", offset: 0, length: 12, target: "https://example.com/hidden" },
    { kind: "spoiler", offset: 6, length: 1 },
  ], true)).toEqual([]);
});
