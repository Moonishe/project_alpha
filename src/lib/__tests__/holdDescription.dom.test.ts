import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdDescription, holdDescriptionScope } from "../holdDescription";
import { closeHoldDescription, holdDescriptionState } from "../holdDescriptionState.svelte";
import { FEATURE_CATALOG_SIZE, lookupFeatureDescription } from "../featureDescriptions";
import HoldDescriptionPopover from "../HoldDescriptionPopover.svelte";

describe("universal LMB hold-to-describe system", () => {
  afterEach(() => {
    closeHoldDescription();
    cleanup();
    vi.useRealTimers();
  });

  it("covers core features in the Russian catalog including dynamic labels", () => {
    expect(FEATURE_CATALOG_SIZE).toBeGreaterThanOrEqual(120);
    expect(lookupFeatureDescription("Ghost Мод")).toContain("невидимки");
    expect(lookupFeatureDescription("Встроенный TG WS-Proxy")).toContain("WebSocket");
    expect(lookupFeatureDescription("Локальный реестр: 17")).toContain("мошенников");
    expect(lookupFeatureDescription("Код-пароль включён")).toContain("паролем");
    expect(lookupFeatureDescription("Жирный (Ctrl+B)")).toContain("Ctrl+B");
  });

  it("opens after 650ms and suppresses click even after holding 2.5s before release", async () => {
    vi.useFakeTimers();
    const onshow = vi.fn();
    const onClick = vi.fn();
    const btn = document.createElement("button");
    btn.addEventListener("click", onClick);
    document.body.append(btn);

    const action = holdDescription(btn, {
      title: "Тест",
      text: "Подробное описание функции",
      onshow,
    });

    try {
      await fireEvent.pointerDown(btn, { button: 0, pointerId: 1, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(200);
      expect(btn.dataset.holding).toBe("true");
      expect(onshow).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      expect(onshow).toHaveBeenCalledTimes(1);
      expect(onshow.mock.calls[0][0].text).toBe("Подробное описание функции");

      // Keep LMB held while drifting >8px and reading for 2s, then release and click.
      await fireEvent.pointerMove(btn, { pointerId: 1, clientX: 25, clientY: 25 });
      await vi.advanceTimersByTimeAsync(2000);
      await fireEvent.pointerUp(btn, { button: 0, pointerId: 1, pointerType: "mouse" });
      await fireEvent.click(btn);
      expect(onClick).not.toHaveBeenCalled();

      // After safety window, normal clicks work again.
      await vi.advanceTimersByTimeAsync(500);
      await fireEvent.click(btn);
      expect(onClick).toHaveBeenCalledTimes(1);
    } finally {
      action.destroy();
      btn.remove();
    }
  });

  it("delegates across all feature rows/buttons via holdDescriptionScope, skips guarded targets, and drives global popover", async () => {
    vi.useFakeTimers();
    render(HoldDescriptionPopover);

    const root = document.createElement("div");
    root.innerHTML = `
      <button type="button" class="rail-tab"><span class="rail-tab-label">Приватность</span></button>
      <label class="pref-row">
        <span class="pref-title">Не отправлять прочтения</span>
        <input type="checkbox" />
      </label>
      <div class="pref-row">
        <span class="pref-title">Поиск по имени</span>
        <input type="text" class="text-input" />
      </div>
      <button type="button" class="icon ghost-header-btn" data-skip-hold-desc="true" aria-label="Ghost Мод"></button>
    `;
    document.body.append(root);

    const scope = holdDescriptionScope(root);
    try {
      const tab = root.querySelector<HTMLButtonElement>(".rail-tab")!;
      const prefRow = root.querySelector<HTMLLabelElement>("label.pref-row")!;
      const checkbox = prefRow.querySelector<HTMLInputElement>("input[type=checkbox]")!;
      const textInput = root.querySelector<HTMLInputElement>("input.text-input")!;
      const skipped = root.querySelector<HTMLButtonElement>(".ghost-header-btn")!;

      expect(tab.dataset.hasHoldDesc).toBe("true");
      expect(prefRow.dataset.searchNotes).toContain("отметку о прочтении");
      expect(skipped.dataset.hasHoldDesc).toBeUndefined();

      // Hold on text input must NOT trigger hold-description (preserves text selection).
      await fireEvent.pointerDown(textInput, { button: 0, pointerId: 2, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(800);
      expect(holdDescriptionState.current).toBeNull();
      await fireEvent.pointerUp(textInput, { button: 0, pointerId: 2, pointerType: "mouse" });

      // Hold on skipped secret-PIN button must NOT trigger hold-description.
      await fireEvent.pointerDown(skipped, { button: 0, pointerId: 3, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(800);
      expect(holdDescriptionState.current).toBeNull();
      await fireEvent.pointerUp(skipped, { button: 0, pointerId: 3, pointerType: "mouse" });

      // Hold on pref-row opens global HoldDescriptionPopover without flipping checkbox.
      await fireEvent.pointerDown(prefRow, { button: 0, pointerId: 4, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(700);
      expect(holdDescriptionState.current?.title).toBe("Не отправлять прочтения");
      expect(document.querySelector(".global-hold-desc")?.textContent).toContain("отметку о прочтении");

      await fireEvent.pointerUp(prefRow, { button: 0, pointerId: 4, pointerType: "mouse" });
      await fireEvent.click(prefRow);
      expect(checkbox.checked).toBe(false);

      // Escape dismisses the global popover cleanly.
      await fireEvent.keyDown(window, { key: "Escape" });
      expect(holdDescriptionState.current).toBeNull();
      expect(document.querySelector(".global-hold-desc")).toBeNull();

      // F1 keyboard shortcut opens description for focused rail tab.
      await fireEvent.keyDown(tab, { key: "F1" });
      expect(holdDescriptionState.current?.title).toBe("Приватность");
    } finally {
      scope.destroy();
      root.remove();
    }
  });

  it("still suppresses release click after holding > 10 seconds in both direct and scoped modes", async () => {
    vi.useFakeTimers();
    // 1. Direct holdDescription action
    const directBtn = document.createElement("button");
    directBtn.textContent = "Прямая кнопка";
    let directClicks = 0;
    directBtn.addEventListener("click", () => {
      directClicks += 1;
    });
    document.body.append(directBtn);
    const directAction = holdDescription(directBtn, { title: "Прямая", text: "Описание" });

    // 2. Scoped holdDescriptionScope action
    const scopeRoot = document.createElement("div");
    scopeRoot.innerHTML = `<button type="button" class="rail-tab"><span class="rail-label">Приватность</span></button>`;
    const scopedTab = scopeRoot.querySelector<HTMLButtonElement>(".rail-tab")!;
    let scopedClicks = 0;
    scopedTab.addEventListener("click", () => {
      scopedClicks += 1;
    });
    document.body.append(scopeRoot);
    const scope = holdDescriptionScope(scopeRoot);

    try {
      await fireEvent.pointerDown(directBtn, { button: 0, pointerId: 10, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(11_500);
      await fireEvent.pointerUp(directBtn, { button: 0, pointerId: 10, pointerType: "mouse" });
      await fireEvent.click(directBtn);
      expect(directClicks).toBe(0);

      await fireEvent.pointerDown(scopedTab, { button: 0, pointerId: 11, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(11_500);
      await fireEvent.pointerUp(scopedTab, { button: 0, pointerId: 11, pointerType: "mouse" });
      await fireEvent.click(scopedTab);
      expect(scopedClicks).toBe(0);
    } finally {
      directAction.destroy();
      directBtn.remove();
      scope.destroy();
      scopeRoot.remove();
    }
  });
});
