import { describe, expect, it, vi } from "vitest";
import {
  safeInitial,
  sanitizeDisplayLabel,
  sanitizeTextWithEntities,
  setUnicodeShieldEnabled,
  stripZalgo,
} from "../textSanitize";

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
  it("keeps grapheme clusters intact when Intl.Segmenter is unavailable", async () => {
    vi.resetModules();
    vi.stubGlobal("Intl", { Segmenter: undefined });
    try {
      const { safeInitial: fallbackSafeInitial, splitGraphemes } = await import("../textSanitize");
      expect(fallbackSafeInitial("👩‍💻 Dev")).toBe("👩‍💻");
      expect(fallbackSafeInitial("🇷🇺 Russia")).toBe("🇷🇺");
      expect(fallbackSafeInitial("👍🏽 Done")).toBe("👍🏽");
      expect(fallbackSafeInitial("е\u0308жик")).toBe("Е\u0308");
      expect(splitGraphemes("न्‍दन्दب‍ت👩‍🔬")).toEqual(["न्‍द", "न्द", "ب‍", "ت", "👩‍🔬"]);
      expect(splitGraphemes("न्‌द")).toEqual(["न्‌", "द"]);
      expect(splitGraphemes("न्‍a")).toEqual(["न्‍", "a"]);
      expect(splitGraphemes("한각각ᆨxᄀ가")).toEqual(["한", "각", "각ᆨ", "x", "ᄀ가"]);
      expect(splitGraphemes("\uA960\uD7B0\uD7CB한ᄀ")).toEqual(["\uA960\uD7B0\uD7CB", "한", "ᄀ"]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("returns uppercased first printable base character", () => {
    expect(safeInitial("alice")).toBe("A");
    expect(safeInitial("  иван")).toBe("И");
    expect(safeInitial("ёлка")).toBe("Ё");
  });

  it("skips leading bidi controls, ASCII controls, whitespace, and combining marks", () => {
    expect(safeInitial("\u202E\u0000\u0301\u0302  bob")).toBe("B");
    expect(safeInitial("\t\n\u200E\u0308\u0301  тест")).toBe("Т");
  });

  it("handles surrogate-pair and composite grapheme emoji cleanly without splitting clusters", () => {
    expect(safeInitial("🔥 Fire Chat")).toBe("🔥");
    expect(safeInitial("👨‍💻 Dev")).toBe("👨‍💻");
    expect(safeInitial("👩‍💻 Engineer")).toBe("👩‍💻");
    expect(safeInitial("👨‍👩‍👧‍👦 Family")).toBe("👨‍👩‍👧‍👦");
    expect(safeInitial("🇷🇺 Russia")).toBe("🇷🇺");
    expect(safeInitial("👍🏽 Done")).toBe("👍🏽");
    expect(safeInitial("FOX 🦊")).toBe("F");
    expect(safeInitial("🦊 Fox")).toBe("🦊");
  });

  it("preserves combining diacritics on NFD initials, strips lone surrogates, and bounds uppercase expansion", () => {
    expect(safeInitial("е\u0308жик")).toBe("Е\u0308");
    expect(safeInitial("\uD83DAlice")).toBe("A");
    expect(safeInitial("\uD83D")).toBe("?");
    expect(safeInitial("ßeta")).toBe("ß");
    expect(safeInitial("ﬃle")).toBe("ﬃ");
    expect(safeInitial("꧁Имя꧂")).toBe("И");
  });

  it("falls back to ? when no printable base character exists", () => {
    expect(safeInitial("")).toBe("?");
    expect(safeInitial("   \t\n  ")).toBe("?");
    expect(safeInitial("\u202E\u0000\u0301\u0302\u200D\uFE0F")).toBe("?");
  });
});

describe("Zalgo 2.0 stripZalgo & sanitizeTextWithEntities", () => {
  it("strips heavy Zalgo stacks, invisible zero-width fillers, and bidi controls without mangling valid text", () => {
    const heavy = `A${"\u0301".repeat(500)}B\u200B\u3164\u034F\u202EC`;
    expect(stripZalgo(heavy)).toBe("A\u0301\u0301BC");

    const clean = "Привет ёжик Йод и\u0306 е\u0308 👨‍👩‍👧‍👦 café e\u0301 ❤️";
    expect(stripZalgo(clean)).toBe(clean);
  });

  it("remaps UTF-16 entity offsets cleanly when Zalgo marks are stripped before/inside spans", () => {
    const prefix = `X${"\u0301".repeat(10)} `;
    const boldWord = `b${"\u0302".repeat(8)}old`;
    const raw = `${prefix}${boldWord}!`;
    const entities = [{ kind: "bold", offset: prefix.length, length: boldWord.length }];

    const res = sanitizeTextWithEntities(raw, entities);
    expect(res.text).toBe("X\u0301\u0301 b\u0302\u0302old!");
    expect(res.entities).toEqual([
      { kind: "bold", offset: "X\u0301\u0301 ".length, length: "b\u0302\u0302old".length },
    ]);
    expect(res.text.slice(res.entities[0].offset, res.entities[0].offset + res.entities[0].length)).toBe(
      "b\u0302\u0302old",
    );
  });

  it("blocks interleaved ZWJ/VS/combining-mark bypass and non-Latin BMP combining floods", () => {
    const interleaved = `A${"\u0301\u0302\u200D\uFE0F".repeat(80)}B`;
    expect(stripZalgo(interleaved)).toBe("A\u0301\u0302\u200D\uFE0FB");

    const arabicFlood = `X${"\u064e\u064f\u0650".repeat(40)}Y`;
    expect(stripZalgo(arabicFlood)).toBe("X\u064e\u064fY");
  });

  it("neutralizes cuneiform, hieroglyphs, oversized ligatures, wide dashes, tag chars, C1 controls, and Braille blank floods", () => {
    expect(sanitizeDisplayLabel("𒐫𒐫")).toBe("□□");
    expect(sanitizeDisplayLabel("𒐫".repeat(20))).toBe("□□□");
    expect(stripZalgo("﷽ﷺﷻ𒈙꧅௵௸𓀀")).toBe("□□□");
    expect(stripZalgo("⸻⸺⸻⸺")).toBe("———");
    expect(safeInitial("𒐫𒐫")).toBe("?");
    expect(safeInitial("𒐫 Иван")).toBe("И");

    const tibetanFlood = `K${"\u0F71\u0F72\u0F74\u0F80".repeat(12)}M`;
    expect(stripZalgo(tibetanFlood)).toBe("K\u0F71\u0F72M");

    const teluguFlood = `T${"\u0C3E\u0C3F\u0C40".repeat(12)}Z`;
    expect(stripZalgo(teluguFlood)).toBe("T\u0C3E\u0C3FZ");

    const tagsAndC1 = "ok\u0085\u009B\u{E0001}\u{E0041}\u{E007F}\u206F!";
    expect(stripZalgo(tagsAndC1)).toBe("ok!");

    expect(sanitizeDisplayLabel("\u2800\u2800\u2800Name")).toBe(" Name");
    expect(stripZalgo(`A${"\u2800".repeat(10)}B`)).toBe("A\u2800\u2800B");

    const raw = "𒐫𒐫 bold!";
    const entities = [{ kind: "bold", offset: "𒐫𒐫 ".length, length: 4 }];
    const res = sanitizeTextWithEntities(raw, entities);
    expect(res.text).toBe("□□ bold!");
    expect(res.entities).toEqual([{ kind: "bold", offset: "□□ ".length, length: 4 }]);
  });

  it("preserves legitimate decorative brackets and Egyptian hieroglyphs in short display names with repeat/count caps (U1)", () => {
    expect(sanitizeDisplayLabel("꧁Имя꧂")).toBe("꧁Имя꧂");
    expect(sanitizeDisplayLabel("𓂀𓆣")).toBe("𓂀𓆣");
    expect(sanitizeDisplayLabel("مصر Привет")).toBe("مصر Привет");
    expect(sanitizeDisplayLabel("꧁".repeat(12) + "Имя" + "꧂".repeat(12))).toBe("꧁꧁Имя꧂꧂");
    expect(sanitizeDisplayLabel("𓂀".repeat(10))).toBe("𓂀𓂀");
    expect(sanitizeDisplayLabel("𓂀𓆣𓂀𓆣𓂀𓆣𓂀𓆣")).toBe("𓂀𓆣𓂀𓆣𓂀𓆣");
    // Controls, bidi, Zalgo and message-level stripZalgo remain strictly enforced.
    expect(sanitizeDisplayLabel("\u202E꧁И\u0301\u0302\u0303мя꧂\u0000")).toBe("꧁И\u0301\u0302мя꧂");
    expect(stripZalgo("﷽ﷺﷻ𒈙꧅௵௸𓀀")).toBe("□□□");
  });

  it("can be toggled off globally via setUnicodeShieldEnabled(false)", () => {
    setUnicodeShieldEnabled(false);
    try {
      expect(sanitizeDisplayLabel("𒐫𒐫\nA")).toBe("𒐫𒐫 A");
      expect(stripZalgo("Z\u0301\u0302\u0303\u0304")).toBe("Z\u0301\u0302\u0303\u0304");
    } finally {
      setUnicodeShieldEnabled(true);
    }
    expect(sanitizeDisplayLabel("𒐫𒐫")).toBe("□□");
  });

  it("caps supplementary-plane combining mark floods (e.g. U+1E000 Glagolitic combining letters)", () => {
    const supMark = String.fromCodePoint(0x1e000);
    const flood = `A${supMark.repeat(8)}B`;
    const stripped = stripZalgo(flood);
    expect(stripped).toBe(`A${supMark.repeat(2)}B`);

    const entities = [{ kind: "bold", offset: flood.length - 1, length: 1 }];
    const res = sanitizeTextWithEntities(flood, entities);
    expect(res.text).toBe(`A${supMark.repeat(2)}B`);
    expect(res.entities).toEqual([{ kind: "bold", offset: res.text.length - 1, length: 1 }]);
  });

  it("preserves ZWJ emoji, RTL text, and decorative names while stripping bidi overrides and remapping entity offsets", () => {
    const label = "\u202E꧁مرحبا👩‍💻Имя꧂ 𓂀𓆣\u0007";
    expect(sanitizeDisplayLabel(label)).toBe("꧁مرحبا👩‍💻Имя꧂ 𓂀𓆣");

    const prefix = `مرحبا 👨‍👩‍👧‍👦 Z${"\u0301".repeat(6)} `;
    const word = "كلمة";
    const raw = `${prefix}${word}`;
    const res = sanitizeTextWithEntities(raw, [{ kind: "bold", offset: prefix.length, length: word.length }]);
    expect(res.text).toBe("مرحبا 👨‍👩‍👧‍👦 Z\u0301\u0301 كلمة");
    expect(res.text.slice(res.entities[0].offset, res.entities[0].offset + res.entities[0].length)).toBe(word);
  });
});
