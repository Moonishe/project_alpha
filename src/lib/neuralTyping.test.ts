import { describe, expect, it } from "vitest";
import { groupTokensIntoWords, tokenizeNeuralText } from "./neuralTyping";

describe("tokenizeNeuralText", () => {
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
