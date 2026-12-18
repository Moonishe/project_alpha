import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { flushSync } from "svelte";
import ContextMenu from "../ContextMenu.svelte";
import { activateAccount, forgetMediaUrls, type ReadParticipant } from "../ipc";
import { closeMenu, contextMenu, openMenu, type MessageSeenMenuRow } from "../menu.svelte";
import { createMessageSeenQueries } from "../messageSeen";
import { settings } from "../settings.svelte";
import { messageElement, mountChat, openContextMenu, settle } from "../test-setup/chat";
import { makeMessage } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

const readers: ReadParticipant[] = Array.from({ length: 4 }, (_, i) => ({
  userId: 9100 + i, name: `Reader ${i + 1}`, photoId: `receipt-photo-${i}`, date: 1_700_000_100 + i,
}));

function openSeen(row: MessageSeenMenuRow) {
  openMenu(new MouseEvent("contextmenu"), [{ label: "Другая команда", action: vi.fn() }], null, undefined, [], null, row);
  flushSync();
}

beforeEach(() => {
  closeMenu();
  forgetMediaUrls();
  settings.avatars = true;
  stubCommand("avatar", "asset://receipt-avatar.jpg");
});

afterEach(() => {
  closeMenu();
  cleanup();
  forgetMediaUrls();
});

describe("message seen menu row", () => {
  it("loads on open, limits the avatar stack, uses the row slot and opens through the keyboard", async () => {
    activateAccount("222");
    render(ContextMenu);
    const load = vi.fn(async () => readers);
    const action = vi.fn(() => expect(document.querySelector(".menu")).toBeNull());
    const row = { slot: "111", load, action };
    await settle();
    expect(load).not.toHaveBeenCalled();
    openSeen(row);
    await settle();
    const button = document.querySelector<HTMLButtonElement>(".message-seen-row")!;
    expect(button.getAttribute("aria-label")).toBe("Прочитали 4. Открыть полный список");
    expect(button.querySelectorAll(".seen-avatar")).toHaveLength(3);
    expect(callsOf("avatar")).toHaveLength(3);
    expect(callsOf("avatar").map(call => call.args[0])).toEqual(readers.slice(0, 3).map(reader => ({
      slot: "111", peerId: reader.userId, photoId: reader.photoId,
    })));
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(button);
    await userEvent.setup().keyboard("{Enter}");
    await settle();
    expect(action).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
  });

  it("aborts a replaced row and ignores its late result", async () => {
    render(ContextMenu);
    let answer!: (list: ReadParticipant[]) => void;
    let pendingSignal!: AbortSignal;
    openSeen({ slot: "111", load: signal => {
      pendingSignal = signal;
      return new Promise(resolve => { answer = resolve; });
    }, action: vi.fn() });
    await settle();
    openSeen({ slot: "222", load: async () => readers.slice(0, 1), action: vi.fn() });
    await settle();
    expect(pendingSignal.aborted).toBe(true);
    answer(readers);
    await settle();
    expect(document.querySelector(".message-seen-row")?.textContent).toContain("Прочитали 1");
    expect(document.querySelectorAll(".seen-avatar")).toHaveLength(1);
  });

  it("skips empty and unavailable receipts during keyboard navigation", async () => {
    render(ContextMenu);
    openSeen({ slot: "111", load: async () => [], action: vi.fn() });
    await settle();
    expect(document.querySelector<HTMLButtonElement>(".message-seen-row")?.disabled).toBe(true);
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toContain("Другая команда");
    openSeen({ slot: "111", load: async () => { throw new Error("receipt unavailable"); }, action: vi.fn() });
    await settle();
    expect(document.querySelector(".message-seen-row")).toBeNull();
    expect(document.querySelector(".menu")?.textContent).toContain("Другая команда");
  });
});

describe("chat receipt preview integration", () => {
  it("lazily checks a small group and shares the cached full list with the info card", async () => {
    stubCommand("peer_info", { kind: "group", members: 25 });
    stubCommand("message_read_participants", readers);
    render(ContextMenu);
    mountChat({ slot: "111", dialog: { id: -7, kind: "group" }, cached: [makeMessage(10, { peerId: -7, outgoing: true })] });
    await settle();
    expect(callsOf("message_read_participants")).toHaveLength(0);
    expect(callsOf("peer_info")).toHaveLength(0);
    openContextMenu(messageElement(10));
    await settle();
    expect(callsOf("peer_info").map(call => call.args[0])).toEqual([{ slot: "111", peerId: -7 }]);
    expect(callsOf("message_read_participants").map(call => call.args[0])).toEqual([{ slot: "111", peerId: -7, messageId: 10 }]);
    document.querySelector<HTMLButtonElement>(".message-seen-row")!.click();
    await settle();
    expect(document.querySelector(".menu")).toBeNull();
    expect(document.querySelector(".msg-info")?.textContent).toContain("Прочитали (4)");
    expect(document.querySelectorAll(".msg-info-item-time")).toHaveLength(4);
    expect(document.querySelector(".msg-info")?.textContent).toContain("Reader 4");
    expect(callsOf("message_read_participants")).toHaveLength(1);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
    openContextMenu(messageElement(10));
    await settle();
    expect(document.querySelector(".message-seen-row")?.textContent).toContain("Прочитали 4");
    expect(callsOf("peer_info")).toHaveLength(1);
    expect(callsOf("message_read_participants")).toHaveLength(1);
  });

  it.each([101, null])("does not request receipts for a group with %s known members", async (members) => {
    stubCommand("peer_info", { kind: "group", members });
    render(ContextMenu);
    mountChat({ slot: "111", dialog: { id: -7, kind: "group" }, cached: [makeMessage(10, { peerId: -7, outgoing: true })] });
    await settle();
    openContextMenu(messageElement(10));
    await settle();
    expect(callsOf("peer_info")).toHaveLength(1);
    expect(callsOf("message_read_participants")).toHaveLength(0);
    expect(document.querySelector(".message-seen-row")).toBeNull();
  });

  it("does not start the receipt RPC if the menu closes during the group-size check", async () => {
    const metadata = deferredInvoke("peer_info");
    render(ContextMenu);
    mountChat({ slot: "111", dialog: { id: -7, kind: "group" }, cached: [makeMessage(10, { peerId: -7, outgoing: true })] });
    await settle();
    openContextMenu(messageElement(10));
    await settle();
    closeMenu();
    await settle();
    metadata.resolve({ kind: "group", members: 25 });
    await settle();
    expect(callsOf("message_read_participants")).toHaveLength(0);
  });

  it("keeps the preview cache scoped by account and leaves incoming messages without a row", async () => {
    const queries = createMessageSeenQueries();
    stubCommand("peer_info", { kind: "group", members: 25 });
    stubCommand("message_read_participants", readers);
    await queries.preview("111", -7, 10, new AbortController().signal);
    await queries.preview("222", -7, 10, new AbortController().signal);
    expect(callsOf("message_read_participants").map(call => call.args[0])).toEqual([
      { slot: "111", peerId: -7, messageId: 10 }, { slot: "222", peerId: -7, messageId: 10 },
    ]);
    render(ContextMenu);
    mountChat({ slot: "111", dialog: { id: -7, kind: "group" }, cached: [makeMessage(10, { peerId: -7 })] });
    await settle();
    openContextMenu(messageElement(10));
    await settle();
    expect(contextMenu.seenRow).toBeNull();
    expect(callsOf("message_read_participants")).toHaveLength(2);
  });
});
