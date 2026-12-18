import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import type { AccountInfo } from "../../lib/ipc";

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
  stubCommand("accounts_logout", () => ({ stage: "ready", me }));
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  // App.svelte mounts the one context menu next to Main; mirror that here.
  render(ContextMenu);
  return view;
}

async function openDrawer() {
  await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
  await settle();
  expect(document.querySelector(".drawer")).not.toBeNull();
}

/** Bob's ✕ button: the second account row, not the active one. */
function bobLeaveButton(): HTMLButtonElement {
  const buttons = screen.getAllByRole("button", { name: "Выйти из аккаунта" });
  const button = buttons.find((candidate) =>
    candidate.closest(".account")?.textContent?.includes("Bob"),
  ) as HTMLButtonElement | undefined;
  if (!button) throw new Error("Bob's leave button is not rendered");
  return button;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("drawer logout confirmation (N-09)", () => {
  it("keeps the current account list when an older request resolves last", async () => {
    const initial = deferredInvoke<AccountInfo[]>("accounts_list");
    mountMain();
    await settle();
    await openDrawer();
    expect(callsOf("accounts_list").length).toBeGreaterThan(1);
    expect(bobLeaveButton()).toBeDefined();
    initial.resolve([accounts[0]]);
    await settle();
    expect(bobLeaveButton()).toBeDefined();
  });

  it("accepts an older valid account list when the newer request fails", async () => {
    const initial = deferredInvoke<AccountInfo[]>("accounts_list");
    mountMain();
    await settle();
    stubCommand("accounts_list", () => { throw new Error("offline"); });
    await openDrawer();
    expect(callsOf("accounts_list").length).toBeGreaterThan(1);
    initial.resolve(accounts);
    await settle();
    expect(bobLeaveButton()).toBeDefined();
  });

  it("does not overwrite newer drafts after a delayed logout cleanup finishes", async () => {
    const key = "project_alpha.drafts";
    localStorage.setItem(key, JSON.stringify({ "42:7": "original", "777:7": "removed" }));
    const wipe = deferredInvoke("secret_wipe_slot");
    const view = mountMain();
    await settle();
    await openDrawer();
    await fireEvent.click(bobLeaveButton());
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    await fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Выйти" }));
    await vi.waitFor(() => expect(callsOf("secret_wipe_slot")).toHaveLength(1));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ "42:7": "original" });
    view.unmount();
    localStorage.setItem(key, JSON.stringify({ "42:7": "newer" }));
    wipe.resolve(0);
    await settle();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ "42:7": "newer" });
  });

  it("confirms before logging out from the cross button, cancel changes nothing", async () => {
    mountMain();
    await settle();
    await openDrawer();

    await fireEvent.click(bobLeaveButton());
    flushSync();
    const dialog = screen.getByRole("alertdialog");
    expect(callsOf("accounts_logout")).toHaveLength(0);
    // The warning names the consequence, as the Settings sign-out does.
    expect(dialog.textContent).toContain("Сессия и кэш");

    await fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
    flushSync();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsOf("accounts_logout")).toHaveLength(0);
    // Cancel keeps the drawer open: nothing was logged out.
    expect(document.querySelector(".drawer")).not.toBeNull();

    await fireEvent.click(bobLeaveButton());
    flushSync();
    await fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Выйти" }),
    );
    await vi.waitFor(() => expect(callsOf("accounts_logout")).toHaveLength(1));
    expect(callsOf("accounts_logout")[0].args[0]).toEqual({ slot: "777" });
  });

  it("confirms before logging out from the account context menu", async () => {
    mountMain();
    await settle();
    await openDrawer();

    const row = document.querySelector(".drawer .account:not(.active)") as HTMLElement;
    expect(row?.textContent).toContain("Bob");
    await fireEvent.contextMenu(row);
    await settle();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Выйти из аккаунта" }));
    flushSync();

    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(callsOf("accounts_logout")).toHaveLength(0);

    await fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Выйти" }),
    );
    await vi.waitFor(() => expect(callsOf("accounts_logout")).toHaveLength(1));
    expect(callsOf("accounts_logout")[0].args[0]).toEqual({ slot: "777" });
  });

  it("Escape cancels the logout confirm and keeps the drawer", async () => {
    mountMain();
    await settle();
    await openDrawer();

    await fireEvent.click(bobLeaveButton());
    flushSync();
    expect(screen.getByRole("alertdialog")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    flushSync();
    await settle();

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.querySelector(".drawer")).not.toBeNull();
    expect(callsOf("accounts_logout")).toHaveLength(0);
  });
});