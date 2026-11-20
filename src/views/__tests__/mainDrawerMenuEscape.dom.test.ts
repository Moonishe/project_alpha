import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import type { AccountInfo } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { stubCommand } from "../../lib/test-setup/tauri";
import ContextMenu from "../../lib/ContextMenu.svelte";
import Main from "../Main.svelte";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

const accounts: AccountInfo[] = [
  { slot: "42", userId: 42, name: "Alice", username: null, phone: null, photoId: null, unread: 0, online: true },
  { slot: "777", userId: 777, name: "Bob", username: null, phone: null, photoId: null, unread: 3, online: false },
];

function mountMain() {
  stubCommand("cached_dialogs", () => []);
  stubCommand("load_dialogs", () => ({ dialogs: [], done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => accounts);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  // App.svelte mounts the one context menu next to Main; mirror that here.
  render(ContextMenu);
  return view;
}

function pressEscape() {
  fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
  flushSync();
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("Escape peels the account menu before the drawer", () => {
  it("closes only the account context menu on the first key, the drawer on the second", async () => {
    mountMain();
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle();
    expect(document.querySelector(".drawer")).not.toBeNull();

    const row = document.querySelector<HTMLElement>(".drawer .account:not(.active)");
    expect(row?.textContent).toContain("Bob");
    await fireEvent.contextMenu(row!);
    await settle();
    expect(screen.getByRole("menuitem", { name: "Выйти из аккаунта" })).toBeTruthy();

    pressEscape();
    await settle();
    // The menu owned the first Escape; the drawer underneath must survive.
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.querySelector(".drawer")).not.toBeNull();

    pressEscape();
    await settle();
    expect(document.querySelector(".drawer")).toBeNull();
  });
});