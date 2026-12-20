import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  findActiveLyricIndex,
  formatLyricTimestamp,
  lyricsTrackKey,
  parseSyncedLyrics,
  parseSyncedLyricsDetailed,
  syncedLyricsStore,
} from "../syncedLyrics";

beforeEach(() => {
  syncedLyricsStore.clear();
});

describe("syncedLyrics parser & binary search", () => {
  it("parses [mm:ss], [mm:ss.xx], [mm:ss.xxx], multi-timestamp lines, and skips metadata", () => {
    const raw = [
      "[ar: Artist Name]",
      "[ti: Track Title]",
      "[al: Album]",
      "[by: Author]",
      "[00:05]First line",
      "[00:12.34]Second line",
      "[00:20.567]Third line",
      "[00:10.00][01:02.50]Repeated chorus",
      "[00:30.00]   ",
      "not a timestamp line",
      "[00:75.00]Invalid seconds ignored",
    ].join("\n");

    const parsed = parseSyncedLyrics(raw);
    expect(parsed).toEqual([
      { timeSec: 5, text: "First line" },
      { timeSec: 10, text: "Repeated chorus" },
      { timeSec: 12.34, text: "Second line" },
      { timeSec: 20.567, text: "Third line" },
      { timeSec: 62.5, text: "Repeated chorus" },
    ]);
  });

  it("applies [offset:±ms] clamping at zero", () => {
    const positive = parseSyncedLyricsDetailed("[offset:+500]\n[00:00.30]Intro\n[00:05.00]Verse");
    expect(positive.offsetMs).toBe(500);
    expect(positive.lines).toEqual([
      { timeSec: 0, text: "Intro" },
      { timeSec: 4.5, text: "Verse" },
    ]);

    const negative = parseSyncedLyricsDetailed("[offset:-1200]\n[00:02.00]Delayed");
    expect(negative.offsetMs).toBe(-1200);
    expect(negative.lines).toEqual([{ timeSec: 3.2, text: "Delayed" }]);
  });

  it("returns empty array for plain or malformed lyrics", () => {
    expect(parseSyncedLyrics("")).toEqual([]);
    expect(parseSyncedLyrics(null)).toEqual([]);
    expect(parseSyncedLyrics("Just plain text\nNo timestamps here")).toEqual([]);
  });

  it("finds active lyric line across playback timestamps with binary search", () => {
    const lines = [
      { timeSec: 5, text: "A" },
      { timeSec: 12.5, text: "B" },
      { timeSec: 20, text: "C" },
      { timeSec: 45, text: "D" },
    ];
    expect(findActiveLyricIndex([], 10)).toBe(-1);
    expect(findActiveLyricIndex(lines, Number.NaN)).toBe(-1);
    expect(findActiveLyricIndex(lines, 0)).toBe(-1);
    expect(findActiveLyricIndex(lines, 4.99)).toBe(-1);
    expect(findActiveLyricIndex(lines, 5)).toBe(0);
    expect(findActiveLyricIndex(lines, 12.49)).toBe(0);
    expect(findActiveLyricIndex(lines, 12.5)).toBe(1);
    expect(findActiveLyricIndex(lines, 30)).toBe(2);
    expect(findActiveLyricIndex(lines, 100)).toBe(3);
  });

  it("formats timestamps cleanly and shares cached entries across subscribers", () => {
    expect(formatLyricTimestamp(0)).toBe("0:00");
    expect(formatLyricTimestamp(65.9)).toBe("1:05");
    expect(formatLyricTimestamp(-5)).toBe("0:00");

    const listener = vi.fn();
    const unsub = syncedLyricsStore.subscribe(listener);
    const key = lyricsTrackKey("Artist", "Song");
    expect(key).toBe("artist::song");

    syncedLyricsStore.set({
      key,
      synced: [{ timeSec: 1, text: "Hello" }],
      plain: "Hello",
      status: "loaded",
      error: "",
      fetchedAt: 1000,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(syncedLyricsStore.get(key)?.synced).toEqual([{ timeSec: 1, text: "Hello" }]);
    unsub();

    syncedLyricsStore.delete(key);
    expect(syncedLyricsStore.get(key)).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
