import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RichText from "../RichText.svelte";
import { closeCurrencyPopover, currencyPopover } from "../currencyPopoverState.svelte";
import { settings } from "../settings.svelte";

describe("RichText currency extraction across formatted spans", () => {
  beforeEach(() => {
    settings.currencyLensEnabled = true;
    closeCurrencyPopover();
  });

  afterEach(() => {
    cleanup();
    closeCurrencyPopover();
  });

  it("extracts partial bold **1**500 ₽ as one 1500 RUB chip", async () => {
    const text = "1500 ₽";
    const { container } = render(RichText, {
      props: {
        text,
        entities: [{ kind: "bold", offset: 0, length: 1 }],
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });

    const chips = container.querySelectorAll<HTMLButtonElement>("button.currency-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toBe("1500 ₽");
    expect(chips[0].querySelector(".bold")?.textContent).toBe("1");

    await fireEvent.click(chips[0]);
    expect(currencyPopover.open).toBe(true);
    expect(currencyPopover.matches[0]?.amount).toBe(1500);
    expect(currencyPopover.matches[0]?.code).toBe("RUB");
  });

  it("extracts fully bold **$12.50** as one 12.5 USD chip", async () => {
    const text = "$12.50";
    const { container } = render(RichText, {
      props: {
        text,
        entities: [{ kind: "bold", offset: 0, length: text.length }],
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });

    const chips = container.querySelectorAll<HTMLButtonElement>("button.currency-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toBe("$12.50");

    await fireEvent.click(chips[0]);
    expect(currencyPopover.matches[0]?.amount).toBe(12.5);
    expect(currencyPopover.matches[0]?.code).toBe("USD");
  });

  it("ignores currency split by spoiler or inside inline code", () => {
    const spoilerRes = render(RichText, {
      props: {
        text: "1500 ₽",
        entities: [{ kind: "spoiler", offset: 0, length: 1 }],
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });
    expect(spoilerRes.container.querySelectorAll("button.currency-chip")).toHaveLength(0);

    const codeRes = render(RichText, {
      props: {
        text: "$100",
        entities: [{ kind: "code", offset: 0, length: 4 }],
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });
    expect(codeRes.container.querySelectorAll("button.currency-chip")).toHaveLength(0);
  });
});
