import { describe, expect, it } from "vitest";

import { flushSync } from "svelte";
import { render } from "@testing-library/svelte";
import Progress from "./Progress.svelte";

function progressbar(container: HTMLElement): HTMLElement {
  const bar = container.querySelector<HTMLElement>("[role=progressbar]");
  if (!bar) throw new Error("progressbar is not rendered");
  return bar;
}

describe("Progress with unusable byte counts", () => {
  it("shows an indefinite ring instead of NaN% and clamps negative progress to 0%", async () => {
    const view = render(Progress, { props: { done: Number.NaN, total: 10 } });
    flushSync();

    let bar = progressbar(view.container);
    expect(bar.textContent).not.toContain("NaN");
    expect(bar.textContent).not.toMatch(/%/);
    // No percentage means no ARIA value: an empty string or "NaN" here would
    // make screen readers announce a bogus completion figure.
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    expect(bar.querySelector("svg")!.classList.contains("spin")).toBe(true);

    await view.rerender({ done: -5, total: 10 });
    flushSync();

    bar = progressbar(view.container);
    expect(bar.textContent?.trim()).toBe("0%");
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
    expect(bar.querySelector("svg")!.classList.contains("spin")).toBe(false);
  });
});