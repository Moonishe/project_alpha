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
import { componentCss, declaration, ruleBodies, ruleBody } from "../test-setup/styleCheck";
import { lastCallOf, resetTauriMock, stubCommand } from "../test-setup/tauri";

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

  it("reorders folders smoothly via mouse pointer drag-and-drop", async () => {
    const reordered = [
      makeFolder(3, { title: "Друзья", emoticon: "💬", contacts: true }),
      makeFolder(2, { title: "Работа", emoticon: "💼", groups: true }),
    ];
    stubCommand("reorder_folders", reordered);

    const { onupdated } = mountModal();
    await settle();

    const firstCard = document.querySelector<HTMLElement>('.folder-card[data-folder-id="2"]')!;
    expect(firstCard).not.toBeNull();

    await fireEvent.pointerDown(firstCard, { button: 0, clientY: 100 });
    await fireEvent.pointerMove(window, { clientY: 162 });
    await settle();
    expect(firstCard.classList.contains("dragging")).toBe(true);

    await fireEvent.pointerUp(window, { clientY: 162 });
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
    const { onupdated } = mountModal();
    await settle();

    const firstCard = document.querySelector<HTMLElement>('.folder-card[data-folder-id="2"]')!;
    expect(firstCard).not.toBeNull();

    await fireEvent.pointerDown(firstCard, { button: 0, clientY: 100 });
    await fireEvent.pointerMove(window, { clientY: 162 });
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

    const cardCss = ruleBodies(css, ".folder-card").at(-1)!;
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
    expect(document.querySelector(".list-toolbar")).toBeNull();

    await fireEvent.click(getByRole("button", { name: "Удалить папку «Работа»" }));
    await settle();
    const confirmBtn = getByRole("button", { name: "Подтвердить удаление папки «Работа»" });
    expect(confirmBtn.classList.contains("danger")).toBe(true);

    await fireEvent.click(getByRole("button", { name: "Отмена" }));
    await fireEvent.click(getByRole("button", { name: "Изменить папку «Работа»" }));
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
    expect(document.querySelector(".folder-list")).not.toBeNull();
  });
});
