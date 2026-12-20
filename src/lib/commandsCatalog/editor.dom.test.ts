import { afterEach, describe, expect, it, vi } from "vitest";

const invokeSpy = vi.fn(() => {
  throw new Error("CommandsTrainer / CommandsCatalogEditor must never invoke IPC directly");
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeSpy,
  isTauri: () => false,
}));

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import CommandsCatalogEditor from "./CommandsCatalogEditor.svelte";
import CommandsTrainer from "./CommandsTrainer.svelte";
import type { Overrides } from "./index";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function rowFor(container: HTMLElement, commandId: string): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>(".command-row")].find((el) =>
    el.textContent?.includes(commandId),
  );
  if (!row) throw new Error(`Missing row for ${commandId}`);
  return row;
}

function buttonIn(root: ParentNode, text: string): HTMLButtonElement {
  const btn = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (el) => el.textContent?.trim() === text,
  );
  if (!btn) throw new Error(`Missing button "${text}"`);
  return btn;
}

function pointerEvent(
  type: string,
  init: {
    clientX: number;
    clientY?: number;
    pointerId?: number;
    button?: number;
    pointerType?: string;
    timeStamp?: number;
  },
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clientX", { value: init.clientX });
  Object.defineProperty(event, "clientY", { value: init.clientY ?? 10 });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
  Object.defineProperty(event, "button", { value: init.button ?? 0 });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "mouse" });
  if (init.timeStamp !== undefined) {
    Object.defineProperty(event, "timeStamp", { value: init.timeStamp });
  }
  return event;
}

afterEach(() => {
  cleanup();
  invokeSpy.mockClear();
  vi.useRealTimers();
});

