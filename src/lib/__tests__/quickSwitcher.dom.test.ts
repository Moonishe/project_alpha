import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import QuickSwitcherModal from "../QuickSwitcherModal.svelte";
import type { AccountInfo, Dialog, Folder } from "../ipc";
import { makeDialog } from "../test-setup/fixtures";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function makeFolder(id: number, title: string): Folder {
  return {
    id,
    title,
    emoticon: null,
    contacts: false,
    nonContacts: false,
    groups: false,
    channels: false,
    bots: false,
    excludeMuted: false,
    excludeRead: false,
    excludeArchived: false,
    include: [],
    pinnedPeers: [],
    exclude: [],
  };
}

function makeAccount(overrides: Partial<AccountInfo> = {}): AccountInfo {
  return {
    slot: "1",
    userId: 1,
    name: "Основной аккаунт",
    username: "main_user",
    phone: "+79001112233",
    photoId: null,
    unread: 0,
    online: true,
    ...overrides,
  };
}

type DialogWithUsername = Dialog & { username?: string | null };

function createFixtures() {
  const dialogs: DialogWithUsername[] = [
    makeDialog({ id: 101, title: "Алиса Волкова", lastText: "Увидимся завтра" }),
    {
      ...makeDialog({ id: 102, title: "Bob Builder", lastText: "PR готов" }),
      username: "bob_dev",
    },
    makeDialog({ id: 103, kind: "group", title: "Команда разработки", lastText: "Релиз 2.0" }),
  ];

  const folders: Folder[] = [
    makeFolder(10, "Работа"),
    makeFolder(20, "Новости"),
  ];

  const accounts: AccountInfo[] = [
    makeAccount({ slot: "1", userId: 1, name: "Личный профиль", username: "personal", unread: 3 }),
    makeAccount({ slot: "2", userId: 2, name: "Рабочий аккаунт", username: "work_acc", online: false }),
  ];

  return { dialogs, folders, accounts };
}

function mountQuickSwitcher() {
  const { dialogs, folders, accounts } = createFixtures();
  const callbacks = {
    onclose: vi.fn<() => void>(),
    onopenchat: vi.fn<(peerId: number) => void>(),
    onselectfolder: vi.fn<(id: number | null) => void>(),
    onswitchaccount: vi.fn<(account: AccountInfo) => void>(),
    onopensaved: vi.fn<() => void>(),
    onopensettings: vi.fn<() => void>(),
    onopencontacts: vi.fn<() => void>(),
    onopencleaner: vi.fn<() => void>(),
    ontoggletheme: vi.fn<() => void>(),
  };

  const view = render(QuickSwitcherModal, {
    props: {
      dialogs,
      folders,
      accounts,
      activeSlot: "1",
      theme: "dark",
      ...callbacks,
    },
  });

  return { view, dialogs, folders, accounts, callbacks };
}

function optionTitles(): string[] {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="option"] .qs-title')].map(
    (el) => el.textContent?.trim() ?? "",
  );
}

function activeOptionTitle(): string | null {
  const active = document.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]');
  return active?.querySelector(".qs-title")?.textContent?.trim() ?? null;
}

async function typeQuery(value: string): Promise<HTMLInputElement> {
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  await fireEvent.input(input, { target: { value } });
  await settle();
  return input;
}

async function pressKey(key: string): Promise<KeyboardEvent> {
  const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  input.dispatchEvent(event);
  await settle();
  return event;
}

afterEach(() => {
  cleanup();
});

