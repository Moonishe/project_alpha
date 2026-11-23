import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Main from "../Main.svelte";
import { type AccountInfo, type Dialog, type DialogPage, type Message, type ReadReceipt, type UiEvent } from "../../lib/ipc";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import {
  maybeMessageElement,
  messageElement,
  mountChat,
  settle,
} from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

function dialogRow(title: string): HTMLButtonElement {
  const row = [...document.querySelectorAll<HTMLButtonElement>("button.dialog")].find(
    // Compact rows carry the name in the title attribute, not as text.
    (button) => button.textContent?.includes(title) || button.title === title,
  );
  if (!row) throw new Error(`dialog row "${title}" is not rendered`);
  return row;
}

function mountMain(dialogs: Dialog[]) {
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  return render(Main, { props: { me, onstate: vi.fn() } });
}

/** The event stream Main subscribes to: deliver one event as the backend would. */
function sendEvent(event: UiEvent, account = "42") {
  const subscribed = callsOf("subscribe")[0]?.args[0] as { onEvent: MockChannel } | undefined;
  const channel = subscribed?.onEvent;
  if (!channel) throw new Error("Main did not subscribe to live events");
  channel.onmessage?.([{ account, event }]);
}

type ReadOutboxEvent = Extract<UiEvent, { type: "readOutbox" }>;
const readOutbox = (maxId: number, source: ReadOutboxEvent["source"]): ReadOutboxEvent =>
  ({ type: "readOutbox", peerId: 7, maxId, source });

const header = () => document.querySelector(".chat header")?.textContent ?? "";
const ticks = (id: number) =>
  messageElement(id).querySelector(".ticks")?.getAttribute("aria-label");

beforeEach(() => {
  localStorage.clear();
});

// vitest globals are off, so testing-library does not auto-clean: Main's
// window listeners would survive into the next test otherwise.
afterEach(() => {
  cleanup();
});

