import { describe, expect, it } from "vitest";
import { skipsPosterFetch } from "./mediaPoster";

const base = { deleted: true, mediaPath: "C:/kept/7_1.mp4", kind: "video" as const };

describe("deleted-media poster policy", () => {
  it("skips the full video file for a deleted video", () => {
    expect(skipsPosterFetch(base)).toBe(true);
  });

  it("skips mp4/webm/mov/mkv preserved GIFs and round notes too", () => {
    for (const kind of ["video", "gif", "round"] as const) {
      for (const ext of ["mp4", "webm", "mov", "mkv", "m4v"]) {
        expect(skipsPosterFetch({ ...base, kind, mediaPath: `C:/kept/7_1.${ext}` })).toBe(true);
      }
    }
  });

  it("keeps fetching a preserved jpg/webp thumbnail (clear, cheap poster)", () => {
    for (const ext of ["jpg", "jpeg", "webp", "png"]) {
      expect(skipsPosterFetch({ ...base, mediaPath: `C:/kept/7_1.${ext}` })).toBe(false);
    }
  });

  it("never touches live media", () => {
    expect(skipsPosterFetch({ ...base, deleted: false })).toBe(false);
  });

  it("never touches non-playable kinds", () => {
    for (const kind of ["photo", "document", "voice", "audio", "sticker"]) {
      expect(skipsPosterFetch({ ...base, kind })).toBe(false);
    }
  });

  it("does nothing when there is no preserved copy", () => {
    expect(skipsPosterFetch({ ...base, mediaPath: null })).toBe(false);
    expect(skipsPosterFetch({ ...base, mediaPath: "" })).toBe(false);
  });

  it("is case-insensitive about the extension", () => {
    expect(skipsPosterFetch({ ...base, mediaPath: "C:/kept/7_1.MP4" })).toBe(true);
  });
});