describe("QuickSwitcherModal instant filtering", () => {
  it("filters dialogs by title and by @username", async () => {
    mountQuickSwitcher();
    await settle();

    await typeQuery("Алиса");
    expect(optionTitles()).toEqual(["Алиса Волкова"]);

    await typeQuery("@bob_dev");
    expect(optionTitles()).toEqual(["Bob Builder"]);
    expect(document.querySelector('[role="option"] .qs-sub')?.textContent?.trim()).toBe("@bob_dev");
  });

  it("filters folders by folder name", async () => {
    mountQuickSwitcher();
    await settle();

    await typeQuery("Работа");
    const titles = optionTitles();
    expect(titles).toContain("Работа");
    expect(titles).not.toContain("Новости");
    expect(titles).not.toContain("Все чаты");
  });

  it("filters connected accounts by account name", async () => {
    mountQuickSwitcher();
    await settle();

    await typeQuery("Рабочий");
    expect(optionTitles()).toEqual(["Рабочий аккаунт"]);
    expect(document.querySelector(".qs-section")?.textContent?.trim()).toBe("Аккаунты");
  });

  it("surfaces matching quick commands for 'Настройки' and 'Избранное'", async () => {
    mountQuickSwitcher();
    await settle();

    await typeQuery("Настройки");
    expect(optionTitles()).toEqual(["Настройки"]);

    await typeQuery("Избранное");
    expect(optionTitles()).toEqual(["Избранное"]);
  });
});

describe("QuickSwitcherModal keyboard navigation", () => {
  it("moves active selection with ArrowDown/ArrowUp and invokes onopenchat on Enter", async () => {
    const { callbacks } = mountQuickSwitcher();
    await settle();

    // Filter to two matching items: "Команда разработки" (dialog) and "Контакты" (command) or two dialogs via shared text
    await typeQuery("PR готов");
    expect(optionTitles()).toEqual(["Bob Builder"]);
    expect(activeOptionTitle()).toBe("Bob Builder");

    await typeQuery("");
    // On empty query: commands (5) + folders (3) + accounts (2) + dialogs (3)
    const allTitles = optionTitles();
    const firstDialogIdx = allTitles.indexOf("Алиса Волкова");
    expect(firstDialogIdx).toBeGreaterThan(0);

    // Move down to the second dialog ("Bob Builder") then up back to "Алиса Волкова"
    for (let i = 0; i < firstDialogIdx + 1; i += 1) {
      await pressKey("ArrowDown");
    }
    expect(activeOptionTitle()).toBe("Bob Builder");

    await pressKey("ArrowUp");
    expect(activeOptionTitle()).toBe("Алиса Волкова");

    await pressKey("Enter");
    expect(callbacks.onopenchat).toHaveBeenCalledTimes(1);
    expect(callbacks.onopenchat).toHaveBeenCalledWith(101);
  });

  it("invokes onselectfolder, onswitchaccount, and onopensettings via Arrow keys + Enter", async () => {
    const { accounts, callbacks } = mountQuickSwitcher();
    await settle();

    // Select folder via keyboard
    await typeQuery("Новости");
    expect(optionTitles()).toEqual(["Новости"]);
    await pressKey("Enter");
    expect(callbacks.onselectfolder).toHaveBeenCalledWith(20);

    // Select account via ArrowDown/ArrowUp + Enter
    await typeQuery("Личный");
    expect(optionTitles()).toEqual(["Личный профиль"]);
    await pressKey("ArrowDown"); // wraps on single item
    await pressKey("Enter");
    expect(callbacks.onswitchaccount).toHaveBeenCalledWith(accounts[0]);

    // Select command via keyboard: ArrowDown moves to second item ("Избранное" -> "Настройки") when unfiltered
    await typeQuery("");
    expect(activeOptionTitle()).toBe("Избранное");
    await pressKey("ArrowDown");
    expect(activeOptionTitle()).toBe("Настройки");
    await pressKey("Enter");
    expect(callbacks.onopensettings).toHaveBeenCalledTimes(1);
  });

  it("calls onclose when Escape is pressed", async () => {
    const { callbacks } = mountQuickSwitcher();
    await settle();

    const event = await pressKey("Escape");
    expect(event.defaultPrevented).toBe(true);
    expect(callbacks.onclose).toHaveBeenCalledTimes(1);
  });
});
