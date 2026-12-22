import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import ContextMenu from "../ContextMenu.svelte";
import contextMenuSource from "../ContextMenu.svelte?raw";
import Toast from "../Toast.svelte";
import { closeMenu, contextMenu, openMenu } from "../menu.svelte";
import { toastState } from "../notify.svelte";
import { mountChat, openContextMenu, settle } from "../test-setup/chat";
import { makeMessage } from "../test-setup/fixtures";
import { componentCss, declaration, ruleBody } from "../test-setup/styleCheck";

async function settleMenu(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  closeMenu();
  toastState.text = "";
  toastState.kind = "info";
  toastState.leaving = false;
  toastState.anchor = null;
});

afterEach(() => {
  closeMenu();
  cleanup();
  vi.useRealTimers();
});

describe("ContextMenu hold-to-morph, ordering & copy toast", () => {
  it("promotes configured actions once and keeps press alternatives reachable", async () => {
    render(ContextMenu);
    mountChat({ slot: "111", cached: [makeMessage(10, { text: "Текст" })] });
    await settle();
    openContextMenu(document.querySelector<HTMLElement>('.row[data-row-key="10"] .message')!);
    await settleMenu();
    const labels = Array.from(document.querySelectorAll(".menu button"), b => b.getAttribute("aria-label"));
    for (const label of ["Ответить", "Копировать текст", "Переслать", "Закрепить", "Удалить", "Переслать без автора", "Закрепить у себя"]) {
      expect(labels.filter(v => v === label), label).toHaveLength(1);
    }
    const quick = document.querySelector<HTMLButtonElement>('.quick-btn[aria-label="Закрепить"]')!;
    await fireEvent.pointerDown(quick, { button: 0 });
    vi.advanceTimersByTime(550);
    await settleMenu();
    expect(quick.getAttribute("aria-label")).toBe("Закрепить у себя");
    await fireEvent.pointerCancel(quick);
    expect(quick.getAttribute("aria-label")).toBe("Закрепить");
    expect(document.querySelector(".menu-items-scroll > .menu-hover-pill + .sep")).toBeNull();
  });

  it.each([true, false])("commits the displayed touch hold action through pointerleave (quick=%s)", async (quick) => {
    render(ContextMenu);
    const shared = vi.fn();
    const personal = vi.fn();
    const pin = { id: "pin", icon: "pin-shared", label: "Закрепить", action: shared,
      holdVariant: { label: "Закрепить у себя", action: personal, pressOnly: true } };
    openMenu(new MouseEvent("contextmenu"), quick ? [] : [pin], null, undefined, quick ? [pin] : []);
    await settleMenu();
    const button = document.querySelector<HTMLButtonElement>(".menu button")!;
    const touch = { pointerId: 7, pointerType: "touch", button: 0 };
    await fireEvent.pointerDown(button, touch);
    await vi.advanceTimersByTimeAsync(500);
    expect(button.getAttribute("aria-label")).toBe("Закрепить у себя");
    await fireEvent.pointerUp(button, touch);
    // WebView2 releases implicit touch capture before delivering click.
    await fireEvent.pointerLeave(button, touch);
    if (!quick) await fireEvent.pointerLeave(button.parentElement!, touch);
    await fireEvent.click(button, { ...touch, detail: 1 });
    await settleMenu();
    expect(personal).toHaveBeenCalledOnce();
    expect(shared).not.toHaveBeenCalled();
  });

  it.each(["next touch", "keyboard", "cancel"])("doesn't reuse an abandoned hold on %s", async (method) => {
    render(ContextMenu);
    const shared = vi.fn();
    const personal = vi.fn();
    openMenu(new MouseEvent("contextmenu"), [{ label: "Закрепить", action: shared,
      holdVariant: { label: "Закрепить у себя", action: personal, pressOnly: true } }]);
    await settleMenu();
    const button = document.querySelector<HTMLButtonElement>(".menu button")!;
    const touch = { pointerId: 7, pointerType: "touch", button: 0 };
    await fireEvent.pointerDown(button, touch);
    await vi.advanceTimersByTimeAsync(500);
    if (method === "cancel") await fireEvent.pointerCancel(button, touch);
    else await fireEvent.pointerUp(button, touch);
    await fireEvent.pointerLeave(button, touch);
    if (method === "next touch") {
      await fireEvent.pointerDown(button, touch);
      await fireEvent.pointerUp(button, touch);
    }
    await fireEvent.click(button, { ...touch, detail: method === "keyboard" ? 0 : 1 });
    await settleMenu();
    expect(shared).toHaveBeenCalledOnce();
    expect(personal).not.toHaveBeenCalled();
  });

  it("deduplicates reaction and action keys without changing the first command", async () => {
    const first = vi.fn();
    const duplicate = vi.fn();
    const pick = vi.fn();
    const reactions = ["😃", "👌", "🤔", "👌"];
    render(ContextMenu);
    openMenu(new MouseEvent("contextmenu"), [], { emojis: reactions, active: "👌", pick }, undefined, [
      { id: "copy", label: "Копировать", icon: "copy", action: first },
      { id: "copy", label: "Дубль", icon: "copy", action: duplicate },
    ]);
    expect(contextMenu.strip?.emojis).toEqual(["😃", "👌", "🤔"]);
    expect(reactions).toHaveLength(4);
    expect(contextMenu.quickActions).toHaveLength(1);
    await settleMenu();
    expect(document.querySelectorAll(".emoji")).toHaveLength(3);
    expect(document.querySelectorAll(".emoji.on")).toHaveLength(1);
    await fireEvent.click(document.querySelector(".quick-btn")!);
    await settleMenu();
    expect(first).toHaveBeenCalledOnce();
    expect(duplicate).not.toHaveBeenCalled();
  });

  it("does not open a focus trap for an empty reaction strip", async () => {
    render(ContextMenu);
    openMenu(new MouseEvent("contextmenu"), [], { emojis: [], active: null, pick: vi.fn() });
    await settleMenu();
    expect(document.querySelector(".menu")).toBeNull();
  });

  it("scrolls overflowing reactions with the wheel and preserves native trackpad and zoom gestures", async () => {
    render(ContextMenu);
    openMenu(new MouseEvent("contextmenu"), [], { emojis: Array.from("😀😃😄😁😆😅🤣😂"), active: "😅", pick: vi.fn() });
    await settleMenu();
    const strip = document.querySelector<HTMLElement>(".menu .strip")!;
    Object.defineProperties(strip, { scrollWidth: { value: 440 }, clientWidth: { value: 200 } });
    await fireEvent.wheel(strip, { deltaY: 64 });
    expect(strip.scrollLeft).toBe(64);
    await fireEvent.wheel(strip, { deltaY: 40, deltaX: 90 });
    // happy-dom's WheelEvent omits modifier keys from its constructor.
    await fireEvent(strip, Object.assign(new WheelEvent("wheel", { deltaY: 80 }), { ctrlKey: true }));
    expect(strip.scrollLeft).toBe(64);
    await fireEvent.wheel(strip, { deltaY: -32 });
    expect(strip.scrollLeft).toBe(32);
    expect(strip.querySelector(".emoji.on")?.getAttribute("aria-checked")).toBe("true");
    expect(strip.querySelector(".emoji")?.getAttribute("aria-checked")).toBe("false");
  });

  it("opens replacement menus at the start of each scrollable area", async () => {
    render(ContextMenu);
    const open = () => openMenu(new MouseEvent("contextmenu"), [{ label: "Новая строка", action: vi.fn() }],
      { emojis: Array.from("😀😃😄😁😆😅🤣😂"), active: null, pick: vi.fn() });
    open();
    await settleMenu();
    const rows = () => document.querySelector<HTMLElement>(".menu-items-scroll")!;
    const strip = () => document.querySelector<HTMLElement>(".menu .strip")!;
    rows().scrollTop = 349;
    strip().scrollLeft = 93;
    open();
    await settleMenu();
    expect(rows().scrollTop).toBe(0);
    expect(strip().scrollLeft).toBe(0);
  });

  it("returns keyboard focus to the original row after escaping a replacement menu", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    try {
      render(ContextMenu);
      opener.focus();
      openMenu(new MouseEvent("contextmenu"), [{ label: "Первый", action: vi.fn() }]);
      await settleMenu();
      await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      openMenu(new MouseEvent("contextmenu"), [{ label: "Второй", action: vi.fn() }]);
      await settleMenu();
      await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Второй");
      await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await settleMenu();
      expect(document.activeElement === opener).toBe(true);
    } finally {
      opener.remove();
    }
  });

  it("restores focus before the action opens another surface and never steals it back", async () => {
    const opener = document.createElement("button");
    const next = document.createElement("input");
    document.body.append(opener, next);
    try {
      render(ContextMenu);
      opener.focus();
      const action = vi.fn(() => {
        const focused = document.activeElement;
        next.focus();
        return focused;
      });
      openMenu(new MouseEvent("contextmenu"), [{ label: "Проверка", action }]);
      await settleMenu();
      await fireEvent.click(document.querySelector(".menu button")!);
      await settleMenu();
      expect(action).toHaveReturnedWith(opener);
      expect(document.activeElement === next).toBe(true);
    } finally {
      opener.remove();
      next.remove();
    }
  });

  it("leaves the destination in focus when dismissed by an outside click", async () => {
    const opener = document.createElement("button");
    const next = document.createElement("input");
    document.body.append(opener, next);
    try {
      render(ContextMenu);
      opener.focus();
      openMenu(new MouseEvent("contextmenu"), [{ label: "Проверка", action: vi.fn() }]);
      await settleMenu();
      next.focus();
      await fireEvent.pointerDown(next);
      await settleMenu();
      expect(document.activeElement === next).toBe(true);
    } finally {
      opener.remove();
      next.remove();
    }
  });

  it("moves vertically across bands and horizontally within them", async () => {
    render(ContextMenu);
    openMenu(new MouseEvent("contextmenu"), [{ label: "Действие", action: vi.fn() }],
      { emojis: ["👍", "🔥", "😢"], active: null, pick: vi.fn() }, undefined,
      [{ id: "reply", label: "Ответить", icon: "reply", action: vi.fn() },
       { id: "edit", label: "Изменить", icon: "edit", action: vi.fn() }]);
    await settleMenu();
    const key = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
    await key("ArrowDown");
    await key("ArrowRight");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Изменить");
    await key("ArrowDown");
    expect(document.activeElement?.classList.contains("emoji")).toBe(true);
    await key("ArrowDown");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Действие");
    await key("ArrowUp");
    expect(document.activeElement?.classList.contains("emoji")).toBe(true);
  });

  it("enters the first enabled submenu action and releases one layer at a time", async () => {
    render(ContextMenu);
    openMenu(new MouseEvent("contextmenu"), [{ label: "Ещё", action: vi.fn(), submenu: [
      { label: "Недоступно", action: vi.fn(), disabled: true }, { label: "Можно", action: vi.fn() },
    ] }]);
    await settleMenu();
    const parent = document.querySelector<HTMLButtonElement>(".menu button")!;
    parent.focus();
    await fireEvent.keyDown(parent, { key: "ArrowRight" });
    await settleMenu();
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.textContent?.trim()).toBe("Можно");
    await fireEvent.keyDown(document.activeElement!, { key: "Escape", isComposing: true });
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settleMenu();
    expect(document.activeElement === parent).toBe(true);
    expect(parent.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.keyDown(parent, { key: "Escape" });
    expect(parent.isConnected).toBe(false);
  });

  it("only switches a press-only item after a long press", async () => {
    const shared = vi.fn();
    const personal = vi.fn();
    render(ContextMenu);
    openMenu(new MouseEvent("contextmenu"), [
      {
        label: "Закрепить",
        action: shared,
        holdVariant: { label: "Закрепить у себя", action: personal, pressOnly: true },
      },
      { label: "Закрепить у себя", action: personal },
    ]);
    await settleMenu();

    const button = document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Закрепить"]')!;
    await fireEvent.pointerEnter(button);
    vi.advanceTimersByTime(600);
    expect(button.getAttribute("aria-label")).toBe("Закрепить");

    await fireEvent.pointerDown(button, { button: 0 });
    vi.advanceTimersByTime(600);
    await settleMenu();
    expect(button.getAttribute("aria-label")).toBe("Закрепить у себя");
    await fireEvent.pointerUp(button);
    await fireEvent.click(button);
    await settleMenu();
    expect(personal).toHaveBeenCalledOnce();
    expect(shared).not.toHaveBeenCalled();
  });

  it("morphs a holdVariant item after hovering/holding and executes the secondary action", async () => {
    const primary = vi.fn();
    const secondary = vi.fn();
    render(ContextMenu);

    openMenu(new MouseEvent("contextmenu", { clientX: 40, clientY: 40 }), [
      {
        label: "Закрепить",
        icon: "pin",
        action: primary,
        holdVariant: {
          label: "Закрепить у себя",
          icon: "pin",
          action: secondary,
          delayMs: 400,
        },
      },
    ]);
    await settleMenu();

    const btn = document.querySelector<HTMLButtonElement>('button[role="menuitem"]')!;
    expect(btn.classList.contains("morphed")).toBe(false);

    // Quick click before hold completes runs primary action
    await fireEvent.click(btn);
    await settleMenu();
    expect(primary).toHaveBeenCalledTimes(1);
    expect(secondary).not.toHaveBeenCalled();

    // Re-open and hold hover >= 400ms to morph into "Закрепить у себя"
    openMenu(new MouseEvent("contextmenu", { clientX: 40, clientY: 40 }), [
      {
        label: "Закрепить",
        icon: "pin",
        action: primary,
        holdVariant: {
          label: "Закрепить у себя",
          icon: "pin",
          action: secondary,
          delayMs: 400,
        },
      },
    ]);
    await settleMenu();

    const btn2 = document.querySelector<HTMLButtonElement>('button[role="menuitem"]')!;
    await fireEvent.pointerEnter(btn2);
    expect(btn2.classList.contains("charging")).toBe(true);
    vi.advanceTimersByTime(420);
    await settleMenu();

    expect(btn2.classList.contains("morphed")).toBe(true);
    expect(btn2.getAttribute("aria-label")).toBe("Закрепить у себя");

    await fireEvent.click(btn2);
    await settleMenu();
    expect(secondary).toHaveBeenCalledTimes(1);
    expect(primary).toHaveBeenCalledTimes(1);
  });

  it("orders message context menu cleanly and shows animated toast when copying text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    try {
      render(Toast);
      render(ContextMenu);
      mountChat({
        slot: "111",
        cached: [makeMessage(10, { text: "Привет, мир!" })],
      });
      await settle();

      openContextMenu(document.querySelector<HTMLElement>('.row[data-row-key="10"] .message')!);
      await settle();

      const labels = contextMenu.items.map((i) => i.label);
      expect(labels).toEqual([
        "Ответить",
        "Переслать",
        "Отправить копию",
        "Копировать текст",
        "Перевести",
        "Пересказать кратко",
        "Закрепить",
        "Закрепить у себя",
        "Выделить",
        "Информация о сообщении",
        "Команды (Wiki / GitHub)",
        "Удалить",
      ]);
      expect(contextMenu.items.find((i) => i.label === "Отправить копию")?.icon).toBe("copy");
      expect(labels).not.toContain("Детали сообщения");
      expect(contextMenu.items.find((i) => i.label === "Выделить")?.separator).toBe(true);
      expect(contextMenu.items.find((i) => i.label === "Удалить")?.separator).toBe(true);

      const copyBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find((b) =>
        b.getAttribute("aria-label") === "Копировать текст",
      )!;
      await fireEvent.click(copyBtn);
      await settle();

      expect(writeText).toHaveBeenCalledWith("Привет, мир!");
      expect(toastState.text).toBe("Текст скопирован");
      expect(toastState.kind).toBe("ok");
      expect(toastState.anchor).toEqual({ x: 10, y: 10 });
      const toastEl = document.querySelector(".toast");
      expect(toastEl?.classList.contains("anchored")).toBe(true);
      expect(toastEl?.textContent).toContain("Текст скопирован");
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, "clipboard", prevClipboard);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it("allows wheel scrolling inside ContextMenu without closing, and closes on wheel outside", async () => {
    render(ContextMenu);
    openMenu(new MouseEvent("contextmenu", { clientX: 100, clientY: 100 }), [
      { label: "Пункт 1", action: vi.fn() },
      { label: "Пункт 2", action: vi.fn() },
    ]);
    await settleMenu();

    const scrollEl = document.querySelector<HTMLElement>(".menu-items-scroll")!;
    expect(scrollEl).not.toBeNull();
    await fireEvent.wheel(scrollEl, { deltaY: 120 });
    await settleMenu();
    expect(contextMenu.items).toHaveLength(2);

    await fireEvent.wheel(document.body, { deltaY: 120 });
    await settleMenu();
    expect(contextMenu.items).toHaveLength(0);
  });

  it("keeps a single stationary icon outside morph-stack during hold-to-morph", async () => {
    render(ContextMenu);
    openMenu(new MouseEvent("contextmenu", { clientX: 100, clientY: 100 }), [
      {
        label: "Закрепить",
        icon: "pin",
        holdVariant: { label: "Закрепить у себя", action: vi.fn() },
        action: vi.fn(),
      },
    ]);
    await settleMenu();

    const btn = document.querySelector<HTMLButtonElement>("button.has-hold")!;
    expect(btn).not.toBeNull();
    expect(btn.querySelectorAll(".ico")).toHaveLength(1);
    expect(btn.querySelector(".menu-morph-stack .ico")).toBeNull();

    vi.useFakeTimers();
    try {
      await fireEvent.pointerDown(btn, { button: 0, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(500);
      expect(btn.classList.contains("morphed")).toBe(true);
      expect(btn.querySelectorAll(".ico")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("focuses .menu container on mouse open (no initial quick-btn focus ring) and moves on ArrowDown", async () => {
    render(ContextMenu);
    openMenu(
      new MouseEvent("contextmenu", { clientX: 80, clientY: 80 }),
      [{ label: "Копировать", action: vi.fn() }],
      { emojis: ["👍", "❤️", "🔥", "😁", "😱", "😢", "🙏"], active: null, pick: vi.fn() },
      undefined,
      [{ id: "reply", label: "Ответить", icon: "reply", action: vi.fn() }],
    );
    await settleMenu();

    const menuEl = document.querySelector<HTMLElement>(".menu")!;
    const quickBtn = document.querySelector<HTMLButtonElement>(".quick-btn")!;
    expect(document.activeElement).toBe(menuEl);
    expect(document.activeElement).not.toBe(quickBtn);

    await fireEvent.keyDown(menuEl, { key: "ArrowDown" });
    await settleMenu();
    expect(document.activeElement).toBe(quickBtn);

    const css = componentCss(contextMenuSource);
    const stripCss = ruleBody(css, ".strip.glass-surface");
    expect(declaration(stripCss, "overflow")).toBe("visible");
    expect(declaration(stripCss, "max-width")).toBe("100%");
    const stripScrollCss = ruleBody(css, ".strip.glass-surface.scrollable");
    expect(declaration(stripScrollCss, "overflow-x")).toBe("auto");
    expect(declaration(stripScrollCss, "padding")).toBe("8px 8px 5px");
    const emojiCss = ruleBody(css, ".emoji");
    expect(declaration(emojiCss, "padding")).toBe("0");
  });
});
