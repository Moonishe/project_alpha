import { describe, expect, it, vi } from "vitest";
import {
  CUSTOM_NEURAL_PRESET_ID,
  HELLAS_LOWER_GLYPHS,
  HELLAS_NEURAL_PRESET_ID,
  HELLAS_UPPER_GLYPHS,
  NEURAL_PRESETS,
  applyNeuralPreset,
  glowPalette,
  groupTokensIntoWords,
  hellasGlyphFor,
  hellasMorphProgress,
  isHellasScramble,
  isTransliterableLetter,
  tokenizeNeuralText,
} from "./neuralTyping";
import type { NeuralTypingSettings } from "./settings.svelte";

describe("tokenizeNeuralText", () => {
  it("keeps grapheme tokens intact when Intl.Segmenter is unavailable", async () => {
    vi.resetModules();
    vi.stubGlobal("Intl", { Segmenter: undefined });
    try {
      const { tokenizeNeuralText: fallbackTokenize } = await import("./neuralTyping");
      expect(fallbackTokenize("е\u0308👩‍💻🇷🇺👍🏽", false)).toEqual(["е\u0308", "👩‍💻", "🇷🇺", "👍🏽"]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("returns empty array for empty input", () => {
    expect(tokenizeNeuralText("", false)).toEqual([]);
    expect(tokenizeNeuralText("", true)).toEqual([]);
  });

  it("splits Russian text, spaces, newlines, and grapheme emojis in char mode", () => {
    const tokens = tokenizeNeuralText("Привет,\nмир 👨‍👩‍👧‍👦✨", false);
    expect(tokens).toEqual([
      "П",
      "р",
      "и",
      "в",
      "е",
      "т",
      ",",
      "\n",
      "м",
      "и",
      "р",
      " ",
      "👨‍👩‍👧‍👦",
      "✨",
    ]);
  });

  it("keeps words with trailing whitespace in byWords mode", () => {
    expect(tokenizeNeuralText("Привет!\nЭто  тест ✨", true)).toEqual([
      "Привет!\n",
      "Это  ",
      "тест ",
      "✨",
    ]);
  });
});

describe("groupTokensIntoWords", () => {
  it("returns empty array for empty input", () => {
    expect(groupTokensIntoWords([])).toEqual([]);
  });

  it("groups consecutive non-whitespace graphemes into unbreakable word runs while preserving original indices", () => {
    const tokens = tokenizeNeuralText("магнитный курсор", false);
    const groups = groupTokensIntoWords(tokens);

    expect(groups).toHaveLength(3);
    expect(groups[0]).toEqual({
      kind: "word",
      items: [
        { tok: "м", index: 0 },
        { tok: "а", index: 1 },
        { tok: "г", index: 2 },
        { tok: "н", index: 3 },
        { tok: "и", index: 4 },
        { tok: "т", index: 5 },
        { tok: "н", index: 6 },
        { tok: "ы", index: 7 },
        { tok: "й", index: 8 },
      ],
    });
    expect(groups[1]).toEqual({
      kind: "space",
      items: [{ tok: " ", index: 9 }],
    });
    expect(groups[2]).toEqual({
      kind: "word",
      items: [
        { tok: "к", index: 10 },
        { tok: "у", index: 11 },
        { tok: "р", index: 12 },
        { tok: "с", index: 13 },
        { tok: "о", index: 14 },
        { tok: "р", index: 15 },
      ],
    });
  });

  it("groups consecutive whitespace and newline tokens separately from words", () => {
    const tokens = tokenizeNeuralText("  первый\n\t второй  ", false);
    const groups = groupTokensIntoWords(tokens);

    expect(groups.map((g) => [g.kind, g.items.map((x) => x.tok).join("")])).toEqual([
      ["space", "  "],
      ["word", "первый"],
      ["space", "\n\t "],
      ["word", "второй"],
      ["space", "  "],
    ]);
    expect(groups.flatMap((g) => g.items.map((x) => x.index))).toEqual(
      tokens.map((_, i) => i),
    );
  });

  it("handles emojis attached to words and standalone emojis", () => {
    const tokens = tokenizeNeuralText("огонь🔥 и ✨!", false);
    const groups = groupTokensIntoWords(tokens);

    expect(groups.map((g) => [g.kind, g.items.map((x) => x.tok).join("")])).toEqual([
      ["word", "огонь🔥"],
      ["space", " "],
      ["word", "и"],
      ["space", " "],
      ["word", "✨!"],
    ]);
  });
});

describe("Hellas Ancient Greek neural typing preset", () => {
  const baseCfg: NeuralTypingSettings = {
    enabled: true,
    animateIncoming: true,
    animateOutgoing: true,
    onlyPrivate: false,
    maxActive: 4,
    preset: 0,
    cps: 52,
    maxSec: 4.5,
    glyphMs: 28,
    blurLevel: 5,
    moveDir: "up",
    movePx: 8,
    spring: 0.72,
    scaleFrom: 0.92,
    rotateDeg: 0,
    scramble: false,
    scrambleScript: "cyber",
    glow: 0.78,
    glowColor: "iridescent",
    byWords: false,
    cursorStyle: "orb",
    cursorBlink: true,
    jitter: 0.15,
    punctPause: true,
    growBubble: true,
  };

  it("places Эллада (id 11) right before Свой (id 10) and resets scrambleScript when switching away", () => {
    expect(CUSTOM_NEURAL_PRESET_ID).toBe(10);
    expect(HELLAS_NEURAL_PRESET_ID).toBe(11);
    const hellasIdx = NEURAL_PRESETS.findIndex((p) => p.id === HELLAS_NEURAL_PRESET_ID);
    const customIdx = NEURAL_PRESETS.findIndex((p) => p.id === CUSTOM_NEURAL_PRESET_ID);
    expect(hellasIdx).toBeGreaterThan(-1);
    expect(customIdx).toBe(hellasIdx + 1);
    expect(NEURAL_PRESETS[hellasIdx]?.name).toBe("Эллада");

    const hellas = applyNeuralPreset(HELLAS_NEURAL_PRESET_ID, baseCfg);
    expect(hellas.preset).toBe(11);
    expect(hellas.scramble).toBe(true);
    expect(hellas.scrambleScript).toBe("hellas");
    expect(hellas.glowColor).toBe("marble");
    expect(isHellasScramble(hellas)).toBe(true);

    const cipher = applyNeuralPreset(7, hellas);
    expect(cipher.scramble).toBe(true);
    expect(cipher.scrambleScript).toBe("cyber");
    expect(isHellasScramble(cipher)).toBe(false);

    const neural = applyNeuralPreset(0, hellas);
    expect(neural.scramble).toBe(false);
    expect(neural.scrambleScript).toBe("cyber");
    expect(isHellasScramble(neural)).toBe(false);
  });

  it("maps only letters into case-matched Ancient Greek glyphs while preserving digits, punctuation, and emoji", () => {
    expect(isTransliterableLetter("П")).toBe(true);
    expect(isTransliterableLetter("a")).toBe(true);
    expect(isTransliterableLetter(" ")).toBe(false);
    expect(isTransliterableLetter("7")).toBe(false);
    expect(isTransliterableLetter("!")).toBe(false);
    expect(isTransliterableLetter("✨")).toBe(false);
    expect(isTransliterableLetter("👨‍👩‍👧‍👦")).toBe(false);

    const upper = hellasGlyphFor("П", 0, 0);
    const lower = hellasGlyphFor("р", 1, 0);
    expect(HELLAS_UPPER_GLYPHS).toContain(upper);
    expect(HELLAS_LOWER_GLYPHS).toContain(lower);

    expect(hellasGlyphFor("42", 2, 0)).toBe("42");
    expect(hellasGlyphFor("!", 3, 0)).toBe("!");
    expect(hellasGlyphFor("✨", 4, 0)).toBe("✨");

    // Word mode maps each letter individually and keeps trailing punctuation & ZWJ emojis intact.
    const wordMapped = hellasGlyphFor("Мир!", 0, 1);
    expect(Array.from(wordMapped)).toHaveLength(4);
    expect(HELLAS_UPPER_GLYPHS).toContain(wordMapped[0]!);
    expect(HELLAS_LOWER_GLYPHS).toContain(wordMapped[1]!);
    expect(HELLAS_LOWER_GLYPHS).toContain(wordMapped[2]!);
    expect(wordMapped.endsWith("!")).toBe(true);

    expect(isTransliterableLetter("Привет🔥!")).toBe(true);
    const emojiWord = hellasGlyphFor("Привет🔥!", 0, 1);
    expect(emojiWord.endsWith("🔥!")).toBe(true);
    const emojiWordPrefix = Array.from(emojiWord.slice(0, -("🔥!".length)));
    expect(emojiWordPrefix).toHaveLength(6);
    expect(HELLAS_UPPER_GLYPHS).toContain(emojiWordPrefix[0]!);
    for (const ch of emojiWordPrefix.slice(1)) {
      expect(HELLAS_LOWER_GLYPHS).toContain(ch);
    }

    expect(isTransliterableLetter("Олимп👨‍👩‍👧‍👦")).toBe(true);
    const zwjWord = hellasGlyphFor("Олимп👨‍👩‍👧‍👦", 2, 0);
    expect(zwjWord.endsWith("👨‍👩‍👧‍👦")).toBe(true);
    expect(zwjWord).not.toBe("Олимп👨‍👩‍👧‍👦");
  });

  it("progresses smoothly from greek hold through monotonic morph to done and provides marble glow palette", () => {
    const start = hellasMorphProgress(0, 260, 260);
    const midHold = hellasMorphProgress(180, 260, 260);
    const earlyMorph = hellasMorphProgress(320, 260, 260);
    const midMorph = hellasMorphProgress(390, 260, 260);
    const lateMorph = hellasMorphProgress(470, 260, 260);
    const done = hellasMorphProgress(520, 260, 260);

    expect(start).toEqual({ stage: "greek", progress: 0, glyphStep: 0 });
    expect(midHold.stage).toBe("greek");
    expect(midHold.progress).toBe(0);
    expect(midHold.glyphStep).toBe(1);

    expect(earlyMorph.stage).toBe("morph");
    expect(midMorph.stage).toBe("morph");
    expect(lateMorph.stage).toBe("morph");
    expect(earlyMorph.progress).toBeGreaterThan(0);
    expect(midMorph.progress).toBeGreaterThan(earlyMorph.progress);
    expect(lateMorph.progress).toBeGreaterThan(midMorph.progress);
    expect(lateMorph.progress).toBeLessThan(1);
    // Greek glyph step locks during cross-dissolve so the fading letter never flickers.
    expect(earlyMorph.glyphStep).toBe(midMorph.glyphStep);
    expect(midMorph.glyphStep).toBe(lateMorph.glyphStep);

    expect(done).toEqual({ stage: "done", progress: 1, glyphStep: 0 });

    const marble = glowPalette("marble");
    expect(marble.primary).toContain("rgb(");
    expect(marble.secondary).toContain("rgb(");
  });
});
