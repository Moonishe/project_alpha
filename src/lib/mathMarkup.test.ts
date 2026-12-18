import { describe, expect, it } from "vitest";
import { extractMath, texToMathML } from "./mathMarkup";

describe("native MathML subset", () => {
  it("renders fractions, roots, scripts and Greek without external resources", () => {
    const result = texToMathML(String.raw`\frac{\alpha_1^2}{\sqrt{x+1}} + \sum_{i=0}^{n} i`)!;
    expect(result).toContain("<mfrac>");
    expect(result).toContain("<msubsup>");
    expect(result).toContain("<msqrt>");
    expect(result).toContain("α");
    expect(result).toContain("∑");
  });
  it("renders matrices and roots with a degree", () => {
    const result = texToMathML(String.raw`\begin{pmatrix}1 & 2 \\ 3 & \sqrt[3]{x}\end{pmatrix}`, true)!;
    expect(result).toContain('display="block"');
    expect(result.match(/<mtr>/g)).toHaveLength(2);
    expect(result.match(/<mtd>/g)).toHaveLength(4);
    expect(result).toContain("<mroot>");
  });
  it.each([String.raw`\href{javascript:bad}{x}`, String.raw`\unknown{x}`, String.raw`\frac{x}`, "x^{2", "x_1_2", "}", "\\left\\" ])("falls back atomically on invalid input %s", (source) => {
    expect(texToMathML(source)).toBeNull();
    expect(extractMath(`$${source}$`).every((s) => !s.mathml)).toBe(true);
  });
  it("escapes untrusted text, including text inside macros", () => {
    const result = texToMathML(String.raw`\text{<img src=x onerror='evil'>} & x`)!;
    expect(result).toContain("&lt;img");
    expect(result).not.toContain("<img");
    expect(result).not.toContain("href=");
  });
  it("limits source, nesting, node and rendering work", () => {
    expect(texToMathML("x".repeat(2049))).toBeNull();
    expect(texToMathML("{".repeat(40) + "x" + "}".repeat(40))).toBeNull();
    expect(texToMathML("x".repeat(600))).toBeNull();
    expect(extractMath("a".repeat(33000) + "$x$")).toHaveLength(1);
    expect(extractMath("$x$ ".repeat(40)).filter((s) => s.mathml)).toHaveLength(32);
    expect(texToMathML(String.raw`\sqrt`.repeat(100) + "x")).toBeNull();
  });
});

describe("dollar delimiters", () => {
  it("keeps source text around inline and display math", () => {
    const segments = extractMath("Before $x^2$ then $$\\frac{a}{b}$$ after");
    expect(segments.map((s) => s.text).join("")).toBe("Before $x^2$ then $$\\frac{a}{b}$$ after");
    expect(segments.filter((s) => s.mathml).map((s) => s.display)).toEqual([false, true]);
  });
  it("accepts whitespace around display formulas and preserves escaped matrix ampersands", () => {
    const display = "$$\nE = mc^2\n$$";
    expect(extractMath(display).some((segment) => segment.mathml && segment.display)).toBe(true);
    const matrix = texToMathML(String.raw`\begin{matrix}a\&b & c\end{matrix}`)!;
    expect(matrix).toContain("<mo>&amp;</mo>");
    expect(matrix.match(/<mtd>/g)).toHaveLength(2);
  });
  it.each([String.raw`\$x$`, "`$x$`", "```tex\n$x$\n```", "$100", "$5 and $10", "$ x$", "$x $", "$x\ny$"])("preserves prose and code %s", (source) => {
    expect(extractMath(source).every((s) => !s.mathml)).toBe(true);
    expect(extractMath(source).map((s) => s.text).join("")).toBe(source);
  });
});
