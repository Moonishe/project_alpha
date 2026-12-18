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
import { settings } from "../../lib/settings.svelte";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

const accounts: AccountInfo[] = [
  { slot: "42", userId: 42, name: "Alice", username: null, phone: null, photoId: null, unread: 0, online: true },
  { slot: "777", userId: 777, name: "Bob", username: null, phone: null, photoId: null, unread: 3, online: false },
];

type DrawerUser = Pick<AccountInfo, "name" | "username" | "phone" | "photoId"> & { id: number };

function mountMain(person: DrawerUser = me, sessions = accounts) {
  stubCommand("cached_dialogs", () => []);
  stubCommand("load_dialogs", () => ({ dialogs: [], done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => sessions);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  const view = render(Main, { props: { me: person, onstate: vi.fn() } });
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

async function openDrawer(person: DrawerUser = me, sessions = accounts) {
  mountMain(person, sessions);
  await settle();
  const opener = screen.getByRole("button", { name: "Меню" });
  opener.focus();
  await fireEvent.click(opener);
  await settle();
  const drawer = screen.getByRole("navigation", { name: "Меню" });
  return { opener, drawer };
}

describe("Drawer keyboard navigation", () => {
  it("clears the settings search before returning to the chat list", async () => {
    const { drawer, opener } = await openDrawer();
    await fireEvent.click(drawer.querySelector(".settings-btn")!);
    const input = await screen.findByRole("searchbox", { name: "Поиск по настройкам" }, { timeout: 6_000 });
    await fireEvent.input(input, { target: { value: "уведомления" } });
    expect((input as HTMLInputElement).value).toBe("уведомления");
    await fireEvent.keyDown(input, { key: "Escape" });
    await settle();
    expect(input.isConnected).toBe(true);
    expect((input as HTMLInputElement).value).toBe("");
    await fireEvent.keyDown(input, { key: "Escape" });
    await settle();
    expect(input.isConnected).toBe(false);
    expect(document.activeElement === opener).toBe(true);
  }, 10_000);

  it("leaves Escape to the active input method and respects earlier handlers", async () => {
    const { drawer } = await openDrawer();
    await fireEvent.keyDown(drawer, { key: "Escape", isComposing: true });
    expect(drawer.isConnected).toBe(true);
    await fireEvent.keyDown(drawer, { key: "Escape", keyCode: 229 });
    expect(drawer.isConnected).toBe(true);
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    await fireEvent(drawer, handled);
    expect(drawer.isConnected).toBe(true);
  });

  it("captures focus, loops Tab at its edges, then returns to the opener", async () => {
    const { drawer, opener } = await openDrawer();
    expect(document.activeElement === drawer).toBe(true);
    const first = drawer.querySelector<HTMLElement>("button")!;
    const last = drawer.querySelector<HTMLElement>(".version")!;
    await fireEvent.keyDown(drawer, { key: "Tab" });
    expect(document.activeElement === first).toBe(true);
    await fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement === last).toBe(true);
    await fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement === first).toBe(true);
    pressEscape();
    await settle();
    expect(document.activeElement === opener).toBe(true);
  });

  it("navigates sections, opens More, and collapses it without losing focus", async () => {
    const { drawer } = await openDrawer();
    await fireEvent.keyDown(drawer, { key: "ArrowDown" });
    expect(document.activeElement?.textContent?.trim()).toBe("Мой профиль");
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement?.textContent?.trim()).toBe("Избранное");
    const more = drawer.querySelector<HTMLButtonElement>(".drawer-more-toggle")!;
    more.focus();
    await fireEvent.keyDown(more, { key: "ArrowRight" });
    await settle();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.closest(".drawer-more-group")).toBeTruthy();
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement === more).toBe(true);
    await fireEvent.keyDown(more, { key: "End" });
    expect(document.activeElement?.classList.contains("saver-icon-btn")).toBe(true);
    await fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement?.textContent?.trim()).toBe("Мой профиль");
  });

  it("masks profiles and account tooltips when streamer mode changes while open", async () => {
    const previous = settings.streamerMode;
    try {
      const { drawer } = await openDrawer();
      settings.streamerMode = true;
      await settle();
      const header = drawer.querySelector<HTMLElement>(".profile-head")!;
      const accounts = drawer.querySelector<HTMLElement>(".accounts-list")!;
      expect(header.querySelector(".drawer-id-pill, .drawer-phone-btn, img")).toBeNull();
      expect(header.innerHTML).not.toMatch(/Alice|Скопировать ID/);
      expect(accounts.innerHTML).not.toMatch(/Alice|Bob/);
      expect(accounts.querySelector("img")).toBeNull();
      expect(accounts.querySelector(".account:not(.active)")?.getAttribute("title")).toBe("Аккаунт 2");
      expect(accounts.querySelector(".account:not(.active) .account-leave")?.getAttribute("title")).toContain("Аккаунт 2");
      settings.streamerMode = false;
      await settle();
      expect(header.textContent).toContain("Alice");
      expect(accounts.querySelector(".account:not(.active)")?.getAttribute("title")).toBe("Bob");
    } finally {
      settings.streamerMode = previous;
    }
  });

  it("keeps vertical scrolling native, navigates sessions with arrows, and shows unread totals when folded", async () => {
    const { drawer } = await openDrawer();
    const list = drawer.querySelector<HTMLElement>(".accounts-list")!;
    const toggle = drawer.querySelector<HTMLButtonElement>(".accounts-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    Object.defineProperties(list, { scrollHeight: { value: 480 }, clientHeight: { value: 200 } });
    for (const deltaY of [-120, 120]) {
      const wheel = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
      list.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(false);
      expect(list.scrollLeft).toBe(0);
    }
    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(list.isConnected).toBe(false);
    expect(toggle.querySelector(".account-unread")?.textContent?.trim()).toBe("3");
    toggle.focus();
    await fireEvent.keyDown(toggle, { key: "ArrowRight" });
    await settle();
    const [active, other] = drawer.querySelectorAll<HTMLButtonElement>(".account-switch");
    expect(document.activeElement === active).toBe(true);
    await fireEvent.keyDown(active, { key: "ArrowDown" });
    expect(document.activeElement === other).toBe(true);
    await fireEvent.keyDown(other, { key: "Home" });
    expect(document.activeElement === active).toBe(true);
    await fireEvent.keyDown(active, { key: "End" });
    expect(document.activeElement === other).toBe(true);
  });

  it("uses the public handle for an unreadable name and keeps one session compact until requested", async () => {
    const person = { ...me, name: "□□", username: "example_handle" };
    const { drawer, opener } = await openDrawer(person, [{ ...accounts[0], ...person }]);
    expect(drawer.querySelector(".name")?.textContent).toBe("@example_handle");
    expect(drawer.querySelector(".drawer-qr")?.getAttribute("aria-label")).toBe("QR-код профиля");
    expect(drawer.querySelector(".accounts-list")).toBeNull();
    expect(drawer.querySelector(".add-account")).toBeTruthy();
    const toggle = drawer.querySelector<HTMLButtonElement>(".accounts-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(toggle);
    expect(drawer.querySelector(".account-leave")).toBeTruthy();
    expect(drawer.querySelector(".account-name")?.textContent).toBe("Текущий аккаунт");
    await fireEvent.click(drawer.querySelector(".drawer-close")!);
    await settle();
    expect(drawer.isConnected).toBe(false);
    expect(document.activeElement === opener).toBe(true);
  });

  it("moves between shortcuts with left and right arrows without opening more sections", async () => {
    const { drawer } = await openDrawer();
    const [profile, saved] = drawer.querySelectorAll<HTMLButtonElement>(".drawer-shortcuts button");
    profile.focus();
    await fireEvent.keyDown(profile, { key: "ArrowRight" });
    expect(document.activeElement === saved).toBe(true);
    await fireEvent.keyDown(saved, { key: "ArrowLeft" });
    expect(document.activeElement === profile).toBe(true);
    expect(drawer.querySelector(".drawer-more-group")).toBeNull();
  });

  it("keeps account switching and sign out on separate buttons", async () => {
    const { drawer, opener } = await openDrawer();
    expect(drawer.querySelector('[role="button"] button')).toBeNull();
    const [active, other] = drawer.querySelectorAll<HTMLButtonElement>(".account-switch");
    active.focus();
    await fireEvent.keyDown(active, { key: "ArrowRight" });
    expect(document.activeElement === other).toBe(true);
    await fireEvent.keyDown(other, { key: "ArrowLeft" });
    expect(document.activeElement === active).toBe(true);
    await fireEvent.click(active);
    await settle();
    expect(document.activeElement === opener).toBe(true);
  });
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
    const account = row!.querySelector<HTMLButtonElement>(".account-switch")!;
    account.focus();
    await fireEvent.contextMenu(account);
    await settle();
    expect(screen.getByRole("menuitem", { name: "Выйти из аккаунта" })).toBeTruthy();
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });

    pressEscape();
    await settle();
    // The menu owned the first Escape; the drawer underneath must survive.
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement === account).toBe(true);
    expect(document.querySelector(".drawer")).not.toBeNull();

    pressEscape();
    await settle();
    expect(document.querySelector(".drawer")).toBeNull();
  });
});