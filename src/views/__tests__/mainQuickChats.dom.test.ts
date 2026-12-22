import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { makeDialog, makeSettings } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import { settings } from "../../lib/settings.svelte";
import { closeMenu } from "../../lib/menu.svelte";

const initialWidth = window.innerWidth;
const me = { id: 42, name: "Test", username: null, phone: null, photoId: null };
const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })];
function chip(id: number) {
  return document.querySelector<HTMLButtonElement>(`[data-dock-id="${id}"]`)!;
}

function resize(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  window.dispatchEvent(new Event("resize"));
}

async function setup(width: number, dock = 600) {
  resize(width);
  localStorage.setItem("project_alpha.infoWidth", String(dock));
  localStorage.setItem("project_alpha.sidebarWidth", "360");
  render(Main, { props: { me, onstate: vi.fn() } });
  render(ContextMenu);
  await settle();
  await fireEvent.click(chip(7));
  await settle();
}

async function split() {
  await fireEvent(chip(9), new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
  await settle();
}

beforeEach(() => {
  localStorage.clear();
  settings.quickChatsBarEnabled = true;
  settings.quickChatsBarShowNames = true;
  settings.quickChatsBarPeersBySlot = { "42": [7, 11, 9] };
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("peer_info", { id: 7, kind: "user", title: "Alice", about: "", media: [] });
  stubCommand("contact_last_seen", null);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
});

afterEach(() => {
  cleanup();
  closeMenu();
  resize(initialWidth);
  localStorage.clear();
});

describe("chat translation preferences", () => {
  const toggle = (index = 0) => document.querySelectorAll<HTMLButtonElement>('[aria-label="Автоперевод чата"]')[index];
  const snapshot = (revision: number, peers: number[]) => makeSettings({ revision, autoTranslateChatsBySlot: { "42": peers } });

  beforeEach(() => stubCommand("get_settings", snapshot(1, [])));

  it("persists a response delivered after navigating to another peer", async () => {
    await setup(1120);
    const save = deferredInvoke("toggle_chat_auto_translate");
    await fireEvent.click(toggle());
    await fireEvent.click(chip(9));
    await settle();
    save.resolve(snapshot(2, [7]));
    await settle();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(chip(7));
    await settle();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("serializes consecutive edits and restores the last committed value after a failure", async () => {
    await setup(1120);
    const first = deferredInvoke("toggle_chat_auto_translate");
    const second = deferredInvoke("toggle_chat_auto_translate");
    await fireEvent.click(toggle());
    await fireEvent.click(toggle());
    expect.soft(callsOf("toggle_chat_auto_translate")).toHaveLength(1);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    first.resolve(snapshot(2, [7]));
    await settle();
    expect(callsOf("toggle_chat_auto_translate").map(c => c.args[0])).toEqual([
      { slot: "42", peerId: 7, enabled: true }, { slot: "42", peerId: 7, enabled: false },
    ]);
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    second.reject({ code: "WRITE_FAILED" });
    await settle();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(chip(9));
    await fireEvent.click(chip(7));
    await settle();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps per-peer intent across remounts without blocking the other pane", async () => {
    await setup(1250);
    const first = deferredInvoke("toggle_chat_auto_translate");
    const other = deferredInvoke("toggle_chat_auto_translate");
    await fireEvent.click(toggle());
    await fireEvent.click(chip(9));
    await settle();
    await fireEvent.click(toggle());
    expect(callsOf("toggle_chat_auto_translate")).toHaveLength(2);
    await fireEvent.click(chip(7));
    await split();
    expect.soft(toggle().getAttribute("aria-pressed")).toBe("true");
    expect.soft(toggle(1).getAttribute("aria-pressed")).toBe("true");
    other.resolve(snapshot(3, [7, 9]));
    await settle();
    first.resolve(snapshot(2, [7]));
    await settle();
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    expect(toggle(1).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("pending spoiler toggles", () => {
  const preview = () => document.querySelector<HTMLElement>('[data-dialog-id="7"] .preview')!;
  async function togglePreview() {
    await fireEvent.contextMenu(document.querySelector<HTMLElement>('[data-dialog-id="7"]')!);
    await settle();
    const item = screen.getByText(/Показать превью чата|Скрыть превью спойлером/);
    await fireEvent.click(item);
    await settle();
  }
  it("blurs immediately, serializes an undo, and keeps the preview covered until confirmation", async () => {
    await setup(1120);
    const hide = deferredInvoke("toggle_spoiler_chat");
    const reveal = deferredInvoke("toggle_spoiler_chat");
    await togglePreview();
    expect.soft(preview().classList.contains("spoiler-blur")).toBe(true);
    await togglePreview();
    expect.soft(preview().classList.contains("spoiler-blur")).toBe(true);
    expect.soft(callsOf("toggle_spoiler_chat")).toHaveLength(1);
    hide.resolve(makeSettings({ revision: 2, spoilerChatsBySlot: { "42": [7] } }));
    await settle();
    expect(preview().classList.contains("spoiler-blur")).toBe(true);
    expect.soft(callsOf("toggle_spoiler_chat").map(c => c.args[0])).toEqual([
      { slot: "42", peerId: 7, enabled: true }, { slot: "42", peerId: 7, enabled: false },
    ]);
    reveal.resolve(makeSettings({ revision: 3 }));
    await settle();
    expect(preview().classList.contains("spoiler-blur")).toBe(false);
  });
});

describe("composer selection in the active pane", () => {
  it.each([0, 1])("collapses the selection without closing pane %i or removing its draft", async (pane) => {
    await setup(1250);
    if (pane) await split();
    const box = document.querySelectorAll<HTMLTextAreaElement>("footer textarea")[pane];
    box.focus();
    await fireEvent.input(box, { target: { value: "До встречи!" } });
    box.setSelectionRange(3, 10);
    await fireEvent.select(box);
    await settle();
    expect(document.querySelector(".composer-selection-menu")).toBeTruthy();
    await fireEvent.keyDown(box, { key: "Escape", isComposing: true });
    await fireEvent.keyDown(box, { key: "Escape", repeat: true });
    expect(document.querySelector(".composer-selection-menu")).toBeTruthy();
    await fireEvent.keyDown(box, { key: "Escape" });
    await settle();
    expect(box.isConnected).toBe(true);
    expect(document.activeElement).toBe(box);
    expect(document.querySelector(".composer-selection-menu")).toBeNull();
    expect(box.selectionStart).toBe(box.selectionEnd);
    expect(box.value).toBe("До встречи!");
    await fireEvent.keyDown(box, { key: "Escape" });
    await settle();
    if (pane === 0) {
      expect(box.isConnected).toBe(true);
      expect(box.closest<HTMLElement>(".primary-chat-host")?.inert).toBe(true);
    } else {
      expect(box.isConnected).toBe(false);
    }
  });
});

describe("quick chat layout", () => {
  it.each([920, 1024, 1032, 1360, 1490, 1700])("opens two usable panes at %i and restores the requested widths", async (width) => {
    await setup(width, 760);
    await split();
    const grip = screen.getByRole("separator", { name: "Ширина второго чата" });
    await fireEvent.keyDown(grip, { key: "End" });
    await settle();
    const columns = document.querySelector<HTMLElement>(".layout")!.style.gridTemplateColumns.split(" ");
    const floating = document.querySelector(".layout.floating") !== null;
    const dock = Number.parseInt(columns[2] || "0", 10);
    const stage = width - Number.parseInt(columns[0], 10) - dock - (floating ? (dock ? 34 : 26) : 0);
    const second = Number(grip.getAttribute("aria-valuenow"));
    expect(second).toBeGreaterThanOrEqual(320);
    expect(stage - 6 - second).toBeGreaterThanOrEqual(320);
    expect(second).toBe(Number(grip.getAttribute("aria-valuemax")));
    await fireEvent.click(screen.getByRole("button", { name: "Закрыть второй чат" }));
    await settle();
    expect(localStorage.getItem("project_alpha.infoWidth")).toBe("760");
    expect(localStorage.getItem("project_alpha.sidebarWidth")).toBe("360");
    expect(document.querySelector<HTMLElement>(".layout")!.style.gridTemplateColumns).toMatch(/^360px /);
  });

  it("suspends the second pane on shrink and closes only it on Escape", async () => {
    await setup(1160);
    await split();
    expect(screen.getByTestId("split-chat-pane")).toBeTruthy();
    resize(850);
    await settle();
    expect(screen.queryByTestId("split-chat-pane")).toBeNull();
    resize(1160);
    await settle();
    expect(screen.getByTestId("split-chat-pane")).toBeTruthy();
    await fireEvent.keyDown(window, { key: "Escape" });
    await settle();
    expect(screen.queryByTestId("split-chat-pane")).toBeNull();
    expect(chip(7).getAttribute("aria-current")).toBe("page");
  });

  it("does not resurrect the secondary pane after opening that chat normally", async () => {
    await setup(1160);
    await split();
    await fireEvent.keyDown(window, { key: "2", altKey: true });
    await settle();
    expect(chip(9).getAttribute("aria-current")).toBe("page");
    await fireEvent.click(chip(7));
    await settle();
    expect(screen.queryByTestId("split-chat-pane")).toBeNull();
  });

  it("does not apply reorder shortcuts during composition or with an extra modifier", async () => {
    await setup(1160);
    for (const extra of [{ isComposing: true }, { ctrlKey: true }, { shiftKey: true }, { metaKey: true }]) {
      await fireEvent.keyDown(chip(7), { key: "ArrowRight", altKey: true, ...extra });
      expect(settings.quickChatsBarPeersBySlot["42"]).toEqual([7, 11, 9]);
    }
    await fireEvent.keyDown(chip(7), { key: "ArrowRight", altKey: true });
    await settle();
    expect(settings.quickChatsBarPeersBySlot["42"]).toEqual([9, 11, 7]);
    expect(document.activeElement).toBe(chip(7));
  });

  it.each([false, true])("keeps both texts across an immediate swap with previous drafts = %s", async (saved) => {
    if (saved) localStorage.setItem("project_alpha.drafts", JSON.stringify({ "42:7": "old a", "42:9": "old b" }));
    await setup(1420);
    await split();
    const field = (pane: string) => document.querySelector<HTMLTextAreaElement>(`.${pane}-pane footer textarea`)!;
    expect(field("primary").value).toBe(saved ? "old a" : "");
    expect(field("split").value).toBe(saved ? "old b" : "");
    await fireEvent.input(field("primary"), { target: { value: "new a" } });
    await fireEvent.input(field("split"), { target: { value: "new b" } });
    await fireEvent.click(screen.getByRole("button", { name: "Поменять чаты местами" }));
    await settle();
    expect([field("primary").value, field("split").value]).toEqual(["new b", "new a"]);
    await fireEvent.click(screen.getByRole("button", { name: "Поменять чаты местами" }));
    await settle();
    expect([field("primary").value, field("split").value]).toEqual(["new a", "new b"]);
    expect(JSON.parse(localStorage.getItem("project_alpha.drafts")!)).toMatchObject({ "42:7": "new a", "42:9": "new b" });
  });

  it("shows a scoped keyboard menu and an accessible label when names are hidden", async () => {
    settings.quickChatsBarShowNames = false;
    await setup(1120);
    const target = screen.getByRole("button", { name: "Bob" });
    expect(target).toBe(chip(9));
    expect(target.getAttribute("aria-keyshortcuts")).toContain("Alt+2");
    await fireEvent.contextMenu(target);
    await settle();
    settings.quickChatsBarPeersBySlot = { "42": [7, 11] };
    await settle();
    expect(chip(9)).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps the preferred profile size on a grip click when the split constrains the column", async () => {
    await setup(1490);
    await split();
    const target = screen.getByRole("separator", { name: "Ширина панели информации" });
    target.setPointerCapture = vi.fn();
    target.releasePointerCapture = vi.fn();
    expect(Number(target.getAttribute("aria-valuenow"))).toBeLessThan(600);
    await fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 1032 });
    await fireEvent.pointerMove(target, { pointerId: 1, clientX: 1032 });
    await fireEvent.pointerUp(target, { pointerId: 1, clientX: 1032 });
    expect(localStorage.getItem("project_alpha.infoWidth")).toBe("600");
  });

  it("dismisses an owned context menu when the quick bar is disabled", async () => {
    await setup(1160);
    await fireEvent.contextMenu(chip(9));
    await settle();
    expect(screen.getByRole("menuitem", { name: "Убрать из быстрой панели" })).toBeTruthy();
    settings.quickChatsBarEnabled = false;
    await settle();
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
