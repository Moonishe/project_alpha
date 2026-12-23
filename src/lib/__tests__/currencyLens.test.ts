import { describe, expect, it } from "vitest";
import {
  convertAmount,
  extractCurrencyMatches,
  FALLBACK_RATES,
  formatMoney,
  hasCurrencyHint,
} from "../currencyLens";

describe("currencyLens", () => {
  it("extracts prefix symbols, suffix codes, Russian words, and multipliers", () => {
    const text = "Цены: $12.50, 1 200 ₽, €49,99, 2.5к руб., 10 TON и 0.05 BTC.";
    expect(hasCurrencyHint(text)).toBe(true);
    const matches = extractCurrencyMatches(text);
    expect(matches.map((m) => [m.code, m.amount])).toEqual([
      ["USD", 12.5],
      ["RUB", 1200],
      ["EUR", 49.99],
      ["RUB", 2500],
      ["TON", 10],
      ["BTC", 0.05],
    ]);
  });

  it("keeps small decimal-comma fractions distinct from thousands", () => {
    const amounts = extractCurrencyMatches("0,001 BTC; €0,125; 1,250 USD; $1,250.50");
    expect(amounts.map((m) => m.amount)).toEqual([0.001, 0.125, 1250, 1250.5]);
  });

  it("keeps all digits of a long decimal comma in prefix amounts", () => {
    expect(extractCurrencyMatches("€0,01234").map((m) => m.amount)).toEqual([0.01234]);
  });

  it("parses and displays satoshi amounts without treating the fractional tail as whole BTC", () => {
    const fractions = extractCurrencyMatches("0,00000001 BTC и 0.00000002 BTC");
    expect(fractions.map((m) => m.amount)).toEqual([1e-8, 2e-8]);
    expect(formatMoney(1e-8, "BTC")).toBe("0,00000001 BTC");
  });

  it("never turns the tail of an unsupported decimal into a standalone amount", () => {
    expect(extractCurrencyMatches("0,000000001 BTC")).toEqual([]);
  });

  it("treats a conversion that overflows as unavailable", () => {
    expect(convertAmount(10, "BTC", "USD", { USD: 1, BTC: 1e-308 })).toBeNull();
  });

  it("does not swallow a multiplier letter from the next word", () => {
    const amounts = extractCurrencyMatches("$10 monthly, €20 каждому, $5k, $3 млн");
    expect(amounts.map((m) => m.raw)).toEqual(["$10", "€20", "$5k", "$3 млн"]);
  });

  it("detects the Russian ruble abbreviation even when it is the only hint", () => {
    expect(extractCurrencyMatches("Цена 100 р.")).toEqual([
      { raw: "100 р.", start: 5, end: 11, code: "RUB", amount: 100 },
    ]);
  });

  it("ignores dates, times, version strings, and numbers inside URLs/words", () => {
    const text = "Версия 1.2.3 от 12/05 в 14:30, ссылка https://example.com/v2/100usd?a=1";
    expect(extractCurrencyMatches(text)).toEqual([]);
  });

  it("converts between currencies via USD base and formats nicely", () => {
    const rub = convertAmount(10, "USD", "RUB", FALLBACK_RATES);
    expect(rub).toBeCloseTo(920, 4);
    expect(formatMoney(rub!, "RUB")).toContain("₽");

    const usdFromEur = convertAmount(92, "EUR", "USD", FALLBACK_RATES);
    expect(usdFromEur).toBeCloseTo(100, 4);
    expect(formatMoney(usdFromEur!, "USD")).toContain("$");
  });

  it("preserves unary minus on negative amounts without breaking ranges", () => {
    const matches = extractCurrencyMatches("-$50, $-25, -50$, −1 200,50 ₽, -50 TON");
    expect(matches.map((m) => [m.raw, m.code, m.amount])).toEqual([
      ["-$50", "USD", -50],
      ["$-25", "USD", -25],
      ["-50$", "USD", -50],
      ["−1 200,50 ₽", "RUB", -1200.5],
      ["-50 TON", "TON", -50],
    ]);
    expect(formatMoney(-50, "TON")).toContain("50");
    expect(formatMoney(-50, "TON")).toMatch(/^-|−/);

    // Hyphenated word and range must not become negative.
    const range = extractCurrencyMatches("10-20$ и price-50$");
    expect(range.every((m) => m.amount > 0)).toBe(true);
  });
});
