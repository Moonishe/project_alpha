import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync, mount, unmount } from "svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { closeMenu } from "../../lib/menu.svelte";
import { activateAccount } from "../../lib/ipc";
import { mountChat, settle, typeDraft } from "../../lib/test-setup/chat";
import { onTestCleanup } from "../../lib/test-setup/cleanup";
import { setTrackingSettings } from "../../lib/urlCleaner";

let clipboardText = "";
let writes: string[] = [];

function mountMenuHost() {
  const host = document.createElement("div");
  document.body.append(host);
  const comp = mount(ContextMenu, { target: host });
  flushSync();
  onTestCleanup(() => {
    closeMenu();
    unmount(comp);
    host.remove();
  });
}

function textarea(): HTMLTextAreaElement {
  const el = document.querySelector<HTMLTextAreaElement>("footer textarea");
  if (!el) throw new Error("composer textarea not found");
  return el;
}

function openComposerMenu(el: HTMLTextAreaElement): MouseEvent {
  const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 });
  el.dispatchEvent(ev);
  flushSync();
  return ev;
}

function menuButton(label: string): HTMLButtonElement {
  const btn = Array.from(document.querySelectorAll<HTMLButtonElement>(".menu [role='menuitem']")).find((b) =>
    b.textContent?.includes(label),
  );
  if (!btn) throw new Error(`menu item "${label}" not found`);
  return btn;
}

beforeEach(() => {
  clipboardText = "";
  writes = [];
  setTrackingSettings({ onOpen: true, onPaste: true });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: vi.fn(async (text: string) => {
        writes.push(text);
        clipboardText = text;
      }),
      readText: vi.fn(async () => clipboardText),
    },
  });
});

