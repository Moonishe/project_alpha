import { describe, expect, it } from "vitest";
import { evaluateArithmetic, extractTrailingInlineMath } from "../inlineMath";

describe("inlineMath", () => {
  it("evaluates arithmetic expressions safely with operator precedence and functions", () => {
    expect(evaluateArithmetic("2 + 2 * 3")).toBe("8");
    expect(evaluateArithmetic("(2 + 2) * 3")).toBe("12");
    expect(evaluateArithmetic("0.1 + 0.2")).toBe("0.3");
    expect(evaluateArithmetic("sqrt(144) + 2^3")).toBe("20");
    expect(evaluateArithmetic("-2^2")).toBe("-4");
    expect(evaluateArithmetic("(((((1 + 1)))))")).toBe("2");
    expect(evaluateArithmetic("10 / 0")).toBeNull();
    expect(evaluateArithmetic("sqrt(-1)")).toBeNull();
    expect(evaluateArithmetic("42")).toBeNull();
  });

  it("extracts trailing expr= in composer text cleanly", () => {
    expect(extractTrailingInlineMath("Итого: 1200*0.15=")).toEqual({
      start: "Итого: ".length,
      end: "Итого: 1200*0.15=".length,
      expr: "1200*0.15",
      value: "180",
    });
    expect(extractTrailingInlineMath("2+2=")).toEqual({
      start: 0,
      end: 4,
      expr: "2+2",
      value: "4",
    });
    expect(extractTrailingInlineMath("Total 1200*0.15=")).toEqual({
      start: "Total ".length,
      end: "Total 1200*0.15=".length,
      expr: "1200*0.15",
      value: "180",
    });
    expect(extractTrailingInlineMath("v1.2.3 2+2=")).toEqual({
      start: "v1.2.3 ".length,
      end: "v1.2.3 2+2=".length,
      expr: "2+2",
      value: "4",
    });
    expect(extractTrailingInlineMath("x=")).toBeNull();
  });
});
