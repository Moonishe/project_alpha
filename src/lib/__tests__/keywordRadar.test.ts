import { describe, expect, it } from "vitest";
import {
  compileKeywordRadar,
  getCompiledKeywordRadar,
  matchKeywordRadar,
  normalizeRadarText,
} from "../keywordRadar";

describe("keywordRadar", () => {
  it("normalizes homoglyphs, leetspeak, combining marks, and NFKD variants without breaking mentions or trailing exclamation", () => {
    expect(normalizeRadarText("ПрИв3т д3дл@йн")).toBe("пpиbet дeдлaйh");
    expect(normalizeRadarText("@alex_dev кот!")).toBe("@alex_dev kot!");
    expect(normalizeRadarText("секрет")).toBe(normalizeRadarText("cекрeт"));
    expect(normalizeRadarText("мой")).not.toBe(normalizeRadarText("мои"));
    expect(normalizeRadarText("100$")).toBe("ioo$");
    expect(normalizeRadarText("bos$")).toBe("boss");
    expect(normalizeRadarText("c4$h")).toBe("cash");
  });

  it("matches Russian case inflections, multi-word phrases, @username mentions, and rejects unrelated short overlaps", () => {
    const compiled = compileKeywordRadar("архитектура, дедлайн, кот, срочный релиз", "Алексей", "alex_dev");
    expect(matchKeywordRadar("Обсудили архитектуру проекта", compiled)).toBe("архитектура");
    expect(matchKeywordRadar("Поменяли д3дл@йны вчера", compiled)).toBe("дедлайн");
    expect(matchKeywordRadar("Завтра будет срочный релиз сборки", compiled)).toBe("срочный релиз");
    expect(matchKeywordRadar("Привет @alex_dev!", compiled)).toBe("alex_dev");

    // Short rule <=4 chars requires exact match (even with trailing '!')
    expect(matchKeywordRadar("который час", compiled)).toBeNull();
    expect(matchKeywordRadar("где кот!", compiled)).toBe("кот");

    // Russian й vs и must not collide
    const moiCompiled = compileKeywordRadar("мой");
    expect(matchKeywordRadar("мои дела", moiCompiled)).toBeNull();
    expect(matchKeywordRadar("мой дом", moiCompiled)).toBe("мой");
  });

  it("reuses memoized compiled object when inputs do not change", () => {
    const a = getCompiledKeywordRadar("срочно, релиз", "Иван", "ivan");
    const b = getCompiledKeywordRadar("срочно, релиз", "Иван", "ivan");
    const c = getCompiledKeywordRadar("другое", "Иван", "ivan");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
