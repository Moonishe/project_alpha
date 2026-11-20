import { describe, expect, it } from "vitest";
import { contrastRatio, resolveColor, ruleBodies, ruleBody } from "./styleCheck";

// A component may declare the same selector in several rules (a base rule
// and a later token override); ruleBodies must see every one of them, while
// selectors that merely start with the same text (.out.tail, .out .reaction)
// or only appear mid-list must not match.
const css = [
  ".out { align-self: flex-end; }",
  "/* later override */",
  ".out { --link: #a9d4ff; }",
  ".out.tail { border-radius: 6px; }",
  ".out .reaction { background: none; }",
  ".out, .other { color: red; }",
].join("\n");

describe("ruleBodies", () => {
  it("collects every rule whose selector list starts with the selector", () => {
    expect(ruleBodies(css, ".out")).toEqual([
      " align-self: flex-end; ",
      " --link: #a9d4ff; ",
      " color: red; ",
    ]);
  });

  it("returns an empty list when no rule matches", () => {
    expect(ruleBodies(css, ".missing")).toEqual([]);
  });

  it("keeps ruleBody on the first match", () => {
    expect(ruleBody(css, ".out")).toBe(" align-self: flex-end; ");
    expect(() => ruleBody(css, ".missing")).toThrow('no rule for ".missing"');
  });
});

describe("contrastRatio shorthand", () => {
  it("expands #rgb like the browser does", () => {
    expect(contrastRatio("#fff", "#ffffff")).toBe(1);
    expect(contrastRatio("#fff", "#000")).toBe(21);
  });
});

// Shipped rules write `var(--bubble-out, #2b5278)`; the resolver must see the
// token (or the literal fallback) so surface tests measure a real color
// instead of erroring on the unparsed var().
describe("resolveColor fallback", () => {
  it("prefers the token over the fallback when the token exists", () => {
    const tokens = new Map([["bubble-out", "#2b5278"]]);
    expect(resolveColor("var(--bubble-out, #123456)", tokens)).toBe("#2b5278");
  });

  it("uses the literal fallback when the token is absent", () => {
    expect(resolveColor("var(--missing, #123456)", new Map())).toBe("#123456");
  });
});
