import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeHoldPopoverLayout,
  holdDescription,
  holdDescriptionScope,
  type HoldDescriptionPayload,
} from "../holdDescription";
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

  it("refreshes changed controls without searching the whole chat and stops when disabled", async () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    root.innerHTML = '<div class="pref-row" data-hold-desc="Старая"></div>'.repeat(200) + '<span>👍</span>';
    document.body.append(root);
    const scope = holdDescriptionScope(root);
    const first = root.firstElementChild as HTMLElement;
    const scan = vi.spyOn(root, "querySelectorAll");
    const unrelated = vi.spyOn(root.children[1], "querySelector");
    try {
      expect(first.getAttribute("aria-description")).toBe("Старая");
      first.dataset.holdDesc = "Новая";
      root.lastElementChild!.textContent = "👍 2";
      await vi.advanceTimersByTimeAsync(100);
      expect(first.dataset.searchNotes).toBe("Новая");
      expect(first.getAttribute("aria-description")).toBe("Новая");
      expect(scan).not.toHaveBeenCalled();
      expect(unrelated).not.toHaveBeenCalled();
      scope.update({ disabled: true });
      first.dataset.holdDesc = "Другая";
      await vi.advanceTimersByTimeAsync(100);
      expect(first.hasAttribute("aria-description")).toBe(false);
      scope.update({ disabled: false });
      expect(first.dataset.searchNotes).toBe("Другая");
    } finally {
      scan.mockRestore();
      unrelated.mockRestore();
      scope.destroy();
      root.remove();
    }
  });

  it("moves annotations between a row and a newly nested control and honors a changing guard", async () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    root.innerHTML = '<div class="pref-row" data-hold-desc="Строка"><span></span></div>';
    document.body.append(root);
    const row = root.firstElementChild as HTMLElement;
    const child = row.firstElementChild as HTMLElement;
    const scope = holdDescriptionScope(root);
    try {
      child.dataset.holdDesc = "Кнопка";
      await vi.advanceTimersByTimeAsync(100);
      expect(row.dataset.searchNotes).toBeUndefined();
      expect(child.dataset.searchNotes).toBe("Кнопка");
      row.dataset.skipHoldDesc = "true";
      await vi.advanceTimersByTimeAsync(100);
      expect(child.dataset.searchNotes).toBeUndefined();
      delete row.dataset.skipHoldDesc;
      delete child.dataset.holdDesc;
      await vi.advanceTimersByTimeAsync(100);
      expect(row.dataset.searchNotes).toBe("Строка");
      expect(child.dataset.searchNotes).toBeUndefined();
      child.innerHTML = '<button data-hold-desc="Вложенная"></button>';
      await vi.advanceTimersByTimeAsync(100);
      expect(row.dataset.searchNotes).toBeUndefined();
      expect(child.firstElementChild?.getAttribute("aria-description")).toBe("Вложенная");
      child.replaceChildren();
      await vi.advanceTimersByTimeAsync(100);
      expect(row.dataset.searchNotes).toBe("Строка");
    } finally {
      scope.destroy();
      root.remove();
    }
  });

  it("computes viewport-safe hold popover layout: flips above near bottom edge, follows cursor on wide/tall blocks, and clamps strictly", () => {
    const bottomRow: HoldDescriptionPayload = {
      title: "Системный акцент Windows",
      text: "Синхронизирует цвет акцента DWM при запуске и фокусе окна, подстраивая кнопки и кристаллы.",
      rect: { left: 100, top: 640, width: 700, height: 48, right: 800, bottom: 688 },
      pointer: { x: 640, y: 660 },
    };
    const above = computeHoldPopoverLayout(bottomRow, 320, 128, 1024, 720);
    expect(above.placement).toBe("above");
    expect(above.top + 128).toBeLessThanOrEqual(720 - 12);
    expect(above.top).toBeLessThanOrEqual(bottomRow.rect.top - 10);
    // Cursor was near x=640 on a wide row, so popover tracks near pointer instead of far-left x=100.
    expect(above.left).toBeGreaterThan(420);
    expect(above.left + 320).toBeLessThanOrEqual(1024 - 12);

    // Tall container anchors around pointer.y instead of jumping past the container bounds.
    const tallBlock: HoldDescriptionPayload = {
      title: "Блок",
      text: "Короткое описание",
      rect: { left: 80, top: 60, width: 500, height: 460, right: 580, bottom: 520 },
      pointer: { x: 240, y: 200 },
    };
    const nearCursor = computeHoldPopoverLayout(tallBlock, 260, 96, 1024, 720);
    expect(nearCursor.placement).toBe("below");
    expect(nearCursor.top).toBeGreaterThanOrEqual(210);
    expect(nearCursor.top).toBeLessThan(260);

    // Partially offscreen scrolled element still clamps strictly inside viewport margins.
    const clipped: HoldDescriptionPayload = {
      title: "Край",
      text: "Длинное описание ".repeat(8),
      rect: { left: -40, top: -20, width: 140, height: 60, right: 100, bottom: 40 },
    };
    const safe = computeHoldPopoverLayout(clipped, 340, 140, 600, 400);
    expect(safe.left).toBeGreaterThanOrEqual(12);
    expect(safe.top).toBeGreaterThanOrEqual(12);
    expect(safe.left + 340).toBeLessThanOrEqual(600 - 12);
    expect(safe.top + 140).toBeLessThanOrEqual(400 - 12);

    // Zero-rect fallback (e.g. detached element or keyboard F1) stays valid and inside viewport.
    const zeroRect: HoldDescriptionPayload = {
      title: "F1",
      text: "Справка с клавиатуры",
      rect: { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 },
    };
    const fallback = computeHoldPopoverLayout(zeroRect, 0, 0, 800, 600);
    expect(fallback.left).toBeGreaterThanOrEqual(12);
    expect(fallback.top).toBeGreaterThanOrEqual(12);
    expect(fallback.maxW).toBeLessThanOrEqual(340);

    // Narrow and short viewports (e.g. high WebView zoom) strictly keep popover inside bounds.
    const narrow = computeHoldPopoverLayout(bottomRow, 200, 110, 200, 720);
    expect(narrow.maxW).toBeLessThanOrEqual(200 - narrow.left * 2);
    expect(narrow.left).toBeGreaterThanOrEqual(4);
    expect(narrow.left + narrow.maxW).toBeLessThanOrEqual(200);

    const tiny = computeHoldPopoverLayout(bottomRow, 180, 120, 120, 100);
    expect(tiny.left).toBeGreaterThanOrEqual(4);
    expect(tiny.top).toBeGreaterThanOrEqual(4);
    expect(tiny.left + tiny.maxW).toBeLessThanOrEqual(120);
    expect(tiny.top + tiny.maxH).toBeLessThanOrEqual(100);
  });

  it("keeps click suppressed when leaving container after hold triggers, waiting >450ms, and releasing back on button or outside", async () => {
    vi.useFakeTimers();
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
      // Scenario 1: hold triggers -> leave scope -> wait >450ms -> return & release -> click MUST still be suppressed.
      await fireEvent.pointerDown(scopedTab, { button: 0, pointerId: 41, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(700);
      expect(holdDescriptionState.current?.title).toBe("Приватность");

      await fireEvent.pointerLeave(scopeRoot, { pointerId: 41, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(900);
      await fireEvent.pointerUp(scopedTab, { button: 0, pointerId: 41, pointerType: "mouse" });
      await fireEvent.click(scopedTab);
      expect(scopedClicks).toBe(0);

      // After post-release grace window expires, normal clicks work again.
      await vi.advanceTimersByTimeAsync(500);
      await fireEvent.click(scopedTab);
      expect(scopedClicks).toBe(1);

      // Scenario 2: hold triggers -> leave scope -> release outside scope on window -> session cleans up.
      closeHoldDescription();
      await fireEvent.pointerDown(scopedTab, { button: 0, pointerId: 42, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(700);
      await fireEvent.pointerLeave(scopeRoot, { pointerId: 42, pointerType: "mouse" });
      await fireEvent.pointerUp(window, { button: 0, pointerId: 42, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(500);
      await fireEvent.click(scopedTab);
      expect(scopedClicks).toBe(2);

      // Scenario 3: leaving before 650ms cancels pending hold without opening popover.
      closeHoldDescription();
      await fireEvent.pointerDown(scopedTab, { button: 0, pointerId: 43, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(200);
      await fireEvent.pointerLeave(scopeRoot, { pointerId: 43, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(600);
      expect(holdDescriptionState.current).toBeNull();
    } finally {
      scope.destroy();
      scopeRoot.remove();
    }
  });

  it("supports controlled HoldDescriptionPopover mode and passes pointer coordinates only on pointer hold (not F1)", async () => {
    vi.useFakeTimers();
    const ondismiss = vi.fn();
    const bottomItem: HoldDescriptionPayload = {
      title: "Иконки Эллада",
      text: "Античная чеканка и орнамент для всех панелей клиента.",
      rect: { left: 300, top: window.innerHeight - 52, width: 220, height: 44, right: 520, bottom: window.innerHeight - 8 },
      pointer: { x: 410, y: window.innerHeight - 30 },
    };

    const view = render(HoldDescriptionPopover, { props: { item: bottomItem, ondismiss } });
    const pop = view.container.querySelector<HTMLElement>(".global-hold-desc");
    expect(pop).not.toBeNull();
    expect(pop?.dataset.placement).toBe("above");
    expect(pop?.textContent).toContain("Иконки Эллада");

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(ondismiss).toHaveBeenCalledTimes(1);

    await fireEvent.click(view.getByRole("button", { name: "Закрыть описание" }));
    expect(ondismiss).toHaveBeenCalledTimes(2);
    view.unmount();

    // Pointer hold attaches cursor coords, whereas F1 omits pointer.
    const onshow = vi.fn();
    const btn = document.createElement("button");
    btn.textContent = "Кнопка";
    document.body.append(btn);
    const action = holdDescription(btn, { title: "Кнопка", text: "Описание кнопки", onshow });
    try {
      await fireEvent.pointerDown(btn, { button: 0, pointerId: 21, pointerType: "mouse", clientX: 333, clientY: 444 });
      await vi.advanceTimersByTimeAsync(700);
      expect(onshow).toHaveBeenCalledTimes(1);
      expect(onshow.mock.calls[0][0].pointer).toEqual({ x: 333, y: 444 });
      await fireEvent.pointerUp(btn, { button: 0, pointerId: 21, pointerType: "mouse" });

      await fireEvent.keyDown(btn, { key: "F1" });
      expect(onshow).toHaveBeenCalledTimes(2);
      expect(onshow.mock.calls[1][0].pointer).toBeUndefined();
    } finally {
      action.destroy();
      btn.remove();
    }
  });
});
