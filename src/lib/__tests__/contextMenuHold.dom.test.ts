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
        "Повторить как копию",
        "Копировать текст",
        "Перевести",
        "Закрепить",
        "Закрепить у себя",
        "Выделить",
        "Информация о сообщении",
        "Удалить",
        "Команды (Wiki / GitHub)",
      ]);
      expect(labels).not.toContain("Детали сообщения");
      expect(contextMenu.items.find((i) => i.label === "Выделить")?.separator).toBe(true);
      expect(contextMenu.items.find((i) => i.label === "Удалить")?.separator).toBe(true);

      const copyBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find((b) =>
        b.textContent?.includes("Копировать текст"),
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
