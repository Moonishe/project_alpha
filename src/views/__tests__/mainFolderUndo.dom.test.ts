import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import type { Folder, FolderMembershipPreview, FolderMembershipResult } from "../../lib/ipc";
import { closeMenu, contextMenu } from "../../lib/menu.svelte";
import { clearToast } from "../../lib/notify.svelte";
import { makeDialog, makeSettings } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import { settings } from "../../lib/settings.svelte";

function makeFolder(id: number, title: string, extra: Partial<Folder> = {}): Folder {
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
    ...extra,
  };
}

function makePreview(folderId: number, peerIds: number[], token: string, extra: Partial<FolderMembershipPreview> = {}): FolderMembershipPreview {
  return { token, slot: "42", generation: 1, selfId: 42, folderId, peerIds, excludedIds: [], ...extra };
}

function makeResult(folderId: number, peerIds: number[], extra: Partial<FolderMembershipResult> = {}): FolderMembershipResult {
  return {
    slot: "42",
    generation: 1,
    folderId,
    confirmedIds: peerIds,
    unchangedIds: [],
    delta: peerIds.map((peerId) => ({
      peerId,
      beforeInclude: [],
      afterInclude: [0],
      beforeExclude: [],
      afterExclude: [],
    })),
    undoToken: `undo-${folderId}`,
    uncertain: false,
    ...extra,
  };
}

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };
const originalPosition = settings.folderPosition;
const originalStreamerMode = settings.streamerMode;

beforeEach(() => {
  localStorage.clear();
  settings.folderPosition = "side";
  const dialogs = [
    makeDialog({ id: 7, title: "Chat Seven" }),
    makeDialog({ id: 9, title: "Chat Nine" }),
    makeDialog({ id: 11, title: "Chat Eleven" }),
  ];
  stubCommand("get_settings", makeSettings());
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => [
    makeFolder(2, "Работа", { include: [7] }),
    makeFolder(3, "Личное", { include: [] }),
  ]);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
});

afterEach(() => {
  clearToast();
  closeMenu();
  cleanup();
  settings.folderPosition = originalPosition;
  settings.streamerMode = originalStreamerMode;
});

async function mountMain(props: Record<string, unknown> = {}) {
  const view = render(Main, { props: { me, onstate: vi.fn(), ...props } });
  render(ContextMenu);
  await settle(12);
  return view;
}

async function triggerContextAdd(container: HTMLElement, dialogTitle: string, targetFolderTitle: string) {
  const row = [...container.querySelectorAll<HTMLButtonElement>("button.dialog")].find((d) => d.textContent?.includes(dialogTitle));
  expect(row).toBeTruthy();
  await fireEvent.contextMenu(row!);
  const folderItem = contextMenu.items.find((item) => item.label === "В папку…");
  expect(folderItem?.submenu).toBeTruthy();
  const target = folderItem!.submenu!.find((item) => item.label.includes(targetFolderTitle));
  expect(target).toBeDefined();
  closeMenu();
  target!.action();
  await settle(8);
}

async function triggerContextMove(container: HTMLElement, folderId: number, dialogTitle: string, targetFolderTitle: string) {
  const tab = container.querySelector<HTMLButtonElement>(`.tab[data-folder-id="${folderId}"]`);
  expect(tab).toBeTruthy();
  await fireEvent.click(tab!);
  await settle(6);
  const row = [...container.querySelectorAll<HTMLButtonElement>("button.dialog")].find((d) => d.textContent?.includes(dialogTitle));
  expect(row).toBeTruthy();
  await fireEvent.contextMenu(row!);
  const moveItem = contextMenu.items.find((item) => item.label === "Переместить в…");
  expect(moveItem?.submenu).toBeTruthy();
  const target = moveItem!.submenu!.find((item) => item.label.includes(targetFolderTitle));
  expect(target).toBeDefined();
  closeMenu();
  target!.action();
  await settle(8);
}

function undoCard(container: HTMLElement) {
  return container.querySelector<HTMLElement>(".archive-undo");
}

