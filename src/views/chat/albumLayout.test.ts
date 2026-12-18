import { describe, expect, it } from "vitest";
import { albumRows } from "./albumLayout";
import { makeMessage } from "../../lib/test-setup/fixtures";

describe("album mosaic", () => {
  it.each(Array.from({ length: 11 }, (_, n) => n))("places every one of %i pictures exactly once with bounded cell ratios", count => {
    const pictures = Array.from({ length: count }, (_, n) => makeMessage(n + 1, { imageW: n % 2 ? 8000 : 1, imageH: 100 }));
    const rows = albumRows(pictures);
    expect(rows.flatMap(row => row.pictures)).toEqual(pictures);
    for (const row of rows) {
      expect(row.pictures.length).toBeLessThanOrEqual(3);
      expect(row.ratio).toBeGreaterThan(0);
      expect(row.ratios.every(ratio => ratio >= 0.65 && ratio <= 1.7)).toBe(true);
    }
  });
  it("uses distinct balanced patterns for three, seven and ten photos", () => {
    const pattern = (n: number) => albumRows(Array.from({ length: n }, (_, id) => makeMessage(id))).map(row => row.pictures.length);
    expect(pattern(3)).toEqual([1, 2]);
    expect(pattern(7)).toEqual([1, 3, 3]);
    expect(pattern(10)).toEqual([2, 3, 3, 2]);
  });
});
