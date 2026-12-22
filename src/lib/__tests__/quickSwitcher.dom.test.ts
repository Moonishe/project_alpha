import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import QuickSwitcherModal from "../QuickSwitcherModal.svelte";
import type { AccountInfo, Dialog, Folder } from "../ipc";
import { settings } from "../settings.svelte";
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

  it("keeps the earliest ties after a late winner and refreshes the ranking when a title changes", async () => {
    const { view } = mountQuickSwitcher();
    const ties = Array.from({ length: 45 }, (_, i) =>
      makeDialog({ id: i + 200, title: "Team QZX " + String(i).padStart(2, "0"), lastText: "" }),
    );
    const winner = makeDialog({ id: 999, title: "QZX", lastText: "" });
    await view.rerender({ dialogs: [...ties, winner] });
    await typeQuery("qzx");
    expect(optionTitles()).toEqual(["QZX", ...ties.slice(0, 29).map(row => row.title)]);
    await view.rerender({ dialogs: [...ties, { ...winner, title: "Different" }] });
    await settle();
    expect(optionTitles()).toEqual(ties.slice(0, 30).map(row => row.title));
  });

  it("only reads off-page titles when starting a search, and drops them on clear", async () => {
    const { view } = mountQuickSwitcher();
    const rows = Array.from({ length: 30 }, (_, i) => makeDialog({ id: 200 + i, title: "Chat " + i }));
    const readTitle = vi.fn(() => "Other");
    const last = { ...makeDialog({ id: 999, lastText: "" }), get title() { return readTitle(); } };
    await view.rerender({ dialogs: [...rows, last] });
    expect(readTitle).not.toHaveBeenCalled();
    await typeQuery("qz");
    expect(readTitle).toHaveBeenCalled();
    readTitle.mockClear();
    await typeQuery("qzx");
    await typeQuery("");
    expect(readTitle).not.toHaveBeenCalled();
    await typeQuery("qz");
    expect(readTitle).toHaveBeenCalled();
  });

  it("keeps off-page streamer aliases stable across ranking and narrowing a query", async () => {
    const { view, callbacks } = mountQuickSwitcher();
    const rows = Array.from({ length: 55 }, (_, i) =>
      makeDialog({ id: i + 300, title: "QZX " + i, lastText: "private" }),
    );
    await view.rerender({ dialogs: [...rows, makeDialog({ id: 999, title: "QZX" })] });
    const previous = settings.streamerMode;
    try {
      settings.streamerMode = true;
      await settle();
      await typeQuery("qzx");
      expect(optionTitles()).toEqual(["Чат 56", ...Array.from({ length: 29 }, (_, i) => "Чат " + (i + 1))]);
      expect(view.container.textContent).not.toContain("private");
      await typeQuery("qzx 41");
      expect(optionTitles()).toEqual(["Чат 42"]);
      await pressKey("Enter");
      expect(callbacks.onopenchat).toHaveBeenCalledWith(rows[41].id);
    } finally {
      settings.streamerMode = previous;
    }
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

  it("explains a no-results query and offers a keyboard-accessible way to clear it", async () => {
    mountQuickSwitcher();
    await settle();

    const input = await typeQuery("точно-нет-такого");
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "По запросу «точно-нет-такого» ничего не найдено.",
    );

    const clear = document.querySelector<HTMLButtonElement>(".qs-clear");
    expect(clear).not.toBeNull();
    clear!.focus();
    await fireEvent.click(clear!);
    await settle();
    expect(input.value).toBe("");
    expect(document.querySelector(".qs-clear")).toBeNull();
  });
});

describe("QuickSwitcherModal keyboard navigation", () => {
  it("keeps focus in a newer switcher when the previous one unmounts", async () => {
    const trigger = document.body.appendChild(document.createElement("button"));
    try {
      trigger.focus();
      const first = mountQuickSwitcher().view;
      await settle();
      const second = mountQuickSwitcher().view;
      await settle();
      const input = second.container.querySelector("input");
      expect(document.activeElement).toBe(input);
      first.unmount();
      await settle();
      expect(document.activeElement).toBe(input);
    } finally {
      trigger.remove();
    }
  });

  it("keeps selection on the focused option when the pointer enters another row", async () => {
    mountQuickSwitcher();
    await settle();
    const items = document.querySelectorAll<HTMLButtonElement>('[role="option"]');
    items[1].focus();
    items[3].dispatchEvent(new Event("pointerenter"));
    await settle();
    expect(items[1].getAttribute("aria-selected")).toBe("true");
    items[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(items[2]);
  });

  it("cycles focus between the input and the last result with Tab", async () => {
    mountQuickSwitcher();
    await settle();
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    const items = document.querySelectorAll<HTMLButtonElement>('[role="option"]');
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
    expect(document.activeElement).toBe(items[items.length - 1]);
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement).toBe(input);
  });

  it("only scrolls the final selection after rapid arrow keys", async () => {
    mountQuickSwitcher();
    await settle();
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    const items = document.querySelectorAll<HTMLButtonElement>('[role="option"]');
    const skipped = vi.fn();
    const selected = vi.fn();
    items[1].scrollIntoView = skipped;
    items[2].scrollIntoView = selected;
    for (let i = 0; i < 2; i++) {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      flushSync();
    }
    await settle();
    expect(input.getAttribute("aria-activedescendant")).toBe(items[2].id);
    expect(skipped).not.toHaveBeenCalled();
    expect(selected).toHaveBeenCalledTimes(1);
  });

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
