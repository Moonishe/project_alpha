import { describe, expect, it } from "vitest";
import { buildTimelineMarkers, formatScrubberDate, ratioToItemIndex } from "../timelineScrubber";

describe("timelineScrubber", () => {
  it("maps ratios to item indices cleanly", () => {
    expect(ratioToItemIndex(0, 10)).toBe(0);
    expect(ratioToItemIndex(1, 10)).toBe(9);
    expect(ratioToItemIndex(0.5, 11)).toBe(5);
    expect(ratioToItemIndex(2, 5)).toBe(4);
    expect(ratioToItemIndex(-1, 5)).toBe(0);
  });

  it("prioritizes pins and deduplicates dense markers", () => {
    const items = Array.from({ length: 100 }, (_, i) => ({
      first: {
        id: i + 1,
        date: 1_700_000_000 + i * 3600,
        reactions: i % 2 === 0 ? [{ emoji: "👍", count: 1 }] : [],
      },
    }));
    const markers = buildTimelineMarkers(items, 50, new Set([10]), 16);
    expect(markers.filter((m) => m.kind === "pin").map((m) => m.messageId)).toEqual([10, 50]);
    expect(markers.length).toBeLessThanOrEqual(16);
    expect(formatScrubberDate(1_700_000_000).length).toBeGreaterThan(0);
  });

  it("marks edited and deleted messages inside grouped timeline items", () => {
    const items = [
      { first: { id: 1, date: 1_700_000_000 }, parts: [{ id: 1, date: 1_700_000_000 }, { id: 2, date: 1_700_000_000, edited: true }] },
      { first: { id: 3, date: 1_700_000_100, deleted: true } },
    ];
    const markers = buildTimelineMarkers(items, null, new Set(), 10);
    expect(markers.map(({ kind, messageId }) => [kind, messageId])).toEqual([
      ["edited", 2],
      ["deleted", 3],
    ]);
  });

  it("retains delete and edit annotations alongside a pin in one album row", () => {
    const items = [{
      first: { id: 10, date: 1_700_000_000 },
      parts: [
        { id: 10, date: 1_700_000_000 },
        { id: 11, date: 1_700_000_000, deleted: true },
        { id: 12, date: 1_700_000_000, edited: true },
      ],
    }];
    const markers = buildTimelineMarkers(items, 10, new Set(), 10);
    expect(markers.map(({ kind, messageId }) => [kind, messageId])).toEqual([
      ["edited", 12],
      ["deleted", 11],
      ["pin", 10],
    ]);
  });
});