describe("readOutbox in the open chat", () => {
  it("keeps the read watermark from cached chat history across the initial dialog page", async () => {
    const page = deferredInvoke<DialogPage>("load_dialogs");
    const dialog = makeDialog({ id: 7, title: "Alice", lastId: 5, lastOutgoing: true });
    const own = makeMessage(5, { peerId: 7, outgoing: true });
    stubCommand("cached_history", () => [own]);
    stubCommand("history", () => {
      // A snapshot produced by history reaches only an attached channel.
      if (callsOf("subscribe").length > 0) sendEvent(readOutbox(5, "snapshot"));
      return [own];
    });
    mountMain([dialog]);
    await settle();
    expect(callsOf("load_dialogs")).toHaveLength(1);
    await fireEvent.click(dialogRow("Alice"));
    await settle(12);

    expect(ticks(5)).toBe("Прочитано");
    expect(header()).not.toContain("прочитано");
    expect(dialogRow("Alice").querySelector(".ticks")?.getAttribute("aria-label")).toBe("Прочитано");

    // Isolate the dialog page: the background prefetch might repair it again.
    stubCommand("history", () => [own]);
    page.resolve({ dialogs: [dialog], done: true, start: 0, resync_id: 1 });
    await settle(12);

    expect(ticks(5)).toBe("Прочитано");
    expect(dialogRow("Alice").querySelector(".ticks")?.getAttribute("aria-label")).toBe("Прочитано");
  });

  it("can still open a cached chat when the event subscription fails", async () => {
    const subscribe = deferredInvoke("subscribe");
    const own = makeMessage(5, { peerId: 7, outgoing: true });
    stubCommand("cached_history", () => [own]);
    mountMain([makeDialog({ id: 7, title: "Alice", lastId: 5, lastOutgoing: true })]);
    await settle();
    subscribe.reject("subscription unavailable");
    await settle(12);

    expect(callsOf("load_dialogs")).toHaveLength(1);
    await fireEvent.click(dialogRow("Alice"));
    await settle(12);
    expect(ticks(5)).toBe("Отправлено");
  });

  it("forwards the event from Main so the live 'прочитано' line appears", async () => {
    const own = makeMessage(5, { peerId: 7, outgoing: true });
    stubCommand("cached_history", () => [own]);
    stubCommand("history", () => [own]);
    mountMain([
      makeDialog({ id: 7, title: "Alice", lastId: 5, lastOutgoing: true }),
    ]);
    await settle();
    await fireEvent.click(dialogRow("Alice"));
    await settle();

    // chat_receipts is empty here: readAt stays null until the live event.
    expect(header()).not.toContain("прочитано");

    sendEvent(readOutbox(5, "live"));
    await settle();

    // Main patched the dialog list, but only the forwarded event reaches
    // Chat.receiveBatch and fills readAt (the header line).
    expect(header()).toContain("прочитано");
    expect(ticks(5)).toBe("Прочитано");
  });

  it("advances ticks without stamping a time when the snapshot arrives after history", async () => {
    const own = makeMessage(5, { peerId: 7, outgoing: true });
    stubCommand("cached_history", () => [own]);
    // Main prefetches the only dialog and Chat requests the page again on open.
    const history = deferredInvoke<Message[]>("history", { callIndex: 1 });
    mountMain([makeDialog({ id: 7, title: "Alice", lastId: 5, lastOutgoing: true })]);
    await settle();
    await fireEvent.click(dialogRow("Alice"));
    await settle();
    expect(callsOf("history")).toHaveLength(2);
    history.resolve([{ ...own, text: "fresh page" }]);
    await settle(12);

    expect(messageElement(5).textContent).toContain("fresh page");
    expect(ticks(5)).toBe("Отправлено");
    expect(header()).not.toContain("прочитано");

    sendEvent(readOutbox(5, "snapshot"));
    await settle();
    expect(ticks(5)).toBe("Прочитано");
    expect(dialogRow("Alice").querySelector(".ticks")?.getAttribute("aria-label")).toBe("Прочитано");
    expect(header()).not.toContain("прочитано");
  });

  it("seeds the tick watermark from the local receipts of a stub dialog", async () => {
    // A chat opened from search starts as a stub with readOutbox 0; the local
    // mirror of the readOutbox events already knows the other side read up to 5.
    stubCommand("chat_receipts", () => [{ maxId: 5, at: 1_700_000_100 }]);
    mountChat({
      slot: "111",
      cached: [makeMessage(5, { outgoing: true })],
      dialog: { unread: 0, readOutbox: 0 },
    });
    await settle(12);

    expect(ticks(5)).toBe("Прочитано");
  });

  it("does not turn an initial readOutbox replay into 'прочитано только что'", async () => {
    // getPeerDialogs replays ReadOutbox for every chat right after opening.
    // While the first page is loading, that event must not claim the messages
    // were read just now — but it must still advance the tick watermark.
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(5, { outgoing: true })],
      dialog: { unread: 0 },
    });
    await settle();
    expect(callsOf("history")).toHaveLength(1);

    view.component.receive(readOutbox(5, "snapshot"));
    await settle();
    expect(header()).not.toContain("прочитано");
    // The watermark itself did advance: only the "read just now" timestamp is
    // suppressed while the first page is in flight.
    expect(ticks(5)).toBe("Прочитано");

    history.resolve([makeMessage(5, { outgoing: true, text: "fresh" })]);
    await settle(12);

    expect(header()).not.toContain("прочитано");
    expect(maybeMessageElement(5)).not.toBeNull();
    expect(ticks(5)).toBe("Прочитано");
  });

  it("keeps the stored receipt timestamp when a later snapshot arrives", async () => {
    // Reconnect-prefetch (Main.prefetch → history head → ReadOutbox) can
    // replay the event for a chat whose read was recorded long ago: the
    // receipts/historic time is worth more than the live moment.
    stubCommand("chat_receipts", () => [{ maxId: 5, at: 1_700_000_100 }]);
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(5, { outgoing: true })],
      dialog: { unread: 0, readOutbox: 0 },
    });
    await settle(12);
    expect(header()).toContain("прочитано");

    view.component.receive(readOutbox(5, "snapshot"));
    await settle();

    expect(header()).toContain("прочитано 15.11.23");
  });

  it("shows the live read time while history is pending and ignores an older snapshot", async () => {
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(5, { outgoing: true })],
      dialog: { unread: 0, readOutbox: 0 },
    });
    await settle();
    expect(callsOf("history")).toHaveLength(1);
    expect(header()).not.toContain("прочитано");

    view.component.receive(readOutbox(5, "live"));
    await settle();
    expect(header()).toContain("прочитано");
    expect(ticks(5)).toBe("Прочитано");
    const liveHeader = header();

    history.resolve([makeMessage(5, { outgoing: true })]);
    await settle();
    view.component.receive(readOutbox(4, "snapshot"));
    await settle();
    expect(ticks(5)).toBe("Прочитано");
    expect(header()).toBe(liveHeader);
  });

  it("keeps the live read time when a pending receipt lookup returns empty", async () => {
    const receipts = deferredInvoke<ReadReceipt[]>("chat_receipts");
    const view = mountChat({
      cached: [makeMessage(5, { outgoing: true })],
      dialog: { unread: 0 },
    });
    await settle(12);
    expect(callsOf("chat_receipts")).toHaveLength(1);

    view.component.receive(readOutbox(5, "live"));
    await settle();
    expect(header()).toContain("прочитано");
    const liveHeader = header();

    receipts.resolve([]);
    await settle();
    expect(header()).toBe(liveHeader);
  });

  it("drops late read events and receipts for the previous account with the same peer", async () => {
    const own = makeMessage(5, { peerId: 7, outgoing: true });
    const oldReceipts = deferredInvoke<ReadReceipt[]>("chat_receipts");
    const bob = { ...me, id: 777, name: "Bob" };
    const account: AccountInfo = { ...bob, userId: bob.id, slot: "777", unread: 0, online: true };
    stubCommand("cached_history", () => [own]);
    stubCommand("history", () => [own]);
    mountMain([makeDialog({ id: 7, title: "Alice", lastId: 5, lastOutgoing: true })]);
    stubCommand("accounts_list", () => [account]);
    stubCommand("accounts_switch", () => ({ stage: "ready", me: bob }));
    await settle();
    await fireEvent.click(dialogRow("Alice"));
    await settle(12);

    sendEvent(readOutbox(5, "live"));
    await settle();
    expect(ticks(5)).toBe("Прочитано");
    expect(header()).toContain("прочитано");

    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: /Bob/ }));
    await settle();
    await fireEvent.click(dialogRow("Alice"));
    await settle(12);

    expect(callsOf("chat_receipts").map(({ args }) => args[0])).toEqual([
      { slot: "42", peerId: 7, limit: 1 },
      { slot: "777", peerId: 7, limit: 1 },
    ]);
    expect(ticks(5)).toBe("Отправлено");
    expect(header()).not.toContain("прочитано");

    oldReceipts.resolve([{ maxId: 5, at: 1_700_000_100 }]);
    sendEvent(readOutbox(5, "snapshot"), "42");
    sendEvent(readOutbox(5, "live"), "42");
    await settle();
    expect(ticks(5)).toBe("Отправлено");
    expect(header()).not.toContain("прочитано");
  });

  it("updates readAt when a live readOutbox advances past the stored receipt watermark", async () => {
    stubCommand("chat_receipts", () => [{ maxId: 4, at: 1_700_000_100 }]);
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(4, { outgoing: true }), makeMessage(5, { outgoing: true })],
      dialog: { unread: 0, readOutbox: 0 },
    });
    await settle(12);
    expect(ticks(4)).toBe("Прочитано");
    expect(ticks(5)).toBe("Отправлено");
    expect(header()).toContain("прочитано 15.11.23");

    view.component.receive(readOutbox(4, "live"));
    await settle();
    expect(header()).toContain("прочитано 15.11.23");
    expect(ticks(5)).toBe("Отправлено");

    view.component.receive(readOutbox(5, "live"));
    await settle();
    expect(ticks(5)).toBe("Прочитано");
    expect(header()).toContain("прочитано");
    expect(header()).not.toContain("15.11.23");
  });
});
