import { describe, expect, it } from "vitest";
import { tokenizeCodeBlock } from "../codeHighlight";
import { stripZalgo } from "../textSanitize";

describe("codeHighlight & stripZalgo", () => {
  it("tokenizes keywords, strings, numbers, comments, and function calls", () => {
    const sample = `// greet\nconst count = 42;\nfunction hi() { return "ok"; }`;
    const tokens = tokenizeCodeBlock(sample);
    expect(tokens.some((t) => t.kind === "cmt" && t.text === "// greet")).toBe(true);
    expect(tokens.some((t) => t.kind === "kw" && t.text === "const")).toBe(true);
    expect(tokens.some((t) => t.kind === "num" && t.text === "42")).toBe(true);
    expect(tokens.some((t) => t.kind === "fn" && t.text === "hi")).toBe(true);
    expect(tokens.some((t) => t.kind === "str" && t.text === '"ok"')).toBe(true);
    expect(tokens.map((t) => t.text).join("")).toBe(sample);
  });

  it("bypasses regex tokenization above 16 KB to stay fast", () => {
    const big = "const x = 1;\n".repeat(2000);
    const tokens = tokenizeCodeBlock(big);
    expect(tokens).toEqual([{ kind: "plain", text: big }]);
  });

  it("reuses cached immutable tokens without allocating a copy on cache hits", () => {
    const first = tokenizeCodeBlock("const cached = 1", "js");
    const second = tokenizeCodeBlock("const cached = 1", "js");
    expect(second).toBe(first);
  });

  it("strips excessive Zalgo combining marks while preserving normal accents and variation selectors", () => {
    const zalgo = "H\u0301\u0302\u0303\u0304\u0305e";
    expect(stripZalgo(zalgo)).toBe("H\u0301\u0302e");
    expect(stripZalgo("Ёжик и красное ❤️")).toBe("Ёжик и красное ❤️");
  });
});
