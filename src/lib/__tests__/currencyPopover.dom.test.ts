import { cleanup, render, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrencyMatch, CurrencyRatesSnapshot } from "../currencyLens";

const mockGetCurrencyRates = vi.fn<(force?: boolean) => Promise<CurrencyRatesSnapshot>>();

vi.mock("../currencyLens", async () => {
  const actual = await vi.importActual<typeof import("../currencyLens")>("../currencyLens");
  return {
    ...actual,
    getCurrencyRates: (...args: Parameters<typeof actual.getCurrencyRates>) =>
      mockGetCurrencyRates(...args),
  };
});

import CurrencyPopover from "../CurrencyPopover.svelte";
import { closeCurrencyPopover, openCurrencyPopover } from "../currencyPopoverState.svelte";
import { settings } from "../settings.svelte";

function makeMatch(raw: string, amount: number, code: string): CurrencyMatch {
  return { start: 0, end: raw.length, raw, amount, code };
}

describe("CurrencyPopover summary totals", () => {
  beforeEach(() => {
    settings.currencyLensTarget = "RUB";
    closeCurrencyPopover();
    mockGetCurrencyRates.mockReset();
  });

  afterEach(() => {
    cleanup();
    closeCurrencyPopover();
  });

  it("does not offer an old conversion for copying while a reopened popover waits for rates", async () => {
    const snapshot = { base: "USD", updatedAt: 1, rates: { USD: 1, RUB: 100 }, source: "live" };
    let finish!: (value: CurrencyRatesSnapshot) => void;
    mockGetCurrencyRates.mockResolvedValueOnce(snapshot)
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const anchor = new DOMRect(10, 10, 0, 0);
    openCurrencyPopover([makeMatch("$10", 10, "USD")], anchor);
    const view = render(CurrencyPopover);
    await view.findByText("1 000 ₽");
    closeCurrencyPopover();
    await tick();
    openCurrencyPopover([makeMatch("$2", 2, "USD")], anchor);
    await tick();
    const copy = view.getByRole("button", { name: "Копировать" }) as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
    expect(view.queryByText("200 ₽")).toBeNull();
    finish({ ...snapshot, rates: { USD: 1, RUB: 90 } });
    await view.findByText("180 ₽");
    expect(copy.disabled).toBe(false);
  });

  it("marks partial total when some currencies lack a rate instead of showing it as full Итого", async () => {
    mockGetCurrencyRates.mockResolvedValue({
      base: "USD",
      updatedAt: 1,
      rates: { USD: 1, RUB: 100 },
      source: "live",
    });

    openCurrencyPopover(
      [makeMatch("$10", 10, "USD"), makeMatch("3 TON", 3, "TON")],
      new DOMRect(10, 10, 0, 0),
      -1,
    );

    const { container, getByRole, queryByText, getByText } = render(CurrencyPopover);

    await waitFor(() => {
      expect(getByText("Частично (1 из 2)")).toBeTruthy();
    });

    expect(queryByText("Итого")).toBeNull();
    const items = [...container.querySelectorAll(".cl-item")].map((el) => el.textContent);
    expect(items.some((t) => t?.includes("3 TON") && t.includes("—"))).toBe(true);

    const copyBtn = getByRole("button", { name: "Копировать" }) as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(false);
  });

  it("shows 'Курс недоступен' and disables Copy when no summary currencies can be converted", async () => {
    mockGetCurrencyRates.mockResolvedValue({
      base: "USD",
      updatedAt: 1,
      rates: { USD: 1, RUB: 100 },
      source: "live",
    });

    openCurrencyPopover(
      [makeMatch("3 TON", 3, "TON"), makeMatch("2 BTC", 2, "BTC")],
      new DOMRect(10, 10, 0, 0),
      -1,
    );

    const { getByRole, getByText } = render(CurrencyPopover);

    await waitFor(() => {
      expect(getByText("Курс недоступен")).toBeTruthy();
    });

    const copyBtn = getByRole("button", { name: "Копировать" }) as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(true);
  });

  it("shows full 'Итого' when all summary currencies have rates", async () => {
    mockGetCurrencyRates.mockResolvedValue({
      base: "USD",
      updatedAt: 1,
      rates: { USD: 1, RUB: 100, TON: 0.2 },
      source: "live",
    });

    openCurrencyPopover(
      [makeMatch("$10", 10, "USD"), makeMatch("3 TON", 3, "TON")],
      new DOMRect(10, 10, 0, 0),
      -1,
    );

    const { getByText, queryByText } = render(CurrencyPopover);

    await waitFor(() => {
      expect(getByText("Итого")).toBeTruthy();
    });
    expect(queryByText(/Частично/)).toBeNull();
  });

  it("converts single match when activeIndex is -1 and enables Copy", async () => {
    mockGetCurrencyRates.mockResolvedValue({
      base: "USD",
      updatedAt: 1,
      rates: { USD: 1, RUB: 100 },
      source: "live",
    });

    openCurrencyPopover(
      [makeMatch("$10", 10, "USD")],
      new DOMRect(10, 10, 0, 0),
      -1,
    );

    const { getByRole, getByText, queryByText } = render(CurrencyPopover);

    await waitFor(() => {
      expect(getByText("1 000 ₽")).toBeTruthy();
    });
    expect(queryByText("Курс недоступен")).toBeNull();

    const copyBtn = getByRole("button", { name: "Копировать" }) as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(false);
  });
});
