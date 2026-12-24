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
import { getPeerActivitySignal, clearLookerSlot } from "../../lib/theLooker.svelte";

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
  stubCommand("contacts", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
});

afterEach(() => {
  closeMenu();
  cleanup();
  clearLookerSlot("42");
  vi.useRealTimers();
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
    const menuBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Меню"]')!;
    expect(menuBtn).toBeTruthy();
    await fireEvent.click(menuBtn);
    await settle();
    const more = container.querySelector<HTMLButtonElement>(".drawer-more-toggle")!;
    if (more.getAttribute("aria-expanded") !== "true") {
      await fireEvent.click(more);
      await settle();
    }
    const open = [...container.querySelectorAll<HTMLButtonElement>("#drawer-more-group button")]
      .find((b) => b.textContent?.trim() === "Папки")!;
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

it("reconciles an older confirmed pin with a newer folder list, retaining other memberships", async () => {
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
  // The read issued after the ACK contains both the rename/other pin and
  // the successful local pin. A read issued earlier may contain only one.
  stubCommand("folders", () => [{ ...newer, include: [9, 7, 15], pinnedPeers: [9, 7] }, folder(3), folder(4)]);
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

it("guards dirty folder edits on Saved Messages navigation and clears stale editor ID (#37)", async () => {
  const ui = await mountFolders();
  await fireEvent.contextMenu(ui.tab(2));
  await vi.dynamicImportSettled();
  await settle(12);
  const modal = document.querySelector<HTMLElement>(".fm-modal")!;
  expect(modal.getAttribute("aria-label")).toBe("Редактировать папку");

  await fireEvent.input(modal.querySelector<HTMLInputElement>('input[placeholder="Название папки"]')!, {
    target: { value: "Dirty" },
  });
  await settle();

  // Navigate to Saved Messages via the drawer button.
  await fireEvent.click(document.querySelector<HTMLButtonElement>('button[aria-label="Меню"]')!);
  await settle();
  const savedBtn = [...document.querySelectorAll<HTMLButtonElement>(".drawer-nav-item")].find((b) =>
    b.textContent?.includes("Избранное"),
  )!;
  await fireEvent.click(savedBtn);
  await settle();

  // Confirmation dialog blocks silent discard.
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  const discardBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((b) =>
    b.textContent?.includes("Не сохранять"),
  )!;
  await fireEvent.click(discardBtn);
  await settle(8);
  expect(document.querySelector(".fm-modal")).toBeNull();

  // Reopening Folder Manager from the drawer must open the list, NOT stale Folder 2!
  await fireEvent.click(document.querySelector<HTMLButtonElement>('button[aria-label="Меню"]')!);
  await settle();
  const moreBtn = document.querySelector<HTMLButtonElement>(".drawer-more-toggle");
  if (moreBtn && moreBtn.getAttribute("aria-expanded") !== "true") {
    await fireEvent.click(moreBtn);
    await settle();
  }
  const foldersBtn = [...document.querySelectorAll<HTMLButtonElement>(".drawer-nav-item")].find((b) =>
    b.textContent?.trim() === "Папки",
  )!;
  await fireEvent.click(foldersBtn);
  await vi.dynamicImportSettled();
  await settle(12);
  expect(document.querySelector<HTMLElement>(".fm-modal")?.getAttribute("aria-label")).toBe("Папки чатов");
});

it("closes Contacts when navigating to Saved Messages (#38)", async () => {
  await mountFolders();
  await fireEvent.click(document.querySelector<HTMLButtonElement>('button[aria-label="Меню"]')!);
  await settle();
  const contactsBtn = [...document.querySelectorAll<HTMLButtonElement>(".drawer-nav-item")].find((b) =>
    b.textContent?.includes("Контакты"),
  )!;
  await fireEvent.click(contactsBtn);
  await vi.dynamicImportSettled();
  await settle(8);
  expect(document.querySelector(".contacts-panel, [aria-label='Контакты']")).not.toBeNull();

  // Navigate to Saved Messages via the shortcut in the rail or drawer.
  await fireEvent.click(document.querySelector<HTMLButtonElement>('button[aria-label="Меню"]')!);
  await settle();
  const savedBtn = [...document.querySelectorAll<HTMLButtonElement>(".drawer-nav-item")].find((b) =>
    b.textContent?.includes("Избранное"),
  )!;
  await fireEvent.click(savedBtn);
  await settle(8);
  expect(document.querySelector(".contacts-panel, [aria-label='Контакты']")).toBeNull();
});

it("retries set_active_chat on IPC failure with bounded backoff (#15) and clears on destroy during pending retry", async () => {
  let failOnce = true;
  stubCommand("set_active_chat", () => {
    if (failOnce) {
      failOnce = false;
      throw new Error("IPC busy");
    }
    return undefined;
  });
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  await settle(12);
  const initialCalls = callsOf("set_active_chat").length;
  expect(initialCalls).toBe(1);
  await vi.advanceTimersByTimeAsync(300);
  await settle(4);
  expect(callsOf("set_active_chat").length).toBe(2);

  // Also ensure unmount while a retry is pending (lastView === undefined) still clears Rust.
  stubCommand("set_active_chat", () => {
    throw new Error("IPC down");
  });
  await fireEvent.click(view.container.querySelector<HTMLButtonElement>('[data-dialog-id="7"]')!);
  await settle(6);
  const beforeUnmount = callsOf("set_active_chat").length;
  expect(beforeUnmount).toBeGreaterThan(2);
  view.unmount();
  await settle(2);
  const afterUnmount = callsOf("set_active_chat");
  expect(afterUnmount.length).toBe(beforeUnmount + 1);
  expect(afterUnmount.at(-1)?.args[0]).toMatchObject({ expectedSlot: "42", peerId: null });
});

it("filters readOutbox activity signals to non-self non-bot users (Swarm P3e) and masks spoiler previews (#10)", async () => {
  const dialogs = [
    makeDialog({ id: 7, kind: "user", bot: false, title: "Alice", readOutbox: 1, lastId: 1 }),
    makeDialog({ id: 8, kind: "user", bot: true, title: "HelperBot", readOutbox: 1, lastId: 1 }),
    makeDialog({ id: 42, kind: "saved", title: "Избранное", readOutbox: 1, lastId: 1 }),
    makeDialog({ id: -1001, kind: "group", title: "Group", readOutbox: 1, lastId: 1 }),
  ];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  const { container } = render(Main, { props: { me, onstate: vi.fn() } });
  await settle(12);
  const channel = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
  channel.onmessage?.([
    { account: "42", event: { type: "readOutbox", peerId: 7, maxId: 5 } },
    { account: "42", event: { type: "readOutbox", peerId: 8, maxId: 5 } },
    { account: "42", event: { type: "readOutbox", peerId: 42, maxId: 5 } },
    { account: "42", event: { type: "readOutbox", peerId: -1001, maxId: 5 } },
    { account: "42", event: { type: "readOutbox", peerId: 999, maxId: 5 } }, // uncached stub user
    {
      account: "42",
      event: {
        type: "message",
        peer: { kind: "user", title: "Alice", photoId: null },
        message: {
          id: 10,
          peerId: 7,
          text: "Hello SECRET!",
          date: 1700000100,
          outgoing: false,
          kind: "text",
          entities: [{ kind: "spoiler", offset: 6, length: 6 }],
        },
      },
    },
  ]);
  await settle(4);
  expect(getPeerActivitySignal("42", 7)).toBeGreaterThan(0);
  expect(getPeerActivitySignal("42", 999)).toBeGreaterThan(getPeerActivitySignal("42", 7));
  expect(getPeerActivitySignal("42", 8)).toBe(0);
  expect(getPeerActivitySignal("42", 42)).toBe(0);
  expect(getPeerActivitySignal("42", -1001)).toBe(0);
  const aliceRow = container.querySelector<HTMLElement>('[data-dialog-id="7"]');
  expect(aliceRow?.textContent).toContain("Hello ••••••!");
  expect(aliceRow?.textContent).not.toContain("SECRET");
});

it.each(["save", "delete"])("%s old ACK reconciles rather than replacing newer list", async (mode) => {
  const ui = await mountFolders();
  await fireEvent.contextMenu(ui.tab(2));
  await vi.dynamicImportSettled();
  await settle();
  const modal = document.querySelector<HTMLElement>(".fm-modal")!;
  const gate = deferredInvoke<Folder[]>(mode + "_folder");
  if (mode === "save") {
    await fireEvent.input(modal.querySelector<HTMLInputElement>("input[placeholder='Название папки']")!, {
      target: { value: "Edited" },
    });
    await fireEvent.submit(modal.querySelector("form")!);
  } else {
    await fireEvent.click(modal.querySelector<HTMLButtonElement>('[data-delete-id="2"]')!);
    await settle();
    await fireEvent.click(modal.querySelector<HTMLButtonElement>('button[aria-label^="Подтвердить удаление"]')!);
  }
  await settle();
  expect(callsOf(mode + "_folder")).toHaveLength(1);
  const live = mode === "save" ? [folder(2), folder(4)] : [folder(4)];
  stubCommand("folders", live);
  ui.refresh();
  await settle();
  expect(ui.tab(3)).toBeNull();
  expect(ui.tab(4)).toBeTruthy();
  gate.resolve(mode === "save" ? [{ ...folder(2), title: "Edited" }, folder(3)] : [folder(3)]);
  await settle();
  expect(ui.tab(4)).toBeTruthy();
  expect(ui.tab(3)).toBeNull();
});

it("reconciles an editor save when a newer refresh started but has not resolved", async () => {
  const ui = await mountFolders();
  await fireEvent.contextMenu(ui.tab(2));
  await vi.dynamicImportSettled();
  await settle();
  const modal = document.querySelector<HTMLElement>(".fm-modal")!;
  const save = deferredInvoke<Folder[]>("save_folder");
  await fireEvent.input(modal.querySelector<HTMLInputElement>("input[placeholder='Название папки']")!, {
    target: { value: "Edited" },
  });
  await fireEvent.submit(modal.querySelector("form")!);
  const olderRefresh = deferredInvoke<Folder[]>("folders");
  const count = callsOf("folders").length;
  ui.refresh();
  await settle();
  const updated = [{ ...folder(2), title: "Edited" }, folder(4)];
  stubCommand("folders", updated);
  save.resolve([{ ...folder(2), title: "Edited" }, folder(3)]);
  await settle();
  expect(callsOf("folders")).toHaveLength(count + 2);
  expect(ui.tab(4)).toBeTruthy();
  expect(ui.tab(3)).toBeNull();
  olderRefresh.resolve([folder(2), folder(3)]);
  await settle();
  expect(ui.tab(4)).toBeTruthy();
  expect(ui.tab(3)).toBeNull();
});

it.each(["discard", "stay"])("drains native navigation in FIFO order after discard decision = %s", async (decision) => {
  const { enqueueShellActions, pendingShellActionsQueue } = await import("../../lib/ipc");
  stubCommand("app_passcode_status", {
    enabled: false, hasPanicCode: false, autoLockMinutes: 0,
    failedAttempts: 0, cooldownRemainingSec: 0, corrupt: false,
  });
  stubCommand("take_pending_shell_action", []);
  stubCommand("history", []);
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  try {
    const ui = await mountFolders();
    await fireEvent.contextMenu(ui.tab(2));
    await vi.dynamicImportSettled();
    await settle();
    const modal = document.querySelector<HTMLElement>(".fm-modal")!;
    await fireEvent.input(modal.querySelector<HTMLInputElement>("input[placeholder='Название папки']")!, {
      target: { value: "Edited" },
    });
    const sequence = () => callsOf("history").map(c => (c.args[0] as { peerId: number }).peerId);
    const before = sequence().length;
    enqueueShellActions([{ kind: "open_saved" }, { kind: "open_peer", peerId: 9, slot: "42" }]);
    await settle(30);
    expect(pendingShellActionsQueue.length).toBe(1);
    expect(sequence().slice(before)).toEqual([]);
    expect(document.querySelector('[role="alertdialog"]')).toBeTruthy();
    if (decision === "discard") {
      const discard = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
        .find(x => x.textContent?.includes("Не сохранять"))!;
      await fireEvent.click(discard);
    } else await fireEvent.keyDown(window, { key: "Escape" });
    await settle(30);
    const requested = sequence().slice(before);
    expect(requested.at(-1)).toBe(9);
    expect(requested.slice(requested.indexOf(9) + 1)).not.toContain(42);
    // The Saved stub proves this action took effect before the later peer.
    // The chat can coalesce history loads in consecutive navigation.
    expect(!!document.querySelector('[data-dialog-id="42"]')).toBe(decision === "discard");
    expect(!!document.querySelector(".fm-modal")).toBe(decision === "stay");
  } finally {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    pendingShellActionsQueue.length = 0;
  }
});

it.each(["pin", "manager-order"])("reconciles stale %s ACK with a newer refresh still in flight", async (mode) => {
  const ui = await mountFolders();
  const command = mode === "pin" ? "save_folder" : "reorder_folders";
  const write = deferredInvoke<Folder[]>(command);
  if (mode === "pin") {
    await fireEvent.click(ui.tab(2));
    (await ui.pinAction("Bob")).action();
  } else {
    const modal = await ui.manager();
    await fireEvent.click(modal.querySelector<HTMLButtonElement>('[aria-label="Переместить папку «Folder 3» вверх"]')!);
  }
  await settle();
  const before = callsOf("folders").length;
  const overlapping = deferredInvoke<Folder[]>("folders");
  ui.refresh();
  await settle();
  expect(callsOf("folders")).toHaveLength(before + 1);
  const reconcile = deferredInvoke<Folder[]>("folders");
  const pinned = { ...folder(2), include: [9, 7], pinnedPeers: [9] };
  write.resolve(mode === "pin" ? [pinned, folder(3)] : [folder(3), folder(2)]);
  await settle();
  expect(callsOf("folders")).toHaveLength(before + 2);
  expect(document.querySelector(".folder-refresh-notice")?.textContent).toContain("Обновляем список");
  reconcile.resolve(mode === "pin" ? [pinned, folder(4)] : [folder(4), folder(2)]);
  await settle();
  overlapping.resolve(mode === "pin" ? [pinned, folder(5)] : [folder(2), folder(5)]);
  await settle();
  expect(ui.tab(3)).toBeNull();
  expect(ui.tab(4)).toBeTruthy();
  expect(ui.tab(5)).toBeNull();
  expect(document.querySelector(".folder-refresh-notice")).toBeNull();
  expect(callsOf(command)).toHaveLength(1);
  if (mode === "pin") expect((await ui.pinAction("Bob")).icon).toBe("unpin");
  else expect(ui.order()).toEqual([2, 4]);
});

it("reports a failed post-save refresh and retries only the read", async () => {
  const ui = await mountFolders();
  await fireEvent.contextMenu(ui.tab(2));
  await vi.dynamicImportSettled();
  await settle();
  const modal = document.querySelector<HTMLElement>(".fm-modal")!;
  const write = deferredInvoke<Folder[]>("save_folder");
  await fireEvent.input(modal.querySelector<HTMLInputElement>("input[placeholder='Название папки']")!, { target: { value: "Edited" } });
  await fireEvent.submit(modal.querySelector("form")!);
  await settle();
  stubCommand("folders", [folder(2), folder(4)]);
  ui.refresh();
  await settle();
  const before = callsOf("folders").length;
  const reconcile = deferredInvoke<Folder[]>("folders");
  write.resolve([{ ...folder(2), title: "Edited" }, folder(3)]);
  await settle();
  expect(callsOf("folders")).toHaveLength(before + 1);
  reconcile.reject(new Error("offline"));
  await settle();
  const notice = modal.querySelector<HTMLElement>(".folder-refresh-notice")!;
  expect(notice.querySelector('[role="alert"]')?.textContent).toContain("Изменения папок сохранены");
  expect(ui.tab(2).textContent).toContain("Folder 2");
  expect(ui.tab(4)).toBeTruthy();
  expect(modal.querySelector("input[placeholder='Название папки']")).toBeNull();

  // Closing the manager does not discard the retry, nor does the retry
  // repeat creation, deletion or renaming.
  await fireEvent.keyDown(window, { key: "Escape" });
  await settle();
  expect(document.querySelector(".fm-modal")).toBeNull();
  const retry = deferredInvoke<Folder[]>("folders");
  const retryButton = document.querySelector<HTMLButtonElement>(".folder-refresh-notice button")!;
  expect(retryButton.textContent).toContain("Обновить список папок");
  await fireEvent.click(retryButton);
  await settle();
  expect(callsOf("folders")).toHaveLength(before + 2);
  expect(document.querySelector(".folder-refresh-notice")?.textContent).toContain("Обновляем список");
  expect(callsOf("save_folder")).toHaveLength(1);
  retry.resolve([{ ...folder(2), title: "Edited" }, folder(4)]);
  await settle();
  expect(ui.tab(2).textContent).toContain("Edited");
  expect(ui.tab(3)).toBeNull();
  expect(ui.tab(4)).toBeTruthy();
  expect(document.querySelector(".folder-refresh-notice")).toBeNull();
});

it("discards late reconciliation status/results after A → B → A", async () => {
  const bob = { ...me, id: 84, name: "Bob" };
  stubCommand("accounts_list", [me, bob].map(user => ({ ...user, slot: String(user.id), userId: user.id, unread: 0, online: true })));
  stubCommand("accounts_switch", (args: unknown[]) => ({ stage: "ready", me: (args[0] as {slot: string}).slot === "84" ? bob : me }));
  const ui = await mountFolders();
  await fireEvent.click(ui.tab(2));
  const write = deferredInvoke<Folder[]>("save_folder");
  (await ui.pinAction("Bob")).action();
  await settle();
  ui.refresh();
  await settle();
  const reconcile = deferredInvoke<Folder[]>("folders");
  write.resolve([{ ...folder(2), pinnedPeers: [9] }, folder(3)]);
  await settle();
  expect(document.querySelector(".folder-refresh-notice")?.textContent).toContain("Обновляем список");
  const select = async (name: string) => {
    await fireEvent.click(document.querySelector<HTMLButtonElement>(".menu-trigger-btn")!);
    await settle();
    await fireEvent.click(document.querySelector<HTMLButtonElement>('.account[title="' + name + '"] .account-switch')!);
    await settle();
  };
  stubCommand("folders", (args: unknown[]) => (args[0] as { slot: string }).slot === "84" ? [folder(84)] : [folder(42)]);
  await select("Bob");
  expect(ui.tab(84)).toBeTruthy();
  expect(document.querySelector(".folder-refresh-notice")).toBeNull();
  await select("Alice");
  expect(ui.tab(42)).toBeTruthy();
  reconcile.reject(new Error("old write refresh failed"));
  await settle();
  expect(ui.tab(42)).toBeTruthy();
  expect(ui.tab(2)).toBeNull();
  expect(document.querySelector(".folder-refresh-notice")).toBeNull();
  expect(callsOf("save_folder")).toHaveLength(1);
});
