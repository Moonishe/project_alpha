import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { createRawSnippet, tick } from "svelte";
import SettingsAccordionCard from "../SettingsAccordionCard.svelte";
import Confirm from "../Confirm.svelte";
import ChatTimelineScrubber from "../ChatTimelineScrubber.svelte";
import { applyTheme } from "../theme";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeSwitch;
});

const dummyChild = createRawSnippet(() => ({
  render: () => `<div class="acc-body-probe">Inside Accordion</div>`,
}));

describe("Global bug-audit regressions", () => {
  it("SettingsAccordionCard collapses and re-expands reliably via trigger and header clicks", async () => {
    let open = true;
    const ontoggle = vi.fn(() => {
      open = !open;
    });
    const { container, rerender } = render(SettingsAccordionCard, {
      id: "test-glass",
      searchKey: "appearance-glass",
      title: "Стекло, палитра и атмосфера",
      subtitle: "Описание",
      icon: "palette",
      open,
      ontoggle,
      children: dummyChild,
    });

    const head = container.querySelector<HTMLElement>(".acc-head")!;
    const trigger = container.querySelector<HTMLButtonElement>(".acc-trigger")!;
    expect(head.getAttribute("data-skip-hold-desc")).toBe("true");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // Collapse by clicking trigger
    await fireEvent.click(trigger);
    expect(ontoggle).toHaveBeenCalledTimes(1);
    await rerender({ open: false });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".acc-collapse")?.classList.contains("open")).toBe(false);

    // Re-expand by clicking the header container (e.g. near chevron / subtitle)
    await fireEvent.click(head);
    expect(ontoggle).toHaveBeenCalledTimes(2);
    await rerender({ open: true });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".acc-collapse")?.classList.contains("open")).toBe(true);
  });

  it("Confirm renders separate «Удалить у себя» and «Удалить у всех» buttons and fires each cleanly", async () => {
    const onAll = vi.fn();
    const onSelf = vi.fn();
    const onCancel = vi.fn();
    const { getByText } = render(Confirm, {
      title: "Удалить чат",
      text: "Удалить чат только у себя или у обоих собеседников?",
      confirmLabel: "Удалить у всех",
      secondaryConfirmLabel: "Удалить у себя",
      onconfirm: onAll,
      onsecondaryconfirm: onSelf,
      oncancel: onCancel,
    });

    await fireEvent.click(getByText("Удалить у себя"));
    expect(onSelf).toHaveBeenCalledTimes(1);
    expect(onAll).not.toHaveBeenCalled();

    await fireEvent.click(getByText("Удалить у всех"));
    expect(onAll).toHaveBeenCalledTimes(1);
  });

  it("ChatTimelineScrubber does not render a duplicate bottom arrow button", () => {
    const { container } = render(ChatTimelineScrubber, {
      items: [{ first: { id: 1, date: 1700000000 } }],
      scrollRatio: 1,
      visible: true,
      onscrub: vi.fn(),
    });
    expect(container.querySelector(".timeline-bottom-btn")).toBeNull();
    expect(container.querySelector(".timeline-rail")).not.toBeNull();
  });

  it("applyTheme keeps data-theme-switch set until after Svelte tick flushes", async () => {
    document.documentElement.dataset.theme = "dark";
    applyTheme("light");
    // Must stay suppressed synchronously so component class/DOM updates don't flash mid-switch
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.hasAttribute("data-theme-switch")).toBe(true);
    await tick();
    // Wait two rAF ticks if present in jsdom
    await new Promise((r) => setTimeout(r, 50));
    expect(document.documentElement.hasAttribute("data-theme-switch")).toBe(false);
  });
});
