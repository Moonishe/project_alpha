import { describe, expect, it } from "vitest";
import { safeInitial, sanitizeDisplayLabel } from "../textSanitize";

describe("sanitizeDisplayLabel", () => {
  it("strips bidi control, override, and isolate characters", () => {
    const dirty = "User\u061C \u200EName\u200F \u202Aabc\u202Bdef\u202C \u202Dspoof\u202E \u2066iso\u2067x\u2068y\u2069";
    expect(sanitizeDisplayLabel(dirty)).toBe("User Name abcdef spoof isoxy");
  });

  it("strips ASCII control characters and collapses tabs/newlines into a single space", () => {
    expect(sanitizeDisplayLabel("Hello\u0000\u0007\u001F\u007FWorld")).toBe("HelloWorld");
    expect(sanitizeDisplayLabel("Line1\r\nLine2\n\n\tTabbed")).toBe("Line1 Line2 Tabbed");
    expect(sanitizeDisplayLabel("Bell\u0008Back\u000BVert\u000CForm")).toBe("BellBackVertForm");
  });

  it("caps consecutive Unicode combining marks to 2 per base character (anti-Zalgo)", () => {
    const zalgo = `H${"\u0301\u0302\u0303\u0304\u0305\u0306".repeat(5)}e${"\u0327\u0328\u0329\u032A"}y`;
    expect(sanitizeDisplayLabel(zalgo)).toBe("H\u0301\u0302e\u0327\u0328y");
  });

  it("preserves Cyrillic ё/й, Latin accents, ZWJ sequences, and variation selectors", () => {
    const valid = "Ёжик Йод е\u0308 и\u0306 Café e\u0301 👨‍👩‍👧‍👦 ❤️ 1\uFE0F\u20E3";
    expect(sanitizeDisplayLabel(valid)).toBe(valid);
  });

  it("keeps variation selector FE0F intact even after combining marks", () => {
    expect(sanitizeDisplayLabel("a\u0301\u0302\u0303\u0304\uFE0F")).toBe("a\u0301\u0302\uFE0F");
  });

  it("handles empty string", () => {
    expect(sanitizeDisplayLabel("")).toBe("");
  });
});

describe("safeInitial", () => {
  it("returns uppercased first printable base character", () => {
    expect(safeInitial("alice")).toBe("A");
    expect(safeInitial("  иван")).toBe("И");
    expect(safeInitial("ёлка")).toBe("Ё");
  });

  it("skips leading bidi controls, ASCII controls, whitespace, and combining marks", () => {
    expect(safeInitial("\u202E\u0000\u0301\u0302  bob")).toBe("B");
    expect(safeInitial("\t\n\u200E\u0308\u0301  тест")).toBe("Т");
  });

  it("handles surrogate-pair emoji cleanly without splitting UTF-16 units", () => {
    expect(safeInitial("🔥 Fire Chat")).toBe("🔥");
    expect(safeInitial("👨‍💻 Dev")).toBe("👨");
  });

  it("falls back to ? when no printable base character exists", () => {
    expect(safeInitial("")).toBe("?");
    expect(safeInitial("   \t\n  ")).toBe("?");
    expect(safeInitial("\u202E\u0000\u0301\u0302\u200D\uFE0F")).toBe("?");
  });
});
