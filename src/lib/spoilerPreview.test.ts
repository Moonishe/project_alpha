import { describe, expect, it } from "vitest";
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
});
