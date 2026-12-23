import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import type { Folder } from "../../lib/ipc";
import { contextMenu, closeMenu } from "../../lib/menu.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";
import { settings } from "../../lib/settings.svelte";
import { loadFolderOrder, saveFolderOrder } from "../../lib/folderOrder";

function folder(id: number): Folder {
  return {
    id, title: 'Folder ' + id, emoticon: null, contacts: true, nonContacts: true, groups: true,
    channels: true, bots: true, excludeMuted: false, excludeRead: false, excludeArchived: false,
    include: [7, 9], pinnedPeers: [], exclude: [],
  };
}

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };
const originalPosition = settings.folderPosition;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  settings.folderPosition = "side";
  const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => [folder(2), folder(3)]);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
});

afterEach(() => {
  closeMenu();
  cleanup();
  settings.folderPosition = originalPosition;
});

async function mountFolders() {
  const { container } = render(Main, { props: { me, onstate: vi.fn() } });
  await settle(12);
  function tab(id: number) {
    return container.querySelector<HTMLButtonElement>('.tab[data-folder-id="' + id + '"]')!;
  }
  const channel = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
  function refresh() {
    channel.onmessage?.([{ account: "42", event: { type: "foldersChanged" } }]);
    flushSync();
  }
  async function pinAction(title: string) {
    const row = [...container.querySelectorAll<HTMLButtonElement>("button.dialog")].find((d) => d.textContent?.includes(title));
    expect(row).toBeTruthy();
    await fireEvent.contextMenu(row!);
    const item = contextMenu.items.find((item) => /^(За|От)крепить (в|из) папк/.test(item.label));
    closeMenu();
    expect(item).toBeDefined();
    return item!;
  }
  async function reorder() {
    const [a, b] = [...container.querySelectorAll<HTMLButtonElement>(".folders.side .tab[data-folder-id]")].slice(1);
    a.getBoundingClientRect = () => new DOMRect(6, 60, 64, 52);
    b.getBoundingClientRect = () => new DOMRect(6, 116, 64, 52);
    const origElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = ((x: number, y: number) => {
      if (x >= 6 && x <= 70 && y >= 116 && y <= 168) return b;
      if (x >= 6 && x <= 70 && y >= 60 && y <= 112) return a;
      return null;
    }) as typeof document.elementFromPoint;
    try {
      const init = { bubbles: true, cancelable: true, pointerId: 11, button: 0, clientX: 38, pointerType: "mouse" };
      a.dispatchEvent(new PointerEvent("pointerdown", { ...init, clientY: 86 }));
      await vi.advanceTimersByTimeAsync(3000);
      flushSync();
      expect(a.classList.contains("folder-dragging")).toBe(true);
      window.dispatchEvent(new PointerEvent("pointermove", { ...init, clientY: 142 }));
      window.dispatchEvent(new PointerEvent("pointerup", { ...init, clientY: 142 }));
      await settle();
    } finally {
      document.elementFromPoint = origElementFromPoint;
    }
  }
  const order = () => [...container.querySelectorAll<HTMLElement>(".folders.side .tab[data-folder-id]")].slice(1).map((t) => Number(t.dataset.folderId));
  async function manager() {
    const open = container.querySelector<HTMLButtonElement>('button[aria-label="Настроить папки"]')!;
    expect(open).toBeTruthy();
    await fireEvent.click(open);
    await vi.dynamicImportSettled();
    await settle(12);
    const modal = container.querySelector<HTMLElement>(".fm-modal")!;
    expect(modal).toBeTruthy();
    return modal;
  }
  return { tab, refresh, pinAction, reorder, order, manager };
}

it("keeps a confirmed folder pin after an older foldersChanged read completes", async () => {
  const ui = await mountFolders();
  await fireEvent.click(ui.tab(2));
  const old = deferredInvoke<Folder[]>("folders");
  ui.refresh();
  await settle();
  expect(callsOf("folders")).toHaveLength(2);
  stubCommand("save_folder", () => [{ ...folder(2), include: [9, 7], pinnedPeers: [9] }, folder(3)]);
  const pin = await ui.pinAction("Bob");
  expect(pin.icon).toBe("pin");
  pin.action();
  await settle();
  expect(callsOf("save_folder")[0].args[0]).toEqual({
    slot: "42", selfId: 42, input: { id: 2, pinChange: { peerId: 9, pinned: true } },
  });
  expect((await ui.pinAction("Bob")).icon).toBe("unpin");
  old.resolve([folder(2), folder(3)]);
  await settle();
  expect((await ui.pinAction("Bob")).icon).toBe("unpin");
});

it("restores the actual locally displayed order on failure while preserving incoming folder edits", async () => {
  saveFolderOrder("42", [3, 2]);
  const ui = await mountFolders();
  expect(ui.order()).toEqual([3, 2]);
  const save = deferredInvoke<Folder[]>("reorder_folders");
  await ui.reorder();
  expect(callsOf("reorder_folders")[0].args[0]).toMatchObject({ slot: "42", order: [2, 3] });
  stubCommand("folders", () => [{ ...folder(2), title: "Renamed" }, folder(3)]);
  ui.refresh();
  await settle();
  expect(ui.tab(2).textContent).toContain("Renamed");
  save.reject(new Error("offline"));
  await settle();
  expect(ui.order()).toEqual([3, 2]);
  expect(loadFolderOrder("42")).toEqual([3, 2]);
  expect(ui.tab(2).textContent).toContain("Renamed");
});