describe("Composer context menu, formatting & shortcuts", () => {
  it("prevents default native menu and renders custom menu with items, shortcuts, and separator", async () => {
    mountChat({ slot: "111", cached: [] });
    mountMenuHost();
    await settle();

    const el = textarea();
    const ev = openComposerMenu(el);

    expect(ev.defaultPrevented).toBe(true);
    expect(document.querySelector(".menu[role='menu']")).not.toBeNull();
    expect(document.querySelectorAll(".menu [role='separator']")).toHaveLength(2);
    expect(menuButton("Команды (Wiki / GitHub)")).toBeTruthy();
    expect(menuButton("Жирный").querySelector(".shortcut")?.textContent).toBe("Ctrl+B");
    expect(menuButton("Добавить ссылку").querySelector(".shortcut")?.textContent).toBe("Ctrl+K");
  });

  it.each(["Вырезать", "Копировать", "Отразить текст"])("keeps a combined emoji intact in %s", async label => {
    const initialDraft = "А👩‍💻ёБ";
    mountChat({ slot: "111", initialDraft });
    mountMenuHost();
    await settle();
    const el = textarea();
    el.setSelectionRange(2, 7);
    openComposerMenu(el);
    menuButton(label).click();
    await settle();
    if (label !== "Отразить текст") expect(writes).toEqual(["👩‍💻ё"]);
    expect(el.value).toBe(label === "Вырезать" ? "АБ" : label === "Копировать" ? initialDraft : "Аё👩‍💻Б");
  });

  it("disables Cut/Copy when nothing is selected, enables with selection, and Cut removes + copies text", async () => {
    mountChat({ slot: "111", cached: [], initialDraft: "hello world" });
    mountMenuHost();
    await settle();

    const el = textarea();
    el.setSelectionRange(5, 5);
    openComposerMenu(el);
    expect(menuButton("Вырезать").disabled).toBe(true);
    expect(menuButton("Копировать").disabled).toBe(true);
    expect(menuButton("Выделить всё").disabled).toBe(false);

    closeMenu();
    flushSync();

    el.setSelectionRange(0, 5);
    openComposerMenu(el);
    expect(menuButton("Вырезать").disabled).toBe(false);
    expect(menuButton("Копировать").disabled).toBe(false);

    menuButton("Вырезать").click();
    await settle();

    expect(writes).toEqual(["hello"]);
    expect(el.value).toBe(" world");
  });

  it.each(["denied", "unavailable"])("keeps the selection when Clipboard write is %s", async (failure) => {
    mountChat({ slot: "111", cached: [], initialDraft: "hello world" });
    mountMenuHost();
    await settle();

    if (failure === "denied") {
      const denied = Promise.reject(new DOMException("Clipboard denied", "NotAllowedError"));
      void denied.catch(() => {});
      vi.mocked(navigator.clipboard.writeText).mockReturnValueOnce(denied);
    } else {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    }

    const el = textarea();
    el.setSelectionRange(0, 5);
    openComposerMenu(el);
    menuButton("Вырезать").click();
    await settle();

    expect(el.value).toBe("hello world");
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, 5]);
  });

  it.each([
    { cause: "draft changes", change: () => typeDraft("new draft"), expected: "new draft" },
    { cause: "selection moves", change: (el: HTMLTextAreaElement) => el.setSelectionRange(6, 11), expected: "hello world" },
    { cause: "account changes", change: () => activateAccount("222"), expected: "hello world" },
  ])("does not delete after a pending Cut when the $cause", async ({ change, expected }) => {
    mountChat({ slot: "111", cached: [], initialDraft: "hello world" });
    mountMenuHost();
    await settle();

    let finishWrite!: () => void;
    const pendingWrite = new Promise<void>((resolve) => { finishWrite = resolve; });
    const write = vi.mocked(navigator.clipboard.writeText).mockReturnValueOnce(pendingWrite);
    const el = textarea();
    el.setSelectionRange(0, 5);
    openComposerMenu(el);
    menuButton("Вырезать").click();
    await settle();
    expect(write).toHaveBeenCalledWith("hello");
    expect(el.value).toBe("hello world");

    change(el);
    finishWrite();
    await settle();

    expect(el.value).toBe(expected);
  });

  it("Paste cleans tracking URLs when stripTrackingOnPaste is true; 'Вставить как обычный текст' pastes verbatim", async () => {
    mountChat({
      slot: "111",
      cached: [],
      appSettings: {
        stripTrackingOnOpen: true,
        stripTrackingOnPaste: true,
        customTrackingParams: [],
        showSeconds: false,
      } as never,
    });
    mountMenuHost();
    await settle();

    const el = textarea();
    clipboardText = "https://example.com/?utm_source=tg&id=7";

    openComposerMenu(el);
    menuButton("Вставить").click();
    await settle();
    expect(el.value).toBe("https://example.com/?id=7");

    el.value = "";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.setSelectionRange(0, 0);
    await settle();

    openComposerMenu(el);
    menuButton("Вставить как обычный текст").click();
    await settle();
    expect(el.value).toBe("https://example.com/?utm_source=tg&id=7");
  });

  it.each(["Вставить", "Вставить как обычный текст"] as const)(
    "does not splice stale clipboard text after %s if draft changes while readText is pending",
    async (label) => {
      mountChat({ slot: "111", cached: [], initialDraft: "hello" });
      mountMenuHost();
      await settle();

      let resolveRead!: (text: string) => void;
      const pendingRead = new Promise<string>((resolve) => { resolveRead = resolve; });
      vi.mocked(navigator.clipboard.readText).mockReturnValueOnce(pendingRead);

      const el = textarea();
      el.setSelectionRange(5, 5);
      openComposerMenu(el);
      menuButton(label).click();
      await settle();

      typeDraft("edited draft");
      resolveRead("pasted text");
      await settle();

      expect(el.value).toBe("edited draft");
    },
  );

  it("wraps and unwraps formatting markers and quotes via menu items", async () => {
    mountChat({ slot: "111", cached: [], initialDraft: "hello" });
    mountMenuHost();
    await settle();

    const el = textarea();
    el.setSelectionRange(0, 5);
    openComposerMenu(el);
    menuButton("Жирный").click();
    await settle();
    expect(el.value).toBe("**hello**");

    // Unwrap when selection is inside markers
    el.setSelectionRange(2, 7);
    openComposerMenu(el);
    menuButton("Жирный").click();
    await settle();
    expect(el.value).toBe("hello");

    el.setSelectionRange(0, 5);
    openComposerMenu(el);
    menuButton("Цитата").click();
    await settle();
    expect(el.value).toBe("> hello");

    el.setSelectionRange(0, 7);
    openComposerMenu(el);
    menuButton("Цитата").click();
    await settle();
    expect(el.value).toBe("hello");
  });

  it("leaves blank lines intact when quoting or unquoting several lines", async () => {
    const draft = "a\n\n  \nb";
    mountChat({ slot: "111", cached: [], initialDraft: draft });
    mountMenuHost();
    await settle();

    const el = textarea();
    el.setSelectionRange(0, draft.length);
    openComposerMenu(el);
    menuButton("Цитата").click();
    await settle();
    expect(el.value).toBe("> a\n\n  \n> b");

    openComposerMenu(el);
    menuButton("Цитата").click();
    await settle();
    expect(el.value).toBe(draft);
  });

  it("supports event.code formatting shortcuts even on Cyrillic keyboard layout", async () => {
    mountChat({ slot: "111", cached: [], initialDraft: "hello" });
    await settle();

    const el = textarea();
    el.setSelectionRange(0, 5);
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "и",
        code: "KeyB",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await settle();
    expect(el.value).toBe("**hello**");

    el.setSelectionRange(2, 7);
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ч",
        code: "KeyX",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await settle();
    expect(el.value).toBe("**~~hello~~**");
  });

  it("opens link modal on Ctrl+K, inserts [text](url), and closes cleanly on Escape", async () => {
    mountChat({ slot: "111", cached: [], initialDraft: "click here" });
    await settle();

    const el = textarea();
    el.setSelectionRange(6, 10);
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "л",
        code: "KeyK",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await settle();

    const modal = document.querySelector(".link-modal[role='dialog']");
    expect(modal).not.toBeNull();

    // Escape closes the modal without closing selection/composer
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector(".link-modal")).toBeNull();

    // Re-open and submit
    el.setSelectionRange(6, 10);
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        code: "KeyK",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await settle();

    const inputs = document.querySelectorAll<HTMLInputElement>(".link-modal input");
    expect(inputs[0].value).toBe("here");
    inputs[1].value = "example.com/docs";
    inputs[1].dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector<HTMLFormElement>(".link-modal form")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await settle();

    expect(document.querySelector(".link-modal")).toBeNull();
    expect(el.value).toBe("click [here](https://example.com/docs)");
  });

  it("focuses the URL field on open and restores the composer focus on close", async () => {
    mountChat({ slot: "111", cached: [], initialDraft: "text" });
    await settle();

    const el = textarea();
    el.focus();
    expect(document.activeElement).toBe(el);

    el.setSelectionRange(0, 4);
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        code: "KeyK",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await settle();

    // The URL field starts focused: the first keystroke types the address,
    // not into the hidden composer. The text field keeps the picked label.
    const inputs = document.querySelectorAll<HTMLInputElement>(".link-modal input");
    expect(inputs.length).toBe(2);
    expect(inputs[0].value).toBe("text");
    expect(document.activeElement).toBe(inputs[1]);

    // Escape closes the modal and the composer regains focus.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector(".link-modal")).toBeNull();
    expect(document.activeElement).toBe(el);
  });

  it("escapes brackets when Ctrl+K links a literal label", async () => {
    const text = "see issue [urgent]";
    mountChat({ slot: "111", cached: [], initialDraft: text });
    await settle();

    const el = textarea();
    el.setSelectionRange(4, text.length);
    el.dispatchEvent(new KeyboardEvent("keydown", {
      key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true,
    }));
    await settle();

    const modal = document.querySelector<HTMLFormElement>(".link-modal form")!;
    const [label, url] = modal.querySelectorAll("input");
    expect(label.value).toBe("issue [urgent]");
    url.value = "https://example.com";
    url.dispatchEvent(new Event("input", { bubbles: true }));
    modal.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();

    expect(el.value).toBe("see [issue \\[urgent\\]](https://example.com)");
  });

  it("autofocuses the URL field when opened from the composer menu; Cancel restores the composer", async () => {
    mountChat({ slot: "111", cached: [], initialDraft: "text" });
    mountMenuHost();
    await settle();

    const el = textarea();
    el.focus();
    expect(document.activeElement).toBe(el);

    el.setSelectionRange(0, 4);
    openComposerMenu(el);
    menuButton("Добавить ссылку").click();
    await settle();

    // The menu closed itself and the modal owns the keyboard, focused on URL.
    expect(document.querySelector(".menu[role='menu']")).toBeNull();
    const inputs = document.querySelectorAll<HTMLInputElement>(".link-modal input");
    expect(inputs.length).toBe(2);
    expect(document.activeElement).toBe(inputs[1]);

    // Cancel closes without inserting anything and the composer regains focus.
    const cancel = Array.from(document.querySelectorAll<HTMLButtonElement>(".link-modal button")).find((b) =>
      b.textContent?.includes("Отмена"),
    );
    if (!cancel) throw new Error("cancel button not found");
    cancel.click();
    await settle();
    expect(document.querySelector(".link-modal")).toBeNull();
    expect(el.value).toBe("text");
    expect(document.activeElement).toBe(el);
  });
});
