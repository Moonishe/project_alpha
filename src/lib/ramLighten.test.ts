import { describe, expect, it } from "vitest";
import { offWindowStrippedIds } from "./ramLighten";

function rows(count: number, stripped = "AAAA") {
  return Array.from({ length: count }, (_, index) => ({ id: index + 1, stripped }));
}

describe("off-window stripped release", () => {
  it("lists only rows beyond the margin on either side of the window", () => {
    // Window 4..6, margin 1 → keep 3..7, release 1,2 and 8..10.
    expect(offWindowStrippedIds(rows(10), { firstId: 4, lastId: 6 }, 1)).toEqual([
      1, 2, 8, 9, 10,
    ]);
  });

  it("keeps everything inside the margin", () => {
    expect(offWindowStrippedIds(rows(10), { firstId: 4, lastId: 6 }, 5)).toEqual([]);
  });

  it("ignores rows that have no placeholder or already released it", () => {
    const list = [
      { id: 1, stripped: null },
      { id: 2, stripped: undefined },
      { id: 3, stripped: "AAAA" },
    ];
    expect(offWindowStrippedIds(list, { firstId: 9, lastId: 9 }, 0)).toEqual([3]);
  });

  it("keeps the stripped JPEG of a deleted row whose media was not preserved", () => {
    const list = [
      { id: 1, stripped: "AAAA", deleted: true, mediaPath: null },
      { id: 2, stripped: "BBBB", deleted: true, mediaPath: "C:/kept/2.jpg" },
      { id: 3, stripped: "CCCC", deleted: false, mediaPath: null },
    ];
    // Window far away: the protected deleted photo (1) keeps its only visual;
    // the media-backed deleted row (2) and the live row (3) are released.
    expect(offWindowStrippedIds(list, { firstId: 100, lastId: 100 }, 0)).toEqual([2, 3]);
  });

  it("does not touch text, ids or order — it only reads", () => {
    const list = rows(3).map((row) => ({ ...row, text: `message ${row.id}` }));
    offWindowStrippedIds(list, { firstId: 2, lastId: 2 }, 0);
    expect(list.map((row) => row.id)).toEqual([1, 2, 3]);
    expect(list.map((row) => row.text)).toEqual(["message 1", "message 2", "message 3"]);
    expect(list.every((row) => row.stripped === "AAAA")).toBe(true);
  });

  it("measures the margin by array index, not by Telegram id gaps", () => {
    // Sparse personal-chat ids: 100 → 105 → 100000. The old id-delta margin
    // (firstId - margin) released id 100 even though it sits one position from
    // the window; the index margin keeps it. Window = indices 1..2 (105..100000).
    const list = [
      { id: 100, stripped: "AAAA" },
      { id: 105, stripped: "BBBB" },
      { id: 100000, stripped: "CCCC" },
      { id: 100001, stripped: "DDDD" },
      { id: 900000, stripped: "EEEE" },
      { id: 900001, stripped: "FFFF", deleted: true, mediaPath: null },
    ];
    // margin 1 → keep indices 0..3; release index 4 (id 900000). Index 5 is a
    // deleted photo with no preserved media: its only visual is never released.
    expect(offWindowStrippedIds(list, { firstId: 105, lastId: 100000 }, 1)).toEqual([900000]);
    // margin 0 keeps exactly the two window rows despite the huge id gaps.
    expect(offWindowStrippedIds(list, { firstId: 105, lastId: 100000 }, 0)).toEqual([
      100, 100001, 900000,
    ]);
  });

  it("falls back safely when a bounds id is not in the loaded array", () => {
    const list = rows(6);
    // Prod-unreachable: the caller passes ids from this array. With -1 the
    // keep-range is invalid; margin 0 releases every row...
    expect(offWindowStrippedIds(list, { firstId: 999, lastId: 999 }, 0)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    // ...while margin 2 shifts the range to [-3, 1] and keeps the first two.
    expect(offWindowStrippedIds(list, { firstId: 999, lastId: 999 }, 2)).toEqual([
      3, 4, 5, 6,
    ]);
    // Half-known bounds (first edge present, last edge missing) shift the same
    // way: firstIndex 2, lastIndex -1, margin 1 → keep-range [1, 0] is empty.
    expect(offWindowStrippedIds(list, { firstId: 3, lastId: 999 }, 1)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
  });
});