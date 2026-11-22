import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import Main from "../Main.svelte";
import { type Dialog, type Message, type UiEvent } from "../../lib/ipc";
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

/** The live stream Main subscribes to: deliver one event as the backend would. */
function sendEvent(event: UiEvent) {
  const subscribed = callsOf("subscribe")[0]?.args[0] as { onEvent: MockChannel } | undefined;
  const channel = subscribed?.onEvent;
  if (!channel) throw new Error("Main did not subscribe to live events");
  channel.onmessage?.([{ account: "42", event }]);
}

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

    const header = () => document.querySelector(".chat header")?.textContent ?? "";
    // chat_receipts is empty here: readAt stays null until the live event.
    expect(header()).not.toContain("прочитано");

    sendEvent({ type: "readOutbox", peerId: 7, maxId: 5 });
    await settle();

    // Main patched the dialog list, but only the forwarded event reaches
    // Chat.receiveBatch and fills readAt (the header line).
    expect(header()).toContain("прочитано");
    expect(ticks(5)).toBe("Прочитано");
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

    view.component.receive({ type: "readOutbox", peerId: 7, maxId: 5 });
    await settle();
    const header = () => document.querySelector(".chat header")?.textContent ?? "";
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

  it("keeps the receipts timestamp when a later readOutbox arrives", async () => {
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
    const header = () => document.querySelector(".chat header")?.textContent ?? "";
    expect(header()).toContain("прочитано");

    view.component.receive({ type: "readOutbox", peerId: 7, maxId: 5 });
    await settle();

    expect(header()).toContain("прочитано 15.11.23");
  });

  it("stamps 'прочитано' on a live event when no receipts exist yet", async () => {
    // Without a receipts seed readAt stays null, so a live readOutbox (a
    // genuine "the other side just read") fills the header line.
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(5, { outgoing: true })],
      dialog: { unread: 0, readOutbox: 0 },
    });
    await settle(12);
    const header = () => document.querySelector(".chat header")?.textContent ?? "";
    expect(header()).not.toContain("прочитано");

    view.component.receive({ type: "readOutbox", peerId: 7, maxId: 5 });
    await settle();

    expect(header()).toContain("прочитано");
  });
});