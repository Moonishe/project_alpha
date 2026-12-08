import { describe, expect, it } from "vitest";
import { hexToHsv, hsvToHex, normalizeHex } from "../colorUtils";

describe("colorUtils HSV <-> HEX", () => {
  it("normalizes 3-digit, 6-digit, whitespace and hashless HEX strings and rejects invalid input", () => {
    expect(normalizeHex(" #abc ")).toBe("#AABBCC");
    expect(normalizeHex("0f8")).toBe("#00FF88");
    expect(normalizeHex("3b82f6")).toBe("#3B82F6");
    expect(normalizeHex("#12345")).toBeNull();
    expect(normalizeHex("zzzzzz")).toBeNull();
  });

  it("roundtrips all 6 HSV hue sectors and preserves fallback hue on black/white/gray", () => {
    const samples = ["#FF0000", "#FFFF00", "#00FF00", "#00FFFF", "#0000FF", "#FF00FF", "#3B82F6"];
    for (const hex of samples) {
      expect(hsvToHex(hexToHsv(hex))).toBe(hex);
    }
    expect(hexToHsv("#000000", 275).h).toBe(275);
    expect(hexToHsv("#FFFFFF", 142).h).toBe(142);
    expect(hexToHsv("#808080", 48).h).toBe(48);
    expect(hsvToHex({ h: 360, s: 1, v: 1 })).toBe("#FF0000");
  });
});
