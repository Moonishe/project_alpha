import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { activateAccount, type ChatUiEvent, type Message } from "../../lib/ipc";
import {
  maybeMessageElement,
  mountChat,
  settle,
} from "../../lib/test-setup/chat";
import { makeMessage, makePeer, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

// A quote to a target not in the loaded array falls back to quote_previews; a
// miss keeps the «Сообщение» placeholder. Pin the miss explicitly.
beforeEach(() => {
  stubCommand("quote_previews", () => []);
});

describe("Chat history merge", () => {
  it("ignores events delivered to a previous mount during an account round trip", async () => {
    const view = mountChat({ slot: "111", cached: [makeMessage(1)] });
    await settle();
    activateAccount("222");
    view.component.receive({ type: "message", message: makeMessage(2), peer: makePeer() });
    activateAccount("111");
    view.component.receive({ type: "message", message: makeMessage(3), peer: makePeer() });
    await settle();
    expect(maybeMessageElement(1)).not.toBeNull();
    expect(maybeMessageElement(2)).toBeNull();
    expect(maybeMessageElement(3)).toBeNull();
    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it.each([true, false])("honors explicit keepLocally=%s before and after stale history", async (keepLocally) => {
    const cached = deferredInvoke<Message[]>("cached_history");
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({ appSettings: makeSettings({ saveDeleted: !keepLocally }) });
    await settle();
    const receiver = view.component as unknown as { receiveBatch(events: ChatUiEvent[]): void };
    receiver.receiveBatch([{ type: "deleted", peerId: 7, ids: [1], keepLocally }]);
    // A second copy of the server event carries no local preference.
    receiver.receiveBatch([{ type: "deleted", peerId: null, ids: [1] }]);
    cached.resolve([makeMessage(2), makeMessage(1)]);
    await settle();
    history.resolve([makeMessage(2), makeMessage(1)]);
    await settle();
    expect(maybeMessageElement(2)).toBeTruthy();
    if (keepLocally) expect(maybeMessageElement(1)?.querySelector(".deleted-chip")).toBeTruthy();
    else expect(maybeMessageElement(1)).toBeNull();
  });

  it("publishes only confirmed ids on a partial deletion and keeps their chips on replay", async () => {
    const view = mountChat({ appSettings: makeSettings({ saveDeleted: false }), cached: [makeMessage(2), makeMessage(1)] });
    await settle();
    view.component.receive({ type: "deleted", peerId: 7, ids: [1], keepLocally: true });
    view.component.receive({ type: "deleted", peerId: null, ids: [1] });
    await settle();
    expect(maybeMessageElement(1)?.querySelector(".deleted-chip")).toBeTruthy();
    expect(maybeMessageElement(2)?.querySelector(".deleted-chip")).toBeNull();
    view.component.receive({ type: "deleted", peerId: 7, ids: [2], keepLocally: false });
    await settle();
    expect(maybeMessageElement(1)?.querySelector(".deleted-chip")).toBeTruthy();
    expect(maybeMessageElement(2)).toBeNull();
  });

  it("keeps local anti-delete rows on a replay while the cache is still loading", async () => {
    const cached = deferredInvoke<Message[]>("cached_history");
    const view = mountChat({ appSettings: makeSettings({ saveDeleted: false }) });
    await settle();
    view.component.receive({ type: "deleted", peerId: 7, ids: [1] });
    cached.resolve([makeMessage(1, { deleted: true, deletedAt: 1_700_000_000 })]);
    await settle();
    expect(maybeMessageElement(1)?.querySelector(".deleted-chip")).toBeTruthy();
  });

  it("marks an unseen cached row deleted when anti-delete is on", async () => {
    const cached = deferredInvoke<Message[]>("cached_history");
    const view = mountChat({ appSettings: makeSettings({ saveDeleted: true }) });
    await settle();
    view.component.receive({ type: "deleted", peerId: 7, ids: [1] });
    cached.resolve([makeMessage(1)]);
    await settle();
    expect(maybeMessageElement(1)?.querySelector(".deleted-chip")).toBeTruthy();
  });

  it("rebuilds batch indices after a deletion and preserves in-flight deliveries inside the page", async () => {
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({ cached: [makeMessage(1), makeMessage(5)] });
    await settle();
    const receiver = view.component as unknown as { receiveBatch(events: ChatUiEvent[]): void };
    receiver.receiveBatch([
      { type: "message", message: makeMessage(4), peer: makePeer() },
      { type: "message", message: makeMessage(3), peer: makePeer() },
      { type: "deleted", peerId: 7, ids: [1] },
      { type: "outgoingQueue", peerId: 7, topicId: null, messages: [makeMessage(2, { outgoing: true }), makeMessage(3)] },
      { type: "edited", message: makeMessage(4, { text: "edited after delete", edited: true }) },
    ]);
    await settle();
    expect(maybeMessageElement(4)?.textContent).toContain("edited after delete");
    history.resolve([makeMessage(5), makeMessage(1)]);
    await settle();
    expect([...view.target.querySelectorAll<HTMLElement>(".message[data-key]")].map((el) => el.dataset.key))
      .toEqual(["2", "3", "4", "5"]);
    expect(maybeMessageElement(4)?.textContent).toContain("edited after delete");
    expect(view.handlers.onsent).toHaveBeenCalledTimes(1);
  });

  it.each(["cached_history", "history"])("ignores late %s after a resync", async (command) => {
    const old = deferredInvoke<Message[]>(command);
    const view = mountChat();
    await settle();
    stubCommand("history", () => [makeMessage(1, { text: "new head" })]);
    view.component.receive({ type: "resyncRequired" });
    await settle();
    expect(maybeMessageElement(1)?.textContent).toContain("new head");
    old.resolve([makeMessage(1, { text: "obsolete head" })]);
    await settle();
    expect(maybeMessageElement(1)?.textContent).toContain("new head");
  });

  it("keeps a deletion received before the first cache response across both snapshots", async () => {
    const cached = deferredInvoke<Message[]>("cached_history");
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat();
    await settle();
    view.component.receive({ type: "deleted", peerId: 7, ids: [1] });
    cached.resolve([makeMessage(1), makeMessage(2)]);
    await settle();
    expect(maybeMessageElement(2)).not.toBeNull();
    expect(maybeMessageElement(1)).toBeNull();
    history.resolve([makeMessage(2), makeMessage(1)]);
    await settle();
    expect(maybeMessageElement(1)).toBeNull();
  });

  it("applies edits and reactions that arrive before the edited row mounts", async () => {
    const cached = deferredInvoke<Message[]>("cached_history");
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat();
    await settle();
    view.component.receive({ type: "edited", message: makeMessage(1, { edited: true, text: "live update" }) });
    view.component.receive({ type: "reactions", peerId: 7, id: 1, reactions: [{ emoji: "🔥", count: 1, mine: false }] });
    cached.resolve([makeMessage(1, { text: "stale cache", edited: true })]);
    await settle();
    expect(maybeMessageElement(1)?.textContent).toContain("live update");
    history.resolve([makeMessage(1, { text: "stale history", edited: true })]);
    await settle();
    expect(maybeMessageElement(1)?.textContent).toContain("live update");
    expect(maybeMessageElement(1)?.querySelector(".reaction")?.textContent).toContain("🔥");
  });

  it("orders delayed messages and ignores replayed deliveries after a deletion", async () => {
    const view = mountChat({ cached: [makeMessage(1), makeMessage(4)] });
    await settle();
    for (const id of [3, 2, 3]) {
      view.component.receive({ type: "message", message: makeMessage(id), peer: makePeer() });
    }
    view.component.receive({ type: "deleted", peerId: 7, ids: [3] });
    view.component.receive({ type: "message", message: makeMessage(3), peer: makePeer() });
    await settle();
    expect([...view.target.querySelectorAll<HTMLElement>(".message[data-key]")].map((el) => el.dataset.key))
      .toEqual(["1", "2", "4"]);
  });

  it("keeps a live message that arrived while the fresh page was in flight", async () => {
    const cached = deferredInvoke<Message[]>("cached_history");
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({ slot: "111" });
    await settle();

    // The backend sends newest first; Chat reverses it.
    cached.resolve([makeMessage(1, { text: "cached head" })]);
    await settle();
    expect(maybeMessageElement(1)).not.toBeNull();

    view.component.receive({
      type: "message",
      message: makeMessage(2, { text: "live during fetch" }),
      peer: makePeer(),
    });
    await settle();
    expect(maybeMessageElement(2)).not.toBeNull();

    // The fresh page was requested before the live row existed.
    history.resolve([makeMessage(1, { text: "fresh page" })]);
    await settle();

    expect(maybeMessageElement(2)).not.toBeNull();
    expect(document.body.textContent).toContain("live during fetch");
    expect(document.body.textContent).toContain("fresh page");
  });

  it("keeps anti-delete flags when the fresh page overwrites a cached row", async () => {
    const cached = deferredInvoke<Message[]>("cached_history");
    const history = deferredInvoke<Message[]>("history");
    mountChat({ slot: "111" });
    await settle();

    cached.resolve([
      makeMessage(1, {
        text: "cached, already deleted",
        deleted: true,
        deletedAt: 1_700_000_500,
      }),
    ]);
    await settle();
    expect(
      document.querySelector('.message[data-key="1"] .deleted-chip'),
    ).not.toBeNull();

    history.resolve([
      makeMessage(1, { text: "fresh network row", deleted: false }),
    ]);
    await settle();

    expect(
      document.querySelector('.message[data-key="1"] .deleted-chip'),
    ).not.toBeNull();
    expect(document.body.textContent).toContain("fresh network row");
  });

  it.each(["around", "older", "gap"])("keeps live mutations received during a late %s page", async (path) => {
    const head = [makeMessage(10, { replyToId: path === "gap" ? 1 : 5 })];
    // A full first page permits paging back when the around lookup misses.
    if (path === "older") for (let id = 11; id < 60; id++) head.push(makeMessage(id));
    deferredInvoke<Message[]>("history").resolve(head.reverse());
    const view = mountChat({ appSettings: makeSettings({ saveDeleted: false }) });
    await settle();

    const pending = deferredInvoke<Message[]>(path === "around" ? "messages_around" : "history");
    stubCommand("messages_around", () => path === "gap" ? [makeMessage(1)] : []);
    view.target.querySelector<HTMLElement>('.message[data-key="10"] .quote')!.click();
    await settle();
    if (path === "gap") {
      const scroll = view.target.querySelector<HTMLElement>(".messages")!;
      scroll.scrollTop = 20;
      scroll.dispatchEvent(new Event("scroll"));
      await new Promise<number>((resolve) => requestAnimationFrame(resolve));
    }
    expect(callsOf("messages_around")).toHaveLength(1);
    if (path !== "around") expect(callsOf("history")[1]?.args[0]).toMatchObject({ beforeId: 10 });
    view.component.receive({ type: "edited", message: makeMessage(5, { edited: true, text: "live 5" }) });
    view.component.receive({ type: "edited", message: makeMessage(8, { edited: true, text: "live 8" }) });
    view.component.receive({ type: "reactions", peerId: 7, id: 8, reactions: [{ emoji: "🔥", count: 1, mine: false }] });
    view.component.receive({ type: "deleted", peerId: 7, ids: [5, 6], keepLocally: true });
    view.component.receive({ type: "deleted", peerId: null, ids: [6] });
    view.component.receive({ type: "deleted", peerId: 7, ids: [7], keepLocally: false });
    view.component.receive({ type: "deleted", peerId: 8, ids: [8], keepLocally: true });
    pending.resolve([8, 7, 6, 5].map((id) => makeMessage(id, { deleted: false })));
    await settle();
    expect(maybeMessageElement(5)?.querySelector(".deleted-chip")).toBeTruthy();
    expect(maybeMessageElement(6)?.querySelector(".deleted-chip")).toBeTruthy();
    expect(maybeMessageElement(7)).toBeNull();
    expect(maybeMessageElement(8)?.querySelector(".deleted-chip")).toBeNull();
    expect(maybeMessageElement(5)?.textContent).toContain("live 5");
    expect(maybeMessageElement(8)?.textContent).toContain("live 8");
    expect(maybeMessageElement(8)?.querySelector(".reaction")?.textContent).toContain("🔥");
  });

  it("discards a stale page on retention overflow and reads a new snapshot", async () => {
    const pending = deferredInvoke<Message[]>("messages_around");
    const view = mountChat({ cached: [makeMessage(10, { replyToId: 5 })] });
    await settle();
    view.target.querySelector<HTMLElement>(".quote")!.click();
    await settle();
    expect(callsOf("messages_around")).toHaveLength(1);
    view.component.receive({
      type: "deleted", peerId: 7, keepLocally: true,
      ids: [5, ...Array.from({ length: 2048 }, (_, i) => i + 100)],
    });
    stubCommand("messages_around", () => [makeMessage(5, { deleted: true, text: "retained" })]);
    pending.resolve([makeMessage(5, { deleted: false, text: "stale" })]);
    await settle();
    expect(callsOf("messages_around")).toHaveLength(2);
    expect(maybeMessageElement(5)?.textContent).toContain("retained");
    expect(maybeMessageElement(5)?.querySelector(".deleted-chip")).toBeTruthy();
  });

  it("isolates pending deletions when another account loads the same peer and id", async () => {
    const quote = makeMessage(10, { replyToId: 5 });
    const pending = deferredInvoke<Message[]>("messages_around");
    const first = mountChat({ slot: "111", cached: [quote] });
    await settle();
    first.target.querySelector<HTMLElement>(".quote")!.click();
    await settle();
    expect(callsOf("messages_around")).toHaveLength(1);
    first.component.receive({ type: "deleted", peerId: 7, ids: [5], keepLocally: true });
    const second = mountChat({ slot: "222", cached: [quote] });
    await settle();
    stubCommand("messages_around", () => [makeMessage(5, { text: "second slot" })]);
    second.target.querySelector<HTMLElement>(".quote")!.click();
    await settle();
    pending.resolve([makeMessage(5, { text: "first slot" })]);
    await settle();
    expect(first.target.querySelector('.message[data-key="5"]')).toBeNull();
    const row = second.target.querySelector('.message[data-key="5"]');
    expect(row?.textContent).toContain("second slot");
    expect(row?.querySelector(".deleted-chip")).toBeNull();
  });

  it("reports an honest not-found state when a quote target is missing", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1),
        makeMessage(2, { text: "quote holder", replyToId: 999 }),
      ],
    });
    await settle();

    const quote = document.querySelector<HTMLElement>(
      '.message[data-key="2"] .quote',
    );
    expect(quote).not.toBeNull();
    quote?.click();
    await settle();

    const alert = document.querySelector(".reveal-state[role='alert']");
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("не найден");
  });

  // A live edit to a row inside the fresh page window must survive the
  // refresh: mergeEditedMessage keeps the live edit (old.edited && !fresh.edited)
  // and mergeHistoryPage merges the current row even inside the fresh window.
  it(
    "keeps a live edit that landed before the fresh page resolved",
    async () => {
      const cached = deferredInvoke<Message[]>("cached_history");
      const history = deferredInvoke<Message[]>("history");
      const view = mountChat({ slot: "111" });
      await settle();

      cached.resolve([makeMessage(1, { text: "original" })]);
      await settle();

      view.component.receive({
        type: "edited",
        message: makeMessage(1, { text: "edited live", edited: true }),
      });
      await settle();
      expect(document.body.textContent).toContain("edited live");

      // The network request started before the edit; its row is stale.
      history.resolve([makeMessage(1, { text: "original" })]);
      await settle();

      expect(document.body.textContent).toContain("edited live");
    },
  );

  // A SECOND live edit (cached, live and stale rows all edited=true) must also
  // survive: the boolean heuristic cannot establish recency. The pending
  // changes carry the live content through both snapshots.
  it(
    "keeps a second live edit when cached, live and stale rows are all edited",
    async () => {
      const cached = deferredInvoke<Message[]>("cached_history");
      const history = deferredInvoke<Message[]>("history");
      const view = mountChat({ slot: "111" });
      await settle();

      cached.resolve([makeMessage(1, { text: "v1", edited: true })]);
      await settle();

      view.component.receive({
        type: "edited",
        message: makeMessage(1, { text: "v2 live", edited: true }),
      });
      await settle();
      expect(document.body.textContent).toContain("v2 live");

      // Stale snapshot still carries the first server edit (edited=true).
      history.resolve([makeMessage(1, { text: "v1", edited: true })]);
      await settle();

      expect(document.body.textContent).toContain("v2 live");
      expect(document.body.textContent).not.toContain(">v1<");
    },
  );
});