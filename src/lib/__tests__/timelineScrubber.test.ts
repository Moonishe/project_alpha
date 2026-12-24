import { describe, expect, it } from "vitest";
import { buildTimelineMarkers, formatScrubberDate, projectTimelineMarkerGroups, ratioToItemIndex, timelineMarkerRows, TIMELINE_MARKER_TARGET_PX } from "../timelineScrubber";

describe("timelineScrubber", () => {
  it("maps ratios to item indices cleanly", () => {
    expect(ratioToItemIndex(0, 10)).toBe(0);
    expect(ratioToItemIndex(1, 10)).toBe(9);
    expect(ratioToItemIndex(0.5, 11)).toBe(5);
    expect(ratioToItemIndex(2, 5)).toBe(4);
    expect(ratioToItemIndex(-1, 5)).toBe(0);
  });

  it("preserves pins ahead of otherwise dense reaction markers", () => {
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
      ["pin", 10],
      ["deleted", 11],
      ["edited", 12],
    ]);
  });

  it("prioritizes genuine delete/edit flags over pin/reaction while preserving secondary annotations", () => {
    const items = [
      { first: { id: 8, date: 1, reactions: [{}], edited: true, deleted: true } },
      { first: { id: 9, date: 2, reactions: [{}], edited: true } },
      { first: { id: 10, date: 3, reactions: [{}] } },
    ];
    const result = buildTimelineMarkers(items, 8, new Set([9, 10]));
    expect(result.map(marker => [marker.kind, marker.kinds])).toEqual([
      ["deleted", ["deleted", "edited", "pin", "reaction"]],
      ["edited", ["edited", "pin", "reaction"]],
      ["pin", ["pin", "reaction"]],
    ]);
  });

  it.each([80, 160, 320, 960])("clusters dense markers on a %dpx rail without dropping exact IDs", height => {
    const items = Array.from({ length: 300 }, (_, id) => ({
      first: { id, date: 1_700_000_000 + id, edited: id % 2 === 0, deleted: id % 2 === 1 },
    }));
    const rows = timelineMarkerRows(items, 2, new Set());
    const groups = projectTimelineMarkerGroups(items, rows, height);
    expect(groups.flatMap(g => g.markers.map(m => m.messageId))).toEqual(items.map(i => i.first.id));
    expect(groups.length).toBeLessThanOrEqual(32);
    for (let i = 1; i < groups.length; i++) {
      expect((groups[i].ratio - groups[i - 1].ratio) * (height - TIMELINE_MARKER_TARGET_PX)).toBeGreaterThanOrEqual(TIMELINE_MARKER_TARGET_PX - 0.001);
    }
    expect(groups.some(group => group.kind === "deleted" && group.kinds.includes("edited"))).toBe(true);
  });
});
