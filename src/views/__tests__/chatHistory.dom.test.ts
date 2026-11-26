import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import type { Message } from "../../lib/ipc";
import {
  maybeMessageElement,
  mountChat,
  settle,
} from "../../lib/test-setup/chat";
import { makeMessage, makePeer } from "../../lib/test-setup/fixtures";
import { deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

// A quote to a target not in the loaded array falls back to quote_previews; a
// miss keeps the «Сообщение» placeholder. Pin the miss explicitly.
beforeEach(() => {
  stubCommand("quote_previews", () => []);
});

describe("Chat history merge", () => {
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
  // survive: the boolean heuristic cannot establish recency, so the head-refresh
  // live-edited id set protects the current content from the stale snapshot.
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