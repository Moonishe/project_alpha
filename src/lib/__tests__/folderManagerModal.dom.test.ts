import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import FolderManagerModal from "../FolderManagerModal.svelte";
import folderManagerModalSource from "../FolderManagerModal.svelte?raw";
import { folderOrderKey } from "../folderOrder";
import type { Dialog, Folder } from "../ipc";
import { makeDialog } from "../test-setup/fixtures";
import { componentCss, declaration, ruleBody } from "../test-setup/styleCheck";
import { deferredInvoke, lastCallOf, resetTauriMock, stubCommand } from "../test-setup/tauri";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function makeFolder(id: number, overrides: Partial<Folder> = {}): Folder {
  return {
    id,
    title: `Папка ${id}`,
    emoticon: "📁",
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
    ...overrides,
  };
}

function sampleDialogs(): Dialog[] {
  return [
    makeDialog({ id: 101, title: "Алиса", contact: true }),
    makeDialog({ id: 102, title: "Рабочий чат", kind: "group", contact: false }),
    makeDialog({ id: 103, title: "Новости", kind: "channel", contact: false }),
  ];
}

function mountModal(overrides: Record<string, unknown> = {}) {
  const onupdated = vi.fn();
  const onclose = vi.fn();
  const rendered = render(FolderManagerModal, {
    props: {
      folders: [
        makeFolder(2, { title: "Работа", emoticon: "💼", groups: true }),
        makeFolder(3, { title: "Друзья", emoticon: "💬", contacts: true }),
      ],
      dialogs: sampleDialogs(),
      selfId: 1,
      slot: "acc1",
      onupdated,
      onclose,
      ...overrides,
    },
  });
  return { ...rendered, onupdated, onclose };
}

beforeEach(() => {
  localStorage.clear();
  resetTauriMock();
});

afterEach(() => {
  cleanup();
});

describe("FolderManagerModal", () => {
  it("searches cached chats with the main chat search result limit", async () => {
    const view = mountModal();
    await fireEvent.click(view.getByRole("button", { name: "Изменить папку «Работа»" }));

    await fireEvent.input(view.getByRole("searchbox"), { target: { value: "незагруженный чат" } });
    await settle();

    expect(lastCallOf("search_cached_dialogs")?.args[0]).toMatchObject({
      query: "незагруженный чат",
      slot: "acc1",
      limit: 150,
    });
  });

  it("offers matching Telegram chats that are absent from the local dialog cache", async () => {
    stubCommand("search_people", [{ id: 104, kind: "channel", title: "Редкий канал", photoId: null }]);
    const view = mountModal();
    await fireEvent.click(view.getByRole("button", { name: "Изменить папку «Работа»" }));
    await fireEvent.input(view.getByRole("searchbox"), { target: { value: "Редкий канал" } });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await settle();

    const include = view.getByRole("button", { name: "Включить чат «Редкий канал»" });
    expect(lastCallOf("search_people")?.args[0]).toMatchObject({ query: "Редкий канал", slot: "acc1" });
    expect(include.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(include);
    expect(include.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps Telegram username matches visible when the display title differs", async () => {
    stubCommand("search_people", [{ id: 105, kind: "channel", title: "Rare Channel", photoId: null }]);
    const view = mountModal();
    await fireEvent.click(view.getByRole("button", { name: "Изменить папку «Работа»" }));
    await fireEvent.input(view.getByRole("searchbox"), { target: { value: "@rarehandle" } });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await settle();

    const include = view.getByRole("button", { name: "Включить чат «Rare Channel»" });
    expect(lastCallOf("search_people")?.args[0]).toMatchObject({ query: "@rarehandle", slot: "acc1" });
    expect(include.getAttribute("aria-pressed")).toBe("false");
    await fireEvent.click(include);
    expect(include.getAttribute("aria-pressed")).toBe("true");
  });

  it("opens the folder from its row, shows permanent drag handles, and keeps deletion inside the editor", async () => {
    const view = mountModal();
    expect(view.queryByRole("button", { name: "Удалить папку «Работа»" })).toBeNull();
    expect(view.queryByRole("button", { name: "Изменить порядок папок" })).toBeNull();
    expect(view.getByRole("button", { name: "Порядок папки «Работа»" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Переместить папку «Работа» вниз" })).toBeTruthy();
    await fireEvent.click(view.getByRole("button", { name: "Изменить папку «Работа»" }));
    const title = view.getByPlaceholderText("Название папки") as HTMLInputElement;
    expect(title.value).toBe("Работа");
    await fireEvent.input(title, { target: { value: "Проекты" } });
    await fireEvent.click(view.getByRole("button", { name: "Удалить папку «Работа»" }));
    expect(view.getByText("Чаты и сообщения останутся на месте.")).toBeTruthy();
    expect(lastCallOf("delete_folder")).toBeUndefined();
    await fireEvent.submit(view.container.querySelector("form")!);
    expect(lastCallOf("save_folder")).toBeUndefined();
    await fireEvent.click(view.getByRole("button", { name: "Отмена" }));
    expect(title.value).toBe("Проекты");
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Удалить папку «Работа»" }));
  });

  it("reorders with Alt + arrows, announces the result and preserves focus", async () => {
    stubCommand("reorder_folders", [makeFolder(3), makeFolder(2)]);
    const view = mountModal();
    const handle = view.getByRole("button", { name: "Порядок папки «Друзья»" });
    handle.focus();
    await fireEvent.keyDown(handle, { key: "ArrowUp", altKey: true, isComposing: true });
    expect(lastCallOf("reorder_folders")).toBeUndefined();
    await fireEvent.keyDown(handle, { key: "ArrowUp", altKey: true });
    await settle();
    expect(lastCallOf("reorder_folders")?.args[0]).toMatchObject({ order: [3, 2] });
    expect(view.container.querySelector('[aria-live="polite"]')?.textContent).toBe("Позиция 1 из 2");
    expect(document.activeElement).toBe(handle);
    await fireEvent.keyDown(handle, { key: "Escape" });
    await settle();
    expect(view.onclose).toHaveBeenCalledOnce();
  });

  it("keeps a row focused after its move button reaches the first position", async () => {
    stubCommand("reorder_folders", [makeFolder(3), makeFolder(2)]);
    const view = mountModal();
    const move = view.getByRole("button", { name: "Переместить папку «Друзья» вверх" });
    move.focus();
    await fireEvent.click(move);
    await settle();
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Порядок папки «Друзья»" }));
  });

  it("keeps the edit when Escape clears chat search, then restores focus to its trigger", async () => {
    const view = mountModal();
    const edit = () => view.getByRole("button", { name: "Изменить папку «Друзья»" });
    await fireEvent.click(edit());
    const input = view.getByRole("searchbox") as HTMLInputElement;
    input.focus();
    await fireEvent.input(input, { target: { value: "ал" } });
    await fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(input.isConnected).toBe(true);
    expect(input.value).toBe("ал");
    await fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    await fireEvent.keyDown(input, { key: "Escape" });
    await settle();
    expect(document.activeElement).toBe(edit());
    expect(view.onclose).not.toHaveBeenCalled();
  });

  it("includes pinned-only peers and lets a single click remove the inclusion and pin", async () => {
    const initial = makeFolder(2, { title: "Работа", pinnedPeers: [101] });
    stubCommand("save_folder", [makeFolder(2)]);
    const view = mountModal({ folders: [initial] });
    await fireEvent.click(view.getByRole("button", { name: "Изменить папку «Работа»" }));
    const include = view.getByRole("button", { name: "Включить чат «Алиса»" });
    expect(include.getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(include);
    await fireEvent.click(view.getByRole("button", { name: "Сохранить" }));
    await settle();
    expect(lastCallOf("save_folder")?.args[0]).toMatchObject({ input: { include: [], pinnedPeers: [] } });
  });

  it("limits mounted avatars while all peers stay searchable and keyboard accessible", async () => {
    const dialogs = Array.from({ length: 200 }, (_, i) => makeDialog({
      id: i + 1000, title: i === 199 ? "Алёна    Рябова" : "Любой " + i,
    }));
    const view = mountModal({ dialogs });
    await fireEvent.click(view.getByText("+ Новая папка"));
    const search = view.getByRole("searchbox");
    expect(view.container.querySelectorAll(".picker-row").length).toBeLessThan(25);
    search.focus();
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Включить чат «Любой 0»" }));
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Исключить чат «Любой 0»" }));
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Исключить чат «Любой 1»" }));
    await fireEvent.input(search, { target: { value: "алена р" } });
    await fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Включить чат «Алёна Рябова»" }));
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(search);
  });

  it("rolls back a failed move and keeps keyboard focus while the buttons are disabled", async () => {
    const pending = deferredInvoke("reorder_folders");
    const view = mountModal();
    const up = view.getByRole("button", { name: "Переместить папку «Друзья» вверх" });
    up.focus();
    await fireEvent.click(up);
    const focusedWhilePending = document.activeElement === view.getByRole("dialog");
    pending.reject(new Error("offline"));
    await settle();
    expect(view.getByRole("alert")).toBeTruthy();
    expect(view.container.querySelector(".folder-card")?.textContent).toContain("Работа");
    expect(localStorage.getItem(folderOrderKey("acc1"))).toBeNull();
    expect(view.onupdated).not.toHaveBeenCalled();
    expect(focusedWhilePending).toBe(true);
    expect(document.activeElement === up).toBe(true);
  });

  it("does not discard an edit when Escape cancels IME composition", async () => {
    const view = mountModal();
    await fireEvent.click(view.getByText("+ Новая папка"));
    const title = view.getByPlaceholderText("Название папки");
    await fireEvent.keyDown(title, { key: "Escape", isComposing: true });
    expect(document.activeElement === title).toBe(true);
    await fireEvent.keyDown(title, { key: "Escape" });
    expect(view.queryByPlaceholderText("Название папки")).toBeNull();
    expect(view.onclose).not.toHaveBeenCalled();
  });

  it("keeps focus inside the dialog through a delayed rename", async () => {
    const pending = deferredInvoke("save_folder");
    const view = mountModal();
    await fireEvent.click(view.getByRole("button", { name: "Изменить папку «Работа»" }));
    const title = view.getByPlaceholderText("Название папки");
    await fireEvent.input(title, { target: { value: "Проекты" } });
    await fireEvent.click(view.getByRole("button", { name: "Сохранить" }));
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(view.onclose).not.toHaveBeenCalled();
    pending.resolve([makeFolder(2, { title: "Проекты" })]);
    await settle();
    expect(view.getByRole("dialog").contains(document.activeElement)).toBe(true);
    expect(view.getByRole("dialog").getAttribute("aria-label")).toBe("Папки чатов");
  });

  it("keeps delete confirmation on Escape during IPC so a failed request can be retried", async () => {
    const pending = deferredInvoke("delete_folder");
    const view = mountModal();
    await fireEvent.click(view.getByRole("button", { name: "Изменить папку «Работа»" }));
    await fireEvent.click(view.getByRole("button", { name: "Удалить папку «Работа»" }));
    const confirm = view.getByRole("button", { name: "Подтвердить удаление папки «Работа»" });
    const cancel = view.getByRole("button", { name: "Отмена" });
    expect(document.activeElement === cancel).toBe(true);
    confirm.focus();
    await fireEvent.click(confirm);
    await fireEvent.keyDown(window, { key: "Escape" });
    pending.reject(new Error("offline"));
    await settle();
    expect(view.getByRole("alert")).toBeTruthy();
    expect(confirm.isConnected).toBe(true);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(confirm.isConnected).toBe(false);
    expect(document.activeElement === view.getByRole("button", { name: "Удалить папку «Работа»" })).toBe(true);
    expect(view.onclose).not.toHaveBeenCalled();
  });

  it("counts pins and explicit inclusions once and honors exclusions across updates", async () => {
    const folder = makeFolder(2, { groups: true, include: [101, 102], exclude: [102], pinnedPeers: [101, 103] });
    const view = mountModal({ folders: [folder] });
    const count = () => view.container.querySelector(".folder-count")?.textContent?.trim();
    expect(count()).toBe("2 чата");
    await view.rerender({ dialogs: sampleDialogs().slice(0, 2) });
    expect(count()).toBe("1 чат");
  });

  it.each([false, true])("isolates outstanding reorders across slot changes (return = %s)", async (back) => {
    const first = deferredInvoke("reorder_folders");
    const view = mountModal();
    await settle();
    const up = () => view.getByRole("button", { name: "Переместить папку «Друзья» вверх" }) as HTMLButtonElement;
    await fireEvent.click(up());
    await view.rerender({ slot: "acc2" });
    await settle();
    if (back) {
      await view.rerender({ slot: "acc1" });
      await settle();
    }
    const second = deferredInvoke("reorder_folders");
    await fireEvent.click(up());
    expect(up().disabled).toBe(true);
    first.resolve([]);
    await settle();
    expect(view.onupdated).not.toHaveBeenCalled();
    const down = view.getByRole("button", { name: "Переместить папку «Друзья» вниз" }) as HTMLButtonElement;
    expect(down.disabled).toBe(true);
    second.resolve([]);
    await settle();
    expect(view.onupdated).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(folderOrderKey(back ? "acc1" : "acc2"))).toBe("[3,2]");
  });

  it("creates a new folder with emoji, filter chips, and manual include/exclude peers", async () => {
    const createdFolder = makeFolder(4, {
      title: "Проект",
      emoticon: "🔥",
      groups: true,
      excludeMuted: true,
      include: [101],
      exclude: [103],
    });
    stubCommand("save_folder", [makeFolder(2), makeFolder(3), createdFolder]);

    const { getByText, getByPlaceholderText, getByRole, onupdated } = mountModal();
    await settle();

    await fireEvent.click(getByText("+ Новая папка"));
    await settle();

    const titleInput = getByPlaceholderText("Название папки") as HTMLInputElement;
    // Enforces 12 Unicode code points (not UTF-16 code units, so surrogate-pair emoji aren't halved)
    await fireEvent.input(titleInput, { target: { value: "🔥".repeat(14) } });
    await settle();
    expect(Array.from(titleInput.value)).toHaveLength(12);
    await fireEvent.input(titleInput, { target: { value: "Проект" } });

    await fireEvent.click(getByRole("button", { name: "🔥" }));
    await fireEvent.click(getByRole("button", { name: "Группы" }));
    await fireEvent.click(getByRole("button", { name: "Без звука" }));

    const searchInput = getByPlaceholderText("Поиск чатов…");
    await fireEvent.input(searchInput, { target: { value: "Алиса" } });
    await settle();
    expect(document.body.textContent).not.toContain("Новости");

    await fireEvent.click(getByRole("button", { name: "Включить чат «Алиса»" }));

    await fireEvent.input(searchInput, { target: { value: "" } });
    await settle();
    await fireEvent.click(getByRole("button", { name: "Исключить чат «Новости»" }));

    await fireEvent.click(getByRole("button", { name: "Сохранить" }));
    await settle();

    const call = lastCallOf("save_folder");
    expect(call).toBeDefined();
    expect(call!.args[0]).toEqual({
      slot: "acc1",
      selfId: 1,
      input: {
        id: null,
        title: "Проект",
        emoticon: "🔥",
        contacts: false,
        nonContacts: false,
        groups: true,
        channels: false,
        bots: false,
        excludeMuted: true,
        excludeRead: false,
        excludeArchived: false,
        include: [101],
        pinnedPeers: [],
        exclude: [103],
      },
    });
    expect(onupdated).toHaveBeenCalledTimes(1);
    expect(onupdated.mock.calls[0][0]).toHaveLength(3);
    expect(document.body.textContent).toContain("Папки чатов");
  });

  it("keeps Enter in chat search from submitting and locks pending edits until retry", async () => {
    const pending = deferredInvoke("save_folder");
    const view = mountModal();
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Изменить папку «Работа»" }));
    const search = view.getByRole("searchbox");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    search.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    await fireEvent.click(view.getByRole("button", { name: "Сохранить" }));
    expect(search.closest("[inert]")).not.toBeNull();
    pending.reject(new Error("offline"));
    await settle();
    expect(search.closest("[inert]")).toBeNull();
    expect(view.onupdated).not.toHaveBeenCalled();
  });

  it("edits an existing folder and preserves pinnedPeers still included", async () => {
    const initial = [
      makeFolder(2, {
        title: "Работа",
        emoticon: "💼",
        groups: true,
        include: [101, 102],
        pinnedPeers: [101],
      }),
    ];
    const updated = [
      makeFolder(2, {
        title: "Офис",
        emoticon: null,
        groups: true,
        channels: true,
        include: [101, 102],
        pinnedPeers: [101],
      }),
    ];
    stubCommand("save_folder", updated);

    const { getByRole, getByPlaceholderText, onupdated } = mountModal({ folders: initial });
    await settle();

    await fireEvent.click(getByRole("button", { name: "Изменить папку «Работа»" }));
    await settle();

    const titleInput = getByPlaceholderText("Название папки") as HTMLInputElement;
    expect(titleInput.value).toBe("Работа");
    await fireEvent.input(titleInput, { target: { value: "Офис" } });
    expect(getByRole("button", { name: "Значок: Работа" }).getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(getByRole("button", { name: "Авто" }));
    await fireEvent.click(getByRole("button", { name: "Каналы" }));

    await fireEvent.click(getByRole("button", { name: "Сохранить" }));
    await settle();

    const call = lastCallOf("save_folder");
    expect(call?.args[0]).toEqual({
      slot: "acc1",
      selfId: 1,
      input: {
        id: 2,
        title: "Офис",
        emoticon: null,
        contacts: false,
        nonContacts: false,
        groups: true,
        channels: true,
        bots: false,
        excludeMuted: false,
        excludeRead: false,
        excludeArchived: false,
        include: [101, 102],
        pinnedPeers: [101],
        exclude: [],
      },
    });
    expect(onupdated).toHaveBeenCalledWith(updated);
  });

  it("requires two-step confirmation to delete a folder", async () => {
    const remaining = [makeFolder(3, { title: "Друзья", emoticon: "💬", contacts: true })];
    stubCommand("delete_folder", remaining);

    const { getByRole, onupdated } = mountModal();
    await settle();

    await fireEvent.click(getByRole("button", { name: "Изменить папку «Работа»" }));
    await fireEvent.click(getByRole("button", { name: "Удалить папку «Работа»" }));
    await settle();
    expect(lastCallOf("delete_folder")).toBeUndefined();

    await fireEvent.click(getByRole("button", { name: "Подтвердить удаление папки «Работа»" }));
    await settle();

    expect(lastCallOf("delete_folder")?.args[0]).toEqual({
      slot: "acc1",
      selfId: 1,
      folderId: 2,
    });
    expect(onupdated).toHaveBeenCalledWith(remaining);
  });

  it("reorders folders with move buttons, calls reorderFolders, and persists folderOrder", async () => {
    const reordered = [
      makeFolder(3, { title: "Друзья", emoticon: "💬", contacts: true }),
      makeFolder(2, { title: "Работа", emoticon: "💼", groups: true }),
    ];
    stubCommand("reorder_folders", reordered);

    const { getByRole, onupdated } = mountModal();
    await settle();

    const moveUpSecond = getByRole("button", { name: "Переместить папку «Друзья» вверх" });
    await fireEvent.click(moveUpSecond);
    await settle();

    expect(lastCallOf("reorder_folders")?.args[0]).toEqual({
      slot: "acc1",
      selfId: 1,
      order: [3, 2],
    });
    expect(JSON.parse(localStorage.getItem(folderOrderKey("acc1")) || "[]")).toEqual([3, 2]);
    expect(onupdated).toHaveBeenCalledWith(reordered);
  });

  it("keeps live folder metadata and ignores dismissal until its own write settles", async () => {
    const pending = deferredInvoke("reorder_folders");
    const view = mountModal();
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Переместить папку «Друзья» вверх" }));
    await fireEvent.click(view.container.querySelector(".modal-backdrop")!);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(view.onclose).not.toHaveBeenCalled();
    expect(view.getByRole("status").textContent).toContain("Сохраняем порядок");
    const fresh = [makeFolder(2, { title: "Личное" }), makeFolder(3), makeFolder(4)];
    await view.rerender({ folders: fresh });
    pending.resolve([makeFolder(3), makeFolder(2)]);
    await settle();
    expect(view.onupdated).toHaveBeenCalledWith([fresh[1], fresh[0], fresh[2]]);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(view.onclose).toHaveBeenCalledOnce();
  });

  it("allows dismissing a manager that is waiting for an earlier sidebar operation", async () => {
    const view = mountModal({ waitingForWrite: true });
    await settle();
    expect((view.getByRole("button", { name: "Изменить папку «Работа»" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(view.onclose).toHaveBeenCalledOnce();
  });

  it("reorders folders smoothly via mouse pointer drag-and-drop", async () => {
    const reordered = [
      makeFolder(3, { title: "Друзья", emoticon: "💬", contacts: true }),
      makeFolder(2, { title: "Работа", emoticon: "💼", groups: true }),
    ];
    stubCommand("reorder_folders", reordered);

    const view = mountModal();
    const { onupdated } = view;
    await settle();

    const firstCard = document.querySelector<HTMLElement>('.folder-card[data-folder-id="2"]')!;
    expect(firstCard).not.toBeNull();

    await fireEvent.pointerDown(firstCard.querySelector(".drag-handle")!, { button: 0, clientY: 100, pointerId: 1, isPrimary: true });
    await fireEvent.pointerMove(window, { clientY: 162, pointerId: 1 });
    await settle();
    expect(firstCard.classList.contains("dragging")).toBe(true);

    await fireEvent.pointerUp(window, { clientY: 162, pointerId: 1 });
    await settle();

    expect(lastCallOf("reorder_folders")?.args[0]).toEqual({
      slot: "acc1",
      selfId: 1,
      order: [3, 2],
    });
    expect(JSON.parse(localStorage.getItem(folderOrderKey("acc1")) || "[]")).toEqual([3, 2]);
    expect(onupdated).toHaveBeenCalledWith(reordered);
  });

  it("cancels folder drag cleanly on window blur without saving order", async () => {
    const view = mountModal();
    const { onupdated } = view;
    await settle();

    const firstCard = document.querySelector<HTMLElement>('.folder-card[data-folder-id="2"]')!;
    expect(firstCard).not.toBeNull();

    await fireEvent.pointerDown(firstCard.querySelector(".drag-handle")!, { button: 0, clientY: 100, pointerId: 1, isPrimary: true });
    await fireEvent.pointerMove(window, { clientY: 162, pointerId: 1 });
    await settle();
    expect(firstCard.classList.contains("dragging")).toBe(true);
    expect(document.body.style.userSelect).toBe("none");

    window.dispatchEvent(new Event("blur"));
    await settle();

    expect(firstCard.classList.contains("dragging")).toBe(false);
    expect(document.body.style.userSelect).toBe("");
    expect(lastCallOf("reorder_folders")).toBeUndefined();
    expect(onupdated).not.toHaveBeenCalled();
    expect(
      Array.from(document.querySelectorAll(".folder-card")).map((el) =>
        el.getAttribute("data-folder-id"),
      ),
    ).toEqual(["2", "3"]);
  });

  it("ignores another pointer and restores the previous text-selection style after drag", async () => {
    const previousStyle = document.body.style.userSelect;
    document.body.style.userSelect = "text";
    try {
      const view = mountModal();
      const firstCard = view.container.querySelector<HTMLElement>('.folder-card[data-folder-id="2"]')!;
      await fireEvent.pointerDown(firstCard.querySelector(".drag-handle")!, { button: 0, clientY: 100, pointerId: 1, isPrimary: true });
      await fireEvent.pointerMove(window, { clientY: 162, pointerId: 2 });
      expect(firstCard.classList.contains("dragging")).toBe(false);
      await fireEvent.pointerMove(window, { clientY: 162, pointerId: 1 });
      await fireEvent.pointerUp(window, { clientY: 162, pointerId: 2 });
      expect(firstCard.classList.contains("dragging")).toBe(true);
      expect(lastCallOf("reorder_folders")).toBeUndefined();
      await view.unmount();
      expect(document.body.style.userSelect).toBe("text");
    } finally {
      document.body.style.userSelect = previousStyle;
    }
  });

  it("cancels drag on lostpointercapture and ignores short taps on the handle", async () => {
    const view = mountModal();
    await settle();
    const firstCard = view.container.querySelector<HTMLElement>('.folder-card[data-folder-id="2"]')!;
    const handle = firstCard.querySelector<HTMLButtonElement>(".drag-handle")!;

    // Short tap (< 4px movement) must not start dragging or reorder.
    await fireEvent.pointerDown(handle, { button: 0, clientY: 100, pointerId: 5, isPrimary: true });
    await fireEvent.pointerMove(window, { clientY: 102, pointerId: 5 });
    expect(firstCard.classList.contains("dragging")).toBe(false);
    await fireEvent.pointerUp(window, { clientY: 102, pointerId: 5 });
    expect(lastCallOf("reorder_folders")).toBeUndefined();

    // Drag cancelled on lostpointercapture must clean up without saving.
    await fireEvent.pointerDown(handle, { button: 0, clientY: 100, pointerId: 6, isPrimary: true });
    await fireEvent.pointerMove(window, { clientY: 162, pointerId: 6 });
    await settle();
    expect(firstCard.classList.contains("dragging")).toBe(true);
    handle.dispatchEvent(new Event("lostpointercapture", { bubbles: false }));
    await settle();
    expect(firstCard.classList.contains("dragging")).toBe(false);
    expect(lastCallOf("reorder_folders")).toBeUndefined();
  });

  it("keeps existing text-selection styles when no drag has started", async () => {
    const previousStyle = document.body.style.userSelect;
    document.body.style.userSelect = "text";
    try {
      const view = mountModal();
      await fireEvent.click(view.getByRole("button", { name: "Изменить папку «Работа»" }));
      await view.unmount();
      expect(document.body.style.userSelect).toBe("text");
    } finally {
      document.body.style.userSelect = previousStyle;
    }
  });

  it("closes on Escape and backdrop click", async () => {
    const { onclose } = mountModal();
    await settle();

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);

    const backdrop = document.querySelector(".modal-backdrop") as HTMLElement;
    await fireEvent.click(backdrop);
    expect(onclose).toHaveBeenCalledTimes(2);
  });

  it("pins header/footer outside independent scroll containers and defines .danger cleanly", async () => {
    const css = componentCss(folderManagerModalSource);
    const modalCss = ruleBody(css, ".fm-modal");
    expect(declaration(modalCss, "overflow")).toBe("hidden");
    expect(declaration(modalCss, "padding")).toBe("0");
    expect(declaration(modalCss, "flex-direction")).toBe("column");

    const listCss = ruleBody(css, ".folder-list");
    expect(declaration(listCss, "flex")).toBe("1 1 auto");
    expect(declaration(listCss, "min-height")).toBe("0");
    expect(declaration(listCss, "overflow-y")).toBe("auto");

    const editorScrollCss = ruleBody(css, ".editor-scroll");
    expect(declaration(editorScrollCss, "flex")).toBe("1 1 auto");
    expect(declaration(editorScrollCss, "min-height")).toBe("0");
    expect(declaration(editorScrollCss, "overflow-y")).toBe("auto");

    const footCss = ruleBody(css, ".modal-foot");
    expect(declaration(footCss, "flex")).toBe("none");

    const cardCss = ruleBody(css, ".folder-card");
    expect(declaration(cardCss, "flex-wrap")).toBe("nowrap");

    const actionsCss = ruleBody(css, ".folder-actions");
    expect(declaration(actionsCss, "flex-wrap")).toBe("nowrap");

    const dangerCss = ruleBody(css, ".danger");
    expect(declaration(dangerCss, "background")).toBe("var(--danger)");
    expect(declaration(dangerCss, "color")).toBe("var(--danger-text)");

    const { getByRole, getByPlaceholderText, onclose } = mountModal({
      folders: [
        makeFolder(2, { title: "Работа", emoticon: "🚀", groups: true, excludeRead: true }),
      ],
    });
    await settle();

    const listEl = document.querySelector(".folder-list") as HTMLElement;
    const listFoot = document.querySelector(".modal-foot") as HTMLElement;
    expect(listEl).not.toBeNull();
    expect(listFoot).not.toBeNull();
    expect(listEl.contains(listFoot)).toBe(false);
    expect(document.querySelector(".list-toolbar")).not.toBeNull();

    await fireEvent.click(getByRole("button", { name: "Изменить папку «Работа»" }));
    await fireEvent.click(getByRole("button", { name: "Удалить папку «Работа»" }));
    await settle();
    const confirmBtn = getByRole("button", { name: "Подтвердить удаление папки «Работа»" });
    expect(confirmBtn.classList.contains("danger")).toBe(true);

    await fireEvent.click(getByRole("button", { name: "Отмена" }));
    await settle();

    const editorScroll = document.querySelector(".editor-scroll") as HTMLElement;
    const editorFoot = document.querySelector(".editor-form > .modal-foot") as HTMLElement;
    expect(editorScroll).not.toBeNull();
    expect(editorFoot).not.toBeNull();
    expect(editorScroll.contains(editorFoot)).toBe(false);

    const customEmojiBtn = getByRole("button", { name: "🚀" });
    expect(customEmojiBtn.getAttribute("aria-pressed")).toBe("true");

    const titleInput = getByPlaceholderText("Название папки") as HTMLInputElement;
    await fireEvent.input(titleInput, { target: { value: "   " } });
    await fireEvent.click(getByRole("button", { name: "Сохранить" }));
    await settle();
    expect(document.querySelector(".error-banner")).not.toBeNull();

    await fireEvent.input(titleInput, { target: { value: "Тест" } });
    await settle();
    expect(document.querySelector(".error-banner")).toBeNull();

    await fireEvent.keyDown(window, { key: "Escape" });
    await settle();
    expect(onclose).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await fireEvent.click(getByRole("button", { name: "Не сохранять" }));
    await settle();
    expect(onclose).not.toHaveBeenCalled();
    expect(document.querySelector(".folder-list")).not.toBeNull();
  });

  it("preserves concurrently pinned chats when saving only a renamed folder title (#1)", async () => {
    const baseFolder: Folder = {
      id: 2,
      title: "Старое",
      emoticon: "📁",
      contacts: true,
      nonContacts: false,
      groups: false,
      channels: false,
      bots: false,
      excludeMuted: false,
      excludeRead: false,
      excludeArchived: false,
      include: [7, 9],
      pinnedPeers: [],
      exclude: [],
    };
    const dialogs = [
      makeDialog({ id: 7, title: "Alice" }),
      makeDialog({ id: 9, title: "Bob" }),
      makeDialog({ id: 15, title: "Carol" }),
    ];
    stubCommand("save_folder", [baseFolder]);

    const view = render(FolderManagerModal, {
      props: {
        folders: [baseFolder],
        dialogs,
        selfId: 42,
        slot: "42",
        initialFolderId: 2,
        onupdated: vi.fn(),
        onclose: vi.fn(),
      },
    });
    await settle();

    // Simulate a pin save completing while the editor is open (Bob pinned).
    await view.rerender({
      folders: [{ ...baseFolder, include: [9, 7], pinnedPeers: [9] }],
    });
    await settle();

    // User renames only the title and also includes Carol; Bob's pin must survive.
    await fireEvent.input(view.getByPlaceholderText("Название папки"), { target: { value: "Новое" } });
    await fireEvent.click(view.getByRole("button", { name: "Включить чат «Carol»" }));
    await fireEvent.click(view.getByRole("button", { name: "Сохранить" }));
    await settle();

    expect(lastCallOf("save_folder")?.args[0]).toMatchObject({
      slot: "42",
      selfId: 42,
      input: {
        id: 2,
        title: "Новое",
        pinnedPeers: [9],
        include: [9, 7, 15],
      },
    });
  });

  it("guards dirty edits via requestCloseWith and clears editor state when confirmed (#37)", async () => {
    const folder: Folder = {
      id: 2,
      title: "Работа",
      emoticon: "📁",
      contacts: true,
      nonContacts: false,
      groups: false,
      channels: false,
      bots: false,
      excludeMuted: false,
      excludeRead: false,
      excludeArchived: false,
      include: [7],
      pinnedPeers: [],
      exclude: [],
    };
    const onclose = vi.fn();
    const view = render(FolderManagerModal, {
      props: {
        folders: [folder],
        dialogs: [makeDialog({ id: 7, title: "Alice" })],
        selfId: 42,
        slot: "42",
        initialFolderId: 2,
        onupdated: vi.fn(),
        onclose,
      },
    });
    await settle();

    const proceedsClean = vi.fn();
    expect(view.component.requestCloseWith(proceedsClean)).toBe(false);
    expect(proceedsClean).not.toHaveBeenCalled();

    // Dirty the draft.
    await fireEvent.input(view.getByPlaceholderText("Название папки"), { target: { value: "Черновик" } });
    await settle();

    const proceedsDirty = vi.fn();
    expect(view.component.requestCloseWith(proceedsDirty)).toBe(true);
    await settle();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(onclose).not.toHaveBeenCalled();

    // Cancel keeps the editor and draft intact.
    const alertDialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const cancelConfirm = [...alertDialog.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.trim() === "Отмена",
    )!;
    await fireEvent.click(cancelConfirm);
    await settle();
    expect(proceedsDirty).not.toHaveBeenCalled();
    expect((view.getByPlaceholderText("Название папки") as HTMLInputElement).value).toBe("Черновик");

    // Confirm closes the editor and invokes the continuation.
    expect(view.component.requestCloseWith(proceedsDirty)).toBe(true);
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Не сохранять" }));
    await settle();
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(proceedsDirty).toHaveBeenCalledTimes(1);
  });
});

describe("folder editor concurrent state", () => {
  it("does not retarget a confirmed deletion across an observed missing ID", async () => {
    const view = mountModal({ initialFolderId: 2 });
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Удалить папку «Работа»" }));
    const oldConfirm = view.getByRole("button", { name: "Подтвердить удаление папки «Работа»" });
    await view.rerender({ folders: [] });
    await settle();
    await view.rerender({ folders: [makeFolder(2, { title: "Новая", channels: true })] });
    await settle();
    expect(oldConfirm.isConnected).toBe(false);
    expect(view.queryByRole("button", { name: /Подтвердить удаление папки/ })).toBeNull();
    expect((view.getByRole("button", { name: "Удалить папку «Новая»" }) as HTMLButtonElement).disabled).toBe(true);
    expect(lastCallOf("delete_folder")).toBeUndefined();
  });

  it("preserves an orphaned draft without saving to a missing or reused ID; explicit copy uses a new ID", async () => {
    const view = mountModal({ initialFolderId: 2 });
    await settle();
    await fireEvent.input(view.getByPlaceholderText("Название папки"), { target: { value: "Edited" } });
    await view.rerender({ folders: [] });
    await settle();
    expect((view.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement).disabled).toBe(true);
    const replacement = makeFolder(2, { title: "Новая", channels: true, include: [103] });
    await view.rerender({ folders: [replacement] });
    await settle();
    expect((view.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.submit(view.container.querySelector("form")!);
    expect(lastCallOf("save_folder")).toBeUndefined();
    await fireEvent.click(view.getByRole("button", { name: "Использовать черновик для новой папки" }));
    expect((view.getByPlaceholderText("Название папки") as HTMLInputElement).value).toBe("Edited");
    stubCommand("save_folder", [replacement, makeFolder(3, { title: "Edited" })]);
    await fireEvent.click(view.getByRole("button", { name: "Сохранить" }));
    expect(lastCallOf("save_folder")?.args[0]).toMatchObject({ input: { id: null, title: "Edited", channels: false, groups: true } });
  });

  it.each(["success", "failure", "cancel", "account"] as const)("navigation waits for in-flight save (%s)", async mode => {
    const view = mountModal({ initialFolderId: 2 });
    await settle();
    await fireEvent.input(view.getByPlaceholderText("Название папки"), { target: { value: "Edited" } });
    const gate = deferredInvoke("save_folder");
    await fireEvent.click(view.getByRole("button", { name: "Сохранить" }));
    await settle();
    const proceed = vi.fn(), canceled = vi.fn();
    expect(view.component.requestCloseWith(proceed, canceled)).toBe(true);
    await settle();
    expect(view.queryByRole("alertdialog")).toBeNull();
    expect(view.getByText("Переход после завершения текущей операции.")).toBeTruthy();
    expect(view.onclose).not.toHaveBeenCalled();
    if (mode === "cancel") await fireEvent.click(view.getByRole("button", { name: "Отменить переход" }));
    if (mode === "account") {
      await view.rerender({ slot: "acc2" }); await settle();
      await view.rerender({ slot: "acc1" }); await settle();
    }
    if (mode === "failure" || mode === "account") gate.reject(new Error("offline"));
    else gate.resolve([makeFolder(2, { title: "Edited" })]);
    await settle();
    expect(proceed).toHaveBeenCalledTimes(mode === "success" ? 1 : 0);
    expect(canceled).toHaveBeenCalledTimes(mode === "success" ? 0 : 1);
    expect(view.onclose).toHaveBeenCalledTimes(mode === "success" ? 1 : 0);
    if (mode === "failure") {
      expect(view.getByRole("alert").textContent).toContain("offline");
      expect((view.getByPlaceholderText("Название папки") as HTMLInputElement).value).toBe("Edited");
    }
    if (mode === "account") expect(view.queryByRole("alert")).toBeNull();
  });

  it("settles external navigation when the surface is locked or unmounted", async () => {
    const view = mountModal({ initialFolderId: 2 });
    await settle();
    await fireEvent.input(view.getByPlaceholderText("Название папки"), { target: { value: "Edited" } });
    const proceed = vi.fn(), canceled = vi.fn();
    expect(view.component.requestCloseWith(proceed, canceled)).toBe(true);
    await settle();
    view.component.cancelExternalNavigation();
    await settle();
    expect(view.queryByRole("alertdialog")).toBeNull();
    expect(canceled).toHaveBeenCalledOnce();
    expect(proceed).not.toHaveBeenCalled();
    expect((view.getByPlaceholderText("Название папки") as HTMLInputElement).value).toBe("Edited");
    expect(view.component.requestCloseWith(proceed, canceled)).toBe(true);
    await settle();
    view.unmount();
    expect(canceled).toHaveBeenCalledTimes(2);
    expect(proceed).not.toHaveBeenCalled();
  });

  it.each([false, true])("restoring inclusion is semantically clean (initially pinned: %s)", async pinned => {
    const original = makeFolder(2, { title: "Работа", include: [101], pinnedPeers: pinned ? [101] : [] });
    const view = mountModal({ folders: [original], initialFolderId: 2 });
    await settle();
    const includeBtn = view.getByRole("button", { name: "Включить чат «Алиса»" });
    await fireEvent.click(includeBtn);
    expect(view.component.requestCloseWith(vi.fn())).toBe(true);
    await fireEvent.keyDown(window, { key: "Escape" });
    await fireEvent.click(includeBtn);
    await settle();
    expect(view.component.requestCloseWith(vi.fn())).toBe(false);
    stubCommand("save_folder", [original]);
    await fireEvent.click(view.getByRole("button", { name: "Сохранить" }));
    expect(lastCallOf("save_folder")?.args[0]).toMatchObject({ input: { include: [101], pinnedPeers: pinned ? [101] : [] } });
  });
});