describe("Main folder undo & move safety (A2/C2)", () => {
  it("allows two consecutive successful folder undos in the same slot without getting stuck busy", async () => {
    let seq = 0;
    stubCommand("prepare_folder_membership", ([payload]: any) => makePreview(payload.input.folderId, payload.input.peerIds, `prep-${++seq}`));
    stubCommand("apply_folder_membership", ([payload]: any) => makeResult(3, [9], { undoToken: `undo-${payload.token}` }));
    stubCommand("undo_folder_membership", () => makeResult(3, [9], { undoToken: null, delta: [] }));

    const { container } = await mountMain();

    await triggerContextAdd(container, "Chat Nine", "Личное");
    const firstCard = undoCard(container);
    expect(firstCard).not.toBeNull();
    const dismissBtn = [...firstCard!.querySelectorAll("button")].at(-1)!;
    expect(dismissBtn.getAttribute("aria-label")).toBe("Закрыть уведомление о папке");
    expect(dismissBtn.getAttribute("aria-label")?.toLowerCase()).not.toContain("архив");

    await fireEvent.click(firstCard!.querySelector("button")!);
    await settle(10);
    expect(callsOf("undo_folder_membership")).toHaveLength(1);
    expect(undoCard(container)).toBeNull();

    // Second add + undo must NOT be blocked by a stuck busy flag.
    await triggerContextAdd(container, "Chat Nine", "Личное");
    const secondCard = undoCard(container);
    expect(secondCard).not.toBeNull();
    const secondUndoBtn = secondCard!.querySelector("button")!;
    expect(secondUndoBtn.disabled).toBe(false);
    await fireEvent.click(secondUndoBtn);
    await settle(10);
    expect(callsOf("undo_folder_membership")).toHaveLength(2);
    expect(undoCard(container)).toBeNull();
  });

  it("keeps undo retryable and re-reads folders on error and on uncertain response", async () => {
    stubCommand("prepare_folder_membership", ([payload]: any) => makePreview(payload.input.folderId, payload.input.peerIds, "prep-u"));
    stubCommand("apply_folder_membership", () => makeResult(3, [9], { undoToken: "undo-u" }));

    const { container } = await mountMain();
    await triggerContextAdd(container, "Chat Nine", "Личное");
    const foldersBefore = callsOf("folders").length;

    // First attempt: uncertain response -> re-reads folders and stays retryable.
    stubCommand("undo_folder_membership", () => makeResult(3, [], { uncertain: true, undoToken: null }));
    await fireEvent.click(undoCard(container)!.querySelector("button")!);
    await settle(10);
    expect(callsOf("folders").length).toBeGreaterThan(foldersBefore);
    expect(undoCard(container)).not.toBeNull();
    expect(undoCard(container)!.querySelector("button")!.textContent).toBe("Повторить");
    expect(undoCard(container)!.querySelector("button")!.disabled).toBe(false);

    // Second attempt: network error -> re-reads folders and stays retryable.
    const foldersBeforeErr = callsOf("folders").length;
    stubCommand("undo_folder_membership", () => { throw new Error("network timeout"); });
    await fireEvent.click(undoCard(container)!.querySelector("button")!);
    await settle(10);
    expect(callsOf("folders").length).toBeGreaterThan(foldersBeforeErr);
    expect(undoCard(container)).not.toBeNull();
    expect(undoCard(container)!.querySelector("button")!.disabled).toBe(false);

    // Third attempt: confirmed -> clears card.
    stubCommand("undo_folder_membership", () => makeResult(3, [9], { undoToken: null, delta: [] }));
    await fireEvent.click(undoCard(container)!.querySelector("button")!);
    await settle(10);
    expect(callsOf("undo_folder_membership")).toHaveLength(3);
    expect(undoCard(container)).toBeNull();
  });

  it("keeps the prior undo card when excluded confirmation is cancelled, and applies on confirm", async () => {
    stubCommand("prepare_folder_membership", ([payload]: any) => {
      if (payload.input.peerIds.includes(11)) {
        return makePreview(3, [11], "prep-excl", { excludedIds: [11] });
      }
      return makePreview(3, payload.input.peerIds, "prep-ok");
    });
    stubCommand("apply_folder_membership", ([payload]: any) => {
      if (payload.token === "prep-excl") {
        return makeResult(3, [11], { undoToken: "undo-excl" });
      }
      return makeResult(3, [9], { undoToken: "undo-ok" });
    });

    const { container } = await mountMain();
    await triggerContextAdd(container, "Chat Nine", "Личное");
    expect(undoCard(container)?.textContent).toContain("Добавлено в «Личное»: 1");

    // Dropping excluded chat opens confirmation; cancelling preserves the existing undo card.
    await triggerContextAdd(container, "Chat Eleven", "Личное");
    expect(await screen.findByText(/вручную исключено 1/i)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    await settle(6);
    expect(callsOf("apply_folder_membership")).toHaveLength(1);
    expect(undoCard(container)?.textContent).toContain("Добавлено в «Личное»: 1");

    // Confirming sends confirmExclusions: true and replaces the undo card with the new delta.
    await triggerContextAdd(container, "Chat Eleven", "Личное");
    await fireEvent.click(await screen.findByRole("button", { name: "Снять исключения и добавить" }));
    await settle(10);
    expect(callsOf("apply_folder_membership")[1].args[0]).toEqual({
      slot: "42", token: "prep-excl", confirmExclusions: true,
    });
    expect(undoCard(container)?.textContent).toContain("Добавлено в «Личное»: 1");
  });

  it("serializes a new folder op started before the previous undo finishes without leaving the new card busy", async () => {
    let seq = 0;
    stubCommand("prepare_folder_membership", ([payload]: any) => makePreview(payload.input.folderId, payload.input.peerIds, `prep-q-${++seq}`));
    stubCommand("apply_folder_membership", ([payload]: any) => makeResult(3, [payload.token === "prep-q-1" ? 9 : 11], { undoToken: `undo-${payload.token}` }));

    const { container } = await mountMain();
    await triggerContextAdd(container, "Chat Nine", "Личное");
    const firstUndo = deferredInvoke<FolderMembershipResult>("undo_folder_membership");
    await fireEvent.click(undoCard(container)!.querySelector("button")!);
    await settle(4);
    expect(undoCard(container)!.querySelector("button")!.disabled).toBe(true);

    // Start a new folder op while undo 1 is still in-flight.
    await triggerContextAdd(container, "Chat Eleven", "Личное");
    expect(callsOf("prepare_folder_membership")).toHaveLength(1);

    // Finish undo 1: queued op 2 executes and shows a fresh, enabled undo card.
    firstUndo.resolve(makeResult(3, [9], { undoToken: null, delta: [] }));
    await settle(16);
    expect(callsOf("prepare_folder_membership")).toHaveLength(2);
    const secondCard = undoCard(container);
    expect(secondCard).not.toBeNull();
    expect(secondCard!.querySelector("button")!.disabled).toBe(false);
    expect(secondCard!.querySelector("button")!.textContent).toBe("Отменить");
  });

  it("reports both folders and retains step-1 undo when A -> B move fails on removing from A", async () => {
    stubCommand("prepare_folder_membership", ([payload]: any) => {
      if (payload.input.operation === "add") {
        return makePreview(3, [7], "prep-add-b");
      }
      return makePreview(2, [7], "prep-rem-a");
    });
    stubCommand("apply_folder_membership", ([payload]: any) => {
      if (payload.token === "prep-add-b") {
        return makeResult(3, [7], { undoToken: "undo-add-b" });
      }
      throw new Error("Сначала подтвердите снятие закрепления");
    });

    const { container } = await mountMain();
    await triggerContextMove(container, 2, "Chat Seven", "Личное");
    await settle(10);

    expect(container.textContent).toContain("Добавлено в «Личное» (1)");
    expect(container.textContent).toContain("остались в «Работа»");
    expect(undoCard(container)).not.toBeNull();
  });

  it("confirms a lost archive response from swipe Retry without a second write or undo", async () => {
    stubCommand("archive_dialog", () => { throw new Error("timeout"); });
    stubCommand("dialog_archive_state", true);
    const { container } = await mountMain();
    const row = container.querySelector<HTMLButtonElement>('[data-dialog-id="7"]')!;
    row.getBoundingClientRect = () => new DOMRect(0, 0, 360, 66);
    const pointer = (type: string, clientX: number) => new PointerEvent(type, {
      pointerId: 1, button: 0, bubbles: true, cancelable: true, clientX, clientY: 20,
    });
    row.dispatchEvent(pointer("pointerdown", 100));
    window.dispatchEvent(pointer("pointermove", 190));
    window.dispatchEvent(pointer("pointerup", 190));
    await settle(10);
    const reads = callsOf("load_dialogs").length;
    await fireEvent.click(container.querySelector<HTMLButtonElement>(".archive-failure-banner button")!);
    await settle(10);
    expect(callsOf("dialog_archive_state")[0]?.args[0]).toEqual({slot: "42", peerId: 7});
    expect(callsOf("load_dialogs")).toHaveLength(reads);
    expect(callsOf("archive_dialog")).toHaveLength(1);
    expect(container.querySelector(".archive-failure-banner")).toBeNull();
    expect(undoCard(container)).toBeNull();
    expect(container.querySelector('[data-dialog-id="7"]')).toBeNull();
  });

  it("reconciles an old chat by peer without consuming any dialog pages", async () => {
    const oldDialog = makeDialog({ id: 77, title: "Very Old Chat", archived: false });
    const page1 = [makeDialog({ id: 7, title: "Chat Seven" })];
    stubCommand("cached_dialogs", () => [...page1, oldDialog]);
    stubCommand("load_dialogs", ([payload]: any) => {
      if (payload.reset) return { dialogs: page1, done: false, start: 0, resync_id: 5 };
      return { dialogs: [oldDialog], done: true, start: 1, resync_id: 5 };
    });

    let archiveCalls = 0;
    stubCommand("archive_dialog", () => {
      archiveCalls++;
      if (archiveCalls === 1) throw new Error("timeout");
      return undefined;
    });

    const { container } = await mountMain();
    const row = [...container.querySelectorAll<HTMLButtonElement>("button.dialog")].find((d) => d.textContent?.includes("Very Old Chat"));
    expect(row).toBeTruthy();
    await fireEvent.contextMenu(row!);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "В архив" }));
    await settle(10);
    expect(archiveCalls).toBe(1);

    const reads = callsOf("load_dialogs").length;
    stubCommand("dialog_archive_state", false);
    await fireEvent.contextMenu(row!);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "В архив" }));
    await settle(12);
    expect(callsOf("dialog_archive_state")[0]?.args[0]).toEqual({slot: "42", peerId: 77});
    expect(callsOf("load_dialogs")).toHaveLength(reads);
    expect(archiveCalls).toBe(2);
    expect(undoCard(container)).not.toBeNull();
    expect(undoCard(container)!.querySelector("button")?.getAttribute("aria-label")).not.toBe("Закрыть уведомление о папке");
  });

  it("undoes archiving an old chat that is no longer on page 1 of dialogs (clean undo and after-error reconcile)", async () => {
    const oldDialog = makeDialog({ id: 77, title: "Evicted Old Chat", archived: false });
    const page1 = [makeDialog({ id: 7, title: "Chat Seven" })];
    stubCommand("cached_dialogs", () => [...page1, oldDialog]);
    let phase: "initial" | "evict" | "reconcile" = "initial";
    stubCommand("load_dialogs", ([payload]: any) => {
      if (phase === "initial") {
        return { dialogs: [...page1, oldDialog], done: true, start: 0, resync_id: 5 };
      }
      if (phase === "evict") {
        return { dialogs: page1, done: true, start: 0, resync_id: 9 };
      }
      if (payload.reset) {
        return { dialogs: page1, done: false, start: 0, resync_id: 10 };
      }
      return { dialogs: [{ ...oldDialog, archived: true }], done: true, start: 1, resync_id: 10 };
    });

    const archiveCalls: Array<{ peerId: number; archived: boolean }> = [];
    stubCommand("archive_dialog", ([payload]: any) => {
      archiveCalls.push({ peerId: payload.peerId, archived: payload.archived });
      if (archiveCalls.length === 2) throw new Error("timeout on undo");
      return undefined;
    });

    const { container } = await mountMain();
    const row = container.querySelector<HTMLButtonElement>('[data-dialog-id="77"]');
    expect(row).toBeTruthy();

    // Archive chat 77 successfully (call 1).
    await fireEvent.contextMenu(row!);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "В архив" }));
    await settle(10);
    expect(archiveCalls).toEqual([{ peerId: 77, archived: true }]);
    expect(undoCard(container)).not.toBeNull();

    // Evict chat 77 from `dialogs` via a complete page-1 refresh.
    phase = "evict";
    const channel = (callsOf("subscribe")[0].args[0] as { onEvent: any }).onEvent;
    channel.onmessage?.([{ account: "42", event: { type: "resyncRequired" } }]);
    await settle(10);
    expect(container.querySelector('[data-dialog-id="77"]')).toBeNull();

    // Undo click 1 (call 2): fails with timeout even though chat 77 isn't in `dialogs` — must NOT silently no-op!
    phase = "reconcile";
    await fireEvent.click(undoCard(container)!.querySelector("button")!);
    await settle(10);
    expect(archiveCalls).toHaveLength(2);
    expect(archiveCalls[1]).toEqual({ peerId: 77, archived: false });
    expect(undoCard(container)).not.toBeNull();
    expect(undoCard(container)!.querySelector("button")!.textContent).toBe("Повторить");

    // The peer is outside the list and has no known page number.
    const reads = callsOf("load_dialogs").length;
    stubCommand("dialog_archive_state", true);
    await fireEvent.click(undoCard(container)!.querySelector("button")!);
    await settle(12);
    expect(callsOf("dialog_archive_state")[0]?.args[0]).toEqual({slot: "42", peerId: 77});
    expect(callsOf("load_dialogs")).toHaveLength(reads);
    expect(archiveCalls).toHaveLength(3);
    expect(archiveCalls[2]).toEqual({ peerId: 77, archived: false });
    expect(undoCard(container)).toBeNull();
  });

  it("handles clean undoArchive for an old chat evicted from dialogs without throwing or no-oping", async () => {
    const oldDialog = makeDialog({ id: 88, title: "Old Evicted Clean", archived: false });
    const page1 = [makeDialog({ id: 7, title: "Chat Seven" })];
    stubCommand("cached_dialogs", () => [...page1, oldDialog]);
    let evictAfterArchive = false;
    stubCommand("load_dialogs", () => ({
      dialogs: evictAfterArchive ? page1 : [...page1, oldDialog],
      done: true,
      start: 0,
      resync_id: evictAfterArchive ? 3 : 2,
    }));

    const archiveCalls: Array<{ peerId: number; archived: boolean }> = [];
    stubCommand("archive_dialog", ([payload]: any) => {
      archiveCalls.push({ peerId: payload.peerId, archived: payload.archived });
      return undefined;
    });

    const { container } = await mountMain();
    const row = container.querySelector<HTMLButtonElement>('[data-dialog-id="88"]');
    expect(row).toBeTruthy();
    await fireEvent.contextMenu(row!);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "В архив" }));
    await settle(10);
    expect(archiveCalls).toEqual([{ peerId: 88, archived: true }]);

    // Evict chat 88 from `dialogs` via a page-1 refresh, then click clean undo.
    evictAfterArchive = true;
    const channel = (callsOf("subscribe")[0].args[0] as { onEvent: any }).onEvent;
    channel.onmessage?.([{ account: "42", event: { type: "resyncRequired" } }]);
    await settle(10);
    expect(container.querySelector('[data-dialog-id="88"]')).toBeNull();

    // Clean undo must still send archived: false via receipt fallback instead of no-oping.
    await fireEvent.click(undoCard(container)!.querySelector("button")!);
    await settle(10);
    expect(archiveCalls).toEqual([
      { peerId: 88, archived: true },
      { peerId: 88, archived: false },
    ]);
    expect(undoCard(container)).toBeNull();
  });

  it("masks both source and target folder titles in move undo toast when streamer mode is active", async () => {
    stubCommand("prepare_folder_membership", ([payload]: any) => {
      return makePreview(payload.input.folderId, payload.input.peerIds, `prep-${payload.input.operation}`);
    });
    stubCommand("apply_folder_membership", ([payload]: any) => {
      if (payload.token === "prep-add") return makeResult(3, [7], { undoToken: "undo-add-b" });
      return makeResult(2, [7], { undoToken: "undo-rem-a" });
    });

    const { container } = await mountMain();
    await triggerContextMove(container, 2, "Chat Seven", "Личное");
    await settle(8);
    settings.streamerMode = true;
    await settle(6);

    const cardText = undoCard(container)?.textContent ?? "";
    expect(cardText).toContain("исходной папки");
    expect(cardText).not.toContain("Работа");
    expect(cardText).not.toContain("Личное");
  });

  it("handles A -> B move with an excluded or unchanged peer in source A without false uncertain errors", async () => {
    stubCommand("prepare_folder_membership", ([payload]: any) => {
      if (payload.input.operation === "add") return makePreview(3, [7], "prep-add-b");
      // Server reports excluded peer in source A: remove is a safe no-op for excluded peers.
      return makePreview(2, [7], "prep-rem-a", { excludedIds: [7] });
    });
    stubCommand("apply_folder_membership", ([payload]: any) => {
      if (payload.token === "prep-add-b") return makeResult(3, [7], { undoToken: "undo-add-b" });
      return makeResult(2, [], { confirmedIds: [], unchangedIds: [7], delta: [], undoToken: null, uncertain: false });
    });

    const { container } = await mountMain();
    await triggerContextMove(container, 2, "Chat Seven", "Личное");
    await settle(10);

    expect(container.textContent).not.toContain("требует проверки");
    expect(container.textContent).not.toContain("устарел");
    expect(container.textContent).toContain("без изменений: 1");
    expect(undoCard(container)).not.toBeNull();
  });
});
