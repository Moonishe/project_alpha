import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { messageElement, messageMenuAction, mountChat, settle } from "../../lib/test-setup/chat";
import { stubCommand } from "../../lib/test-setup/tauri";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

function mountMain() {
  const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  // App.svelte mounts the one context menu next to Main; mirror that here.
  render(ContextMenu);
  return view;
}

function dialogRow(title: string): HTMLButtonElement {
  const row = [...document.querySelectorAll<HTMLButtonElement>("button.dialog")].find(
    // Compact rows carry the name in the title attribute, not as text.
    (button) => button.textContent?.includes(title) || button.title === title,
  );
  if (!row) throw new Error(`dialog row "${title}" is not rendered`);
  return row;
}

async function openChat(title: string) {
  await fireEvent.click(dialogRow(title));
  await settle();
}

/** Opens the row's context menu and runs one item, as a right-click would. */
async function runRowMenuItem(rowTitle: string, label: string) {
  await fireEvent.contextMenu(dialogRow(rowTitle));
  await settle();
  await fireEvent.click(screen.getByRole("menuitem", { name: label }));
  await settle();
}

function pressKey(init: KeyboardEventInit) {
  fireEvent.keyDown(window, init);
  flushSync();
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }) },
  });
});

// vitest globals are off, so testing-library does not auto-clean: without
// this, earlier tests' window keydown listeners swallow later tests' keys.
afterEach(() => {
  cleanup();
});