describe("CommandsCatalogEditor DOM behavior", () => {
  it("shows honest demo-mode banner when onChange is absent and hides it when wired", async () => {
    const demo = render(CommandsCatalogEditor, { props: { value: {} } });
    await settle();
    expect(demo.container.querySelector("[data-demo-mode='true']")?.textContent).toContain("Режим демонстрации");
    demo.unmount();

    const wired = render(CommandsCatalogEditor, {
      props: { value: {}, onChange: vi.fn() },
    });
    await settle();
    expect(wired.container.querySelector("[data-demo-mode='true']")).toBeNull();
  });

  it("captures Ctrl+K (including Cyrillic layout) and Alt+Shift+letter while ignoring standalone modifiers and IME", async () => {
    const onChange = vi.fn();
    const view = render(CommandsCatalogEditor, {
      props: { value: {}, context: "navigation", onChange },
    });
    await settle();

    const nextRow = rowFor(view.container, "chat.next");
    buttonIn(nextRow, "Назначить клавишу").click();
    await settle();
    // Mutating buttons are disabled while capture is active so capture cannot be silently left armed.
    expect(buttonIn(rowFor(view.container, "chat.previous"), "Отключить").disabled).toBe(true);
    expect(buttonIn(rowFor(view.container, "chat.previous"), "Сбросить").disabled).toBe(true);
    expect(buttonIn(nextRow, "Отключить").disabled).toBe(true);

    // Standalone modifiers must be ignored while keeping capture active.
    for (const [code, key, extra] of [
      ["ControlLeft", "Control", { ctrlKey: true }],
      ["ShiftLeft", "Shift", { shiftKey: true }],
      ["AltLeft", "Alt", { altKey: true }],
      ["MetaLeft", "Meta", { metaKey: true }],
    ] as const) {
      await fireEvent.keyDown(window, { code, key, ...extra });
      await settle();
      expect(onChange).not.toHaveBeenCalled();
      expect(view.container.querySelector(".capture-notice")).not.toBeNull();
    }

    // IME composing / keyCode 229 / Process must also be ignored.
    await fireEvent.keyDown(window, { code: "KeyK", key: "л", ctrlKey: true, isComposing: true });
    await fireEvent.keyDown(window, { code: "KeyK", key: "Process", keyCode: 229, ctrlKey: true });
    await settle();
    expect(onChange).not.toHaveBeenCalled();

    // Ctrl+K conflicts with format.link on chat.next (shared composer context),
    // and succeeds on message.copy (no composer overlap) even with Cyrillic key label.
    await fireEvent.keyDown(window, { code: "KeyK", key: "л", ctrlKey: true });
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain("Конфликт");

    // Cancel capture, switch to chat.quick.1 (navigation only) and capture Ctrl+K in Cyrillic layout.
    await fireEvent.keyDown(window, { code: "Escape", key: "Escape" });
    await settle();
    const quickRow = rowFor(view.container, "chat.quick.1");
    buttonIn(quickRow, "Назначить клавишу").click();
    await settle();
    await fireEvent.keyDown(window, { code: "KeyK", key: "л", ctrlKey: true });
    await settle();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]["chat.quick.1"]).toEqual([
      { kind: "key", code: "KeyK", mod: true, alt: false, shift: false },
    ]);

    // Genuine AltGraph must still be ignored.
    const prevRow = rowFor(view.container, "chat.previous");
    buttonIn(prevRow, "Назначить клавишу").click();
    await settle();
    const altGraphEvt = new KeyboardEvent("keydown", { code: "KeyA", key: "ф", altKey: true, shiftKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(altGraphEvt, "getModifierState", { value: (k: string) => k === "AltGraph" });
    window.dispatchEvent(altGraphEvt);
    await settle();
    expect(onChange).toHaveBeenCalledTimes(1);

    // Alt+Shift+A on chat.previous (explicitly non-AltGraph; happy-dom maps AltGraph to altKey).
    const altShiftEvt = new KeyboardEvent("keydown", { code: "KeyA", key: "ф", altKey: true, shiftKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(altShiftEvt, "getModifierState", { value: () => false });
    window.dispatchEvent(altShiftEvt);
    await settle();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1][0]["chat.previous"]).toEqual([
      { kind: "key", code: "KeyA", alt: true, shift: true },
    ]);
  });

  it("blocks reserved command conflicts and supports disable, group reset, and reopen", async () => {
    let saved: Overrides = {};
    const onChange = vi.fn((next: Overrides) => {
      saved = next;
    });
    const view = render(CommandsCatalogEditor, {
      props: { value: saved, context: "navigation", onChange },
    });
    await settle();

    // Reserved command: Ctrl+W (close tab) must be rejected.
    buttonIn(rowFor(view.container, "chat.next"), "Назначить клавишу").click();
    await settle();
    await fireEvent.keyDown(window, { code: "KeyW", key: "w", ctrlKey: true });
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("Конфликт");

    // Cancel capture, then disable chat.next.
    await fireEvent.keyDown(window, { code: "Escape", key: "Escape" });
    await settle();
    buttonIn(rowFor(view.container, "chat.next"), "Отключить").click();
    await settle();
    expect(saved["chat.next"]).toBeNull();

    // Reopen with persisted value.
    view.unmount();
    const reopened = render(CommandsCatalogEditor, {
      props: { value: saved, context: "navigation", onChange },
    });
    await settle();
    expect(rowFor(reopened.container, "chat.next").textContent).toContain("Отключено");

    // Filter to chats group and reset group.
    const groupSelect = reopened.container.querySelector<HTMLSelectElement>('select[aria-label="Группа команд"]')!;
    groupSelect.value = "chats";
    groupSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    buttonIn(reopened.container, "Сбросить группу").click();
    await settle();
    expect(saved["chat.next"]).toBeUndefined();
    expect(rowFor(reopened.container, "chat.next").textContent).toContain("Доступно");
  });

  it("rolls back UI state and shows an error when onChange throws or rejects", async () => {
    const syncFail = vi.fn(() => {
      throw new Error("disk full");
    });
    const view = render(CommandsCatalogEditor, {
      props: { value: {}, context: "navigation", onChange: syncFail },
    });
    await settle();
    buttonIn(rowFor(view.container, "chat.next"), "Отключить").click();
    await settle();
    expect(rowFor(view.container, "chat.next").textContent).toContain("Доступно");
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("disk full");
    view.unmount();

    let rejectWrite!: (err: Error) => void;
    const asyncFail = vi.fn(
      () => new Promise<void>((_, reject) => { rejectWrite = reject; }),
    );
    const view2 = render(CommandsCatalogEditor, {
      props: { value: {}, context: "navigation", onChange: asyncFail },
    });
    await settle();
    buttonIn(rowFor(view2.container, "chat.next"), "Отключить").click();
    await settle();
    expect(view2.container.textContent).toContain("Сохранение назначений");
    rejectWrite(new Error("permission denied"));
    await settle();
    expect(rowFor(view2.container, "chat.next").textContent).toContain("Доступно");
    expect(view2.container.querySelector('[role="alert"]')?.textContent).toContain("permission denied");
  });

  it("captures double-RMB and cancels pending double-RMB wait timer on Escape", async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const outside = document.createElement("div");
    outside.className = "outside-target";
    document.body.append(outside);
    try {
      const view = render(CommandsCatalogEditor, {
        props: { value: {}, context: "message", capabilities: { "message.reply": true }, onChange },
      });
      await settle();

      // Double RMB succeeds when two clicks occur within 350ms on the same external target.
      buttonIn(rowFor(view.container, "message.reply"), "Назначить мышь").click();
      await settle();
      outside.dispatchEvent(pointerEvent("pointerdown", { clientX: 20, clientY: 20, button: 2, timeStamp: 100 }));
      outside.dispatchEvent(pointerEvent("pointerdown", { clientX: 20, clientY: 20, button: 2, timeStamp: 280 }));
      await settle();
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange.mock.calls[0][0]["message.reply"]).toEqual([
        { kind: "mouse", button: 2, clicks: 2, alt: false, ctrl: false, meta: false, shift: false },
      ]);

      // Single RMB followed by Escape during wait window cancels timer and emits NO change.
      onChange.mockClear();
      buttonIn(rowFor(view.container, "message.copy"), "Назначить мышь").click();
      await settle();
      outside.dispatchEvent(pointerEvent("pointerdown", { clientX: 20, clientY: 20, button: 2, timeStamp: 500 }));
      await settle();
      await fireEvent.keyDown(window, { code: "Escape", key: "Escape" });
      await settle();
      vi.advanceTimersByTime(500);
      await settle();
      expect(onChange).not.toHaveBeenCalled();
      expect(view.container.querySelector(".capture-notice")).toBeNull();
    } finally {
      outside.remove();
    }
  });
});

