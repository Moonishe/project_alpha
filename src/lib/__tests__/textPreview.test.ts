import { describe, expect, it } from "vitest";
import { isTextPreviewableFile, MAX_TEXT_PREVIEW_BYTES, slicePreviewLines } from "../textPreview";

describe("textPreview", () => {
  it("accepts allowlisted text/code files <= 512 KB and rejects binaries or oversized files", () => {
    expect(isTextPreviewableFile("notes.md", 1024)).toBe(true);
    expect(isTextPreviewableFile("notes.md", NaN)).toBe(false);
    expect(isTextPreviewableFile("notes.md", 0.1)).toBe(false);
    expect(isTextPreviewableFile("main.rs", 12_000)).toBe(true);
    expect(isTextPreviewableFile("config.yaml", MAX_TEXT_PREVIEW_BYTES)).toBe(true);
    expect(isTextPreviewableFile("big.log", MAX_TEXT_PREVIEW_BYTES + 1)).toBe(false);
    expect(isTextPreviewableFile("archive.zip", 500)).toBe(false);
    expect(isTextPreviewableFile("README", 500)).toBe(false);
  });

  it("caps preview lines to 15 lines and 2000 characters cleanly", () => {
    const manyLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    const sliced = slicePreviewLines(manyLines, 15, 2000);
    expect(sliced.hasMore).toBe(true);
    expect(sliced.totalLines).toBe(20);
    expect(sliced.visible.split("\n")).toHaveLength(15);

    const longLine = "a".repeat(2500);
    const slicedChars = slicePreviewLines(longLine, 15, 2000);
    expect(slicedChars.hasMore).toBe(true);
    expect(slicedChars.visible.length).toBe(2000);
    expect(slicePreviewLines("a🙂b", 15, 2).visible).toBe("a");
    expect(slicePreviewLines("a🙂b", 15, 3).visible).toBe("a🙂");
  });
});