it("serializes order writes and rolls back consecutive failures to the last confirmed order", async () => {
  const ui = await mountFolders();
  const first = deferredInvoke<Folder[]>("reorder_folders");
  const second = deferredInvoke<Folder[]>("reorder_folders");
  await ui.reorder();
  expect(ui.order()).toEqual([3, 2]);
  await ui.reorder();
  expect(ui.order()).toEqual([2, 3]);
  expect(callsOf("reorder_folders")).toHaveLength(1);
  first.reject(new Error("first failed"));
  await settle();
  expect(callsOf("reorder_folders")).toHaveLength(2);
  second.reject(new Error("second failed"));
  await settle();
  expect(ui.order()).toEqual([2, 3]);
  expect(loadFolderOrder("42")).toEqual([2, 3]);
});

it("does not revert a newer folder name when the order response is stale", async () => {
  const ui = await mountFolders();
  const save = deferredInvoke<Folder[]>("reorder_folders");
  await ui.reorder();
  stubCommand("folders", () => [{ ...folder(2), title: "Renamed" }, folder(3)]);
  ui.refresh();
  await settle();
  save.resolve([folder(3), folder(2)]);
  await settle();
  expect(ui.order()).toEqual([3, 2]);
  expect(ui.tab(2).textContent).toContain("Renamed");
});

it("applies only the confirmed pin to a newer folder list, retaining other memberships", async () => {
  const ui = await mountFolders();
  await fireEvent.click(ui.tab(2));
  const save = deferredInvoke<Folder[]>("save_folder");
  (await ui.pinAction("Bob")).action();
  await settle();
  const newer = { ...folder(2), title: "Renamed", include: [7, 9, 15], pinnedPeers: [7], exclude: [21] };
  stubCommand("folders", () => [newer, folder(3), folder(4)]);
  ui.refresh();
  await settle();
  expect(ui.tab(2).textContent).toContain("Renamed");
  save.resolve([{ ...folder(2), include: [9, 7], pinnedPeers: [9] }, folder(3)]);
  await settle();
  expect(ui.tab(2).textContent).toContain("Renamed");
  expect(ui.order()).toEqual([2, 3, 4]);
  expect((await ui.pinAction("Alice")).icon).toBe("unpin");
  const unpin = await ui.pinAction("Bob");
  expect(unpin.icon).toBe("unpin");
  stubCommand("save_folder", () => [newer, folder(3), folder(4)]);
  unpin.action();
  await settle();
  expect(callsOf("save_folder")[1].args[0]).toMatchObject({
    input: { id: 2, pinChange: { peerId: 9, pinned: false } },
  });
});

it("does not resurrect a deleted folder on late pin confirmation", async () => {
  const ui = await mountFolders();
  await fireEvent.click(ui.tab(2));
  const save = deferredInvoke<Folder[]>("save_folder");
  (await ui.pinAction("Bob")).action();
  await settle();
  stubCommand("folders", () => [folder(3)]);
  ui.refresh();
  await settle();
  expect(ui.tab(2)).toBeNull();
  save.resolve([{ ...folder(2), include: [9, 7], pinnedPeers: [9] }, folder(3)]);
  await settle();
  expect(ui.tab(2)).toBeNull();
});

it("opens the selected folder directly in its editor from the folder context menu", async () => {
  const ui = await mountFolders();
  await fireEvent.contextMenu(ui.tab(2));
  await vi.dynamicImportSettled();
  await settle(12);
  const modal = document.querySelector<HTMLElement>(".fm-modal")!;
  expect(modal).toBeTruthy();
  expect(modal.getAttribute("aria-label")).toBe("Редактировать папку");
  expect(modal.querySelector<HTMLInputElement>('input[placeholder="Название папки"]')?.value).toBe("Folder 2");
});

it("keeps manager actions pending until the older drag finishes, then uses its rollback", async () => {
  stubCommand("folders", () => [folder(2), folder(3), folder(4)]);
  const ui = await mountFolders();
  const first = deferredInvoke<Folder[]>("reorder_folders");
  await ui.reorder();
  expect(ui.order()).toEqual([3, 2, 4]);
  const modal = await ui.manager();
  const move = () => modal.querySelector<HTMLButtonElement>('[aria-label="Переместить папку «Folder 4» вверх"]')!;
  expect(move().disabled).toBe(true);
  expect(callsOf("reorder_folders")).toHaveLength(1);
  first.reject(new Error("offline"));
  await settle();
  expect(move().disabled).toBe(false);
  expect(ui.order()).toEqual([2, 3, 4]);
  stubCommand("reorder_folders", () => [folder(2), folder(4), folder(3)]);
  await fireEvent.click(move());
  await settle();
  expect(callsOf("reorder_folders")[1].args[0]).toMatchObject({ order: [2, 4, 3] });
  expect(loadFolderOrder("42")).toEqual([2, 4, 3]);
  expect(ui.order()).toEqual([2, 4, 3]);
});