describe("CommandsTrainer DOM behavior (zero IPC, shared thresholds)", () => {
  function setupSurface(container: HTMLElement) {
    const surface = container.querySelector<HTMLElement>(".trainer-surface")!;
    Object.defineProperty(surface, "clientWidth", { configurable: true, value: 360 });
    const row = container.querySelector<HTMLButtonElement>(".fake-chat")!;
    return { surface, row };
  }

  async function swipe(surface: HTMLElement, row: HTMLElement, dx: number, pullBackTo?: number) {
    row.dispatchEvent(pointerEvent("pointerdown", { clientX: 100, clientY: 50, pointerId: 1 }));
    await settle();
    surface.dispatchEvent(pointerEvent("pointermove", { clientX: 100 + dx, clientY: 50, pointerId: 1 }));
    await settle();
    const finalX = pullBackTo !== undefined ? 100 + pullBackTo : 100 + dx;
    if (pullBackTo !== undefined) {
      surface.dispatchEvent(pointerEvent("pointermove", { clientX: finalX, clientY: 50, pointerId: 1 }));
      await settle();
    }
    surface.dispatchEvent(pointerEvent("pointerup", { clientX: finalX, clientY: 50, pointerId: 1 }));
    await settle();
  }

  it("uses canonical 360px right-swipe thresholds (10, 63, 80, 110), supports pull-back & unarchive, and makes zero IPC calls", async () => {
    const view = render(CommandsTrainer);
    await settle();
    const { surface, row } = setupSurface(view.container);

    // 10 px and 63 px: below threshold (79.2px @ 360px) -> must NOT archive.
    await swipe(surface, row, 10);
    expect(row.classList.contains("archived")).toBe(false);
    await swipe(surface, row, 63);
    expect(row.classList.contains("archived")).toBe(false);

    // Pull-back from 110 px back to 63 px -> below hysteresis (67.32px) -> must NOT archive.
    await swipe(surface, row, 110, 63);
    expect(row.classList.contains("archived")).toBe(false);

    // Left swipe must NEVER archive.
    await swipe(surface, row, -150);
    expect(row.classList.contains("archived")).toBe(false);
    expect(view.container.querySelector(".trainer-tray")).not.toBeNull();

    // 80 px right swipe: commits archive.
    await swipe(surface, row, 80);
    expect(row.classList.contains("archived")).toBe(true);
    expect(view.container.textContent).toContain("Чат перенесён в учебный архив");

    // 110 px right swipe while archived: commits unarchive using identical threshold math.
    await swipe(surface, row, 110);
    expect(row.classList.contains("archived")).toBe(false);
    expect(view.container.textContent).toContain("Чат возвращён из учебного архива");

    expect(invokeSpy).not.toHaveBeenCalled();
  });

  it("checks actual hit target on folder-drop training instead of direction", async () => {
    const view = render(CommandsTrainer);
    await settle();
    const select = view.container.querySelector<HTMLSelectElement>('select[aria-label="Упражнение тренажёра"]')!;
    await fireEvent.change(select, { target: { value: "move" } });
    await settle();

    const { surface, row } = setupSurface(view.container);
    const topFolder = surface.querySelector<HTMLElement>(".top-folder")!;
    topFolder.getBoundingClientRect = () => ({
      left: 0, top: 0, right: 360, bottom: 40, width: 360, height: 40, x: 0, y: 0, toJSON: () => {},
    });
    const leftFolder = surface.querySelector<HTMLElement>(".fake-folder")!;
    leftFolder.getBoundingClientRect = () => ({
      left: 0, top: 44, right: 74, bottom: 180, width: 74, height: 136, x: 0, y: 44, toJSON: () => {},
    });

    // Drop in empty space -> stays in Входящие.
    row.dispatchEvent(pointerEvent("pointerdown", { clientX: 200, clientY: 120, pointerId: 1 }));
    surface.dispatchEvent(pointerEvent("pointermove", { clientX: 260, clientY: 120, pointerId: 1 }));
    surface.dispatchEvent(pointerEvent("pointerup", { clientX: 260, clientY: 120, pointerId: 1 }));
    await settle();
    expect(view.container.querySelector(".folder-state")?.textContent).toContain("Входящие");

    // Drop onto top folder -> updates to Сверху.
    row.dispatchEvent(pointerEvent("pointerdown", { clientX: 200, clientY: 120, pointerId: 1 }));
    surface.dispatchEvent(pointerEvent("pointermove", { clientX: 200, clientY: 20, pointerId: 1 }));
    surface.dispatchEvent(pointerEvent("pointerup", { clientX: 200, clientY: 20, pointerId: 1 }));
    await settle();
    expect(view.container.querySelector(".folder-state")?.textContent).toContain("Сверху");

    // Drop onto left folder -> updates to Слева.
    row.dispatchEvent(pointerEvent("pointerdown", { clientX: 200, clientY: 120, pointerId: 1 }));
    surface.dispatchEvent(pointerEvent("pointermove", { clientX: 40, clientY: 90, pointerId: 1 }));
    surface.dispatchEvent(pointerEvent("pointerup", { clientX: 40, clientY: 90, pointerId: 1 }));
    await settle();
    expect(view.container.querySelector(".folder-state")?.textContent).toContain("Слева");

    expect(invokeSpy).not.toHaveBeenCalled();
  });
});