describe("modal overlays own the keyboard", () => {
  it("Ctrl+Tab does not switch chats while a Confirm is open", async () => {
    mountMain();
    await settle();
    await openChat("Alice");
    await runRowMenuItem("Alice", "Удалить чат");
    expect(document.querySelector(".confirm")).not.toBeNull();

    pressKey({ key: "Tab", code: "Tab", ctrlKey: true });
    await settle();

    expect(dialogRow("Alice").classList.contains("active")).toBe(true);
    expect(document.querySelector(".confirm")).not.toBeNull();
  });

  it("Ctrl+Tab still switches chats when no modal is open", async () => {
    mountMain();
    await settle();
    await openChat("Alice");

    pressKey({ key: "Tab", code: "Tab", ctrlKey: true });
    await settle();

    expect(dialogRow("Bob").classList.contains("active")).toBe(true);
  });

  it("Ctrl+F does not open chat search while a Confirm is open", async () => {
    mountMain();
    await settle();
    await openChat("Alice");
    await runRowMenuItem("Alice", "Удалить чат");
    expect(document.querySelector(".confirm")).not.toBeNull();

    pressKey({ key: "f", code: "KeyF", ctrlKey: true });
    await settle();

    expect(document.querySelector(".chat-search")).toBeNull();
  });

  it("Escape with the recorder open cancels the recording, not the chat", async () => {
    mountMain();
    await settle();
    await openChat("Alice");
    await fireEvent.click(screen.getByRole("button", { name: "Записать голосовое" }));
    await settle();
    expect(document.querySelector(".recorder")).not.toBeNull();

    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    // One layer peeled: the recorder closed itself, the chat stays open.
    expect(document.querySelector(".recorder")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
    expect(dialogRow("Alice").classList.contains("active")).toBe(true);
  });

  it("Escape with the revisions overlay open closes it, not the chat", async () => {
    const edited = makeMessage(1, { peerId: 7, edited: true });
    stubCommand("cached_history", () => [edited]);
    stubCommand("history", () => [edited]);
    stubCommand("message_revisions", () => []);
    mountMain();
    await settle();
    await openChat("Alice");
    await fireEvent.contextMenu(messageElement(1));
    await settle();
    await fireEvent.click(screen.getByRole("menuitem", { name: "История правок" }));
    await settle();
    expect(document.querySelector(".revisions")).not.toBeNull();

    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    expect(document.querySelector(".revisions")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
  });

  it("Escape with the compact search open closes the search, not the chat", async () => {
    localStorage.setItem("project_alpha.sidebarWidth", "76");
    mountMain();
    await settle();
    await openChat("Alice");
    await fireEvent.click(screen.getByRole("button", { name: "Поиск" }));
    await settle();
    const searchInput = document.querySelector(".compact-search input");
    expect(searchInput).not.toBeNull();

    // Escape originates in the focused search input and bubbles to window.
    fireEvent.keyDown(searchInput as Element, { key: "Escape", code: "Escape" });
    flushSync();
    await settle();

    expect(document.querySelector(".compact-search")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
  });

  it("Escape closes the compact search even when focus left its input", async () => {
    localStorage.setItem("project_alpha.sidebarWidth", "76");
    mountMain();
    await settle();
    await openChat("Alice");
    await fireEvent.click(screen.getByRole("button", { name: "Поиск" }));
    await settle();
    expect(document.querySelector(".compact-search")).not.toBeNull();

    // Focus stays on the chat (or anywhere outside the input); the global
    // capture handler must still peel the compact search (LOW-4).
    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    expect(document.querySelector(".compact-search")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
  });

  it("Escape closes the overlay info panel while a chat is open", async () => {
    // final-accept HIGH-1: Chat's new capture handler used to cancel compose
    // and stop the key before InfoPanel's bubble handler could close the panel.
    stubCommand("peer_info", () => ({
      id: 7, kind: "user", title: "Alice", photoId: null, username: null, phone: null,
      about: "", members: null, online: null, birthday: null, commonChats: null,
      inviteLink: null, muted: false, media: [], telegramWarnings: null,
    }));
    stubCommand("contact_last_seen", () => null);
    mountMain();
    await settle();
    await openChat("Alice");
    await runRowMenuItem("Alice", "Информация");
    await settle();
    expect(document.querySelector(".panel:not(.docked)")).not.toBeNull();

    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    expect(document.querySelector(".panel")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
    expect(dialogRow("Alice").classList.contains("active")).toBe(true);
  });

  it("allows dragging and restoring the chat list sidebar well beyond 460px and preserves preference on no-movement click", async () => {
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
    localStorage.setItem("project_alpha.infoDocked", "0");
    localStorage.setItem("project_alpha.sidebarWidth", "820");
    try {
      mountMain();
      await settle();
      const grip = document.querySelector<HTMLElement>(".grip");
      expect(grip).not.toBeNull();
      expect(Number(grip!.getAttribute("aria-valuenow"))).toBe(820);
      expect(Number(grip!.getAttribute("aria-valuemax"))).toBeGreaterThan(820);

      // Drag grip further right to 900px (floating inset = 8px -> clientX = 908).
      await fireEvent.pointerDown(grip!, { button: 0, pointerId: 1, clientX: 828 });
      await fireEvent.pointerMove(grip!, { pointerId: 1, clientX: 908 });
      await fireEvent.pointerUp(grip!, { pointerId: 1, clientX: 908 });
      await settle();
      expect(Number(grip!.getAttribute("aria-valuenow"))).toBe(900);
      expect(localStorage.getItem("project_alpha.sidebarWidth")).toBe("900");

      // Shrink window so 900px is clamped, then click grip without moving — saved 900px must survive.
      Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true, writable: true });
      window.dispatchEvent(new Event("resize"));
      await settle();
      expect(Number(grip!.getAttribute("aria-valuenow"))).toBeLessThan(900);
      await fireEvent.pointerDown(grip!, { button: 0, pointerId: 2, clientX: 600 });
      await fireEvent.pointerUp(grip!, { pointerId: 2, clientX: 600 });
      await settle();
      expect(localStorage.getItem("project_alpha.sidebarWidth")).toBe("900");
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true, writable: true });
    }
  });
});

describe("Chat layers under an emoji picker", () => {
  it("Escape closes the picker and keeps the pending reply", async () => {
    const view = mountChat({ slot: "111", dialog: { id: 7 }, cached: [makeMessage(1)] });
    await settle();
    // No ContextMenu component here: run the item straight from the menu state.
    messageMenuAction(1, "Ответить");
    await settle();
    expect(document.querySelector(".compose-bar")).not.toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Эмодзи" }));
    await settle();
    expect(document.querySelector(".emoji-panel")).not.toBeNull();

    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    expect(document.querySelector(".emoji-panel")).toBeNull();
    expect(document.querySelector(".compose-bar")).not.toBeNull();
    view.unmount();
  });
});