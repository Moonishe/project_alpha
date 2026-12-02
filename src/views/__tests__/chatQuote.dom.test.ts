import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import {
  activateAccount,
  forgetMediaUrls,
  type Message,
  type QuotePreview,
} from "../../lib/ipc";
import { EST_ROW_H } from "../../lib/windowing";
import { acceptBlockedPeers } from "../../lib/moderation.svelte";
import { mountChat, query, settle } from "../../lib/test-setup/chat";
import { makeMessage, makePeer, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

function preview(id: number, overrides: Partial<QuotePreview> = {}): QuotePreview {
  return {
    id,
    senderId: 42,
    senderName: "Alice",
    outgoing: false,
    text: `preview-${id}`,
    kind: "text",
    deleted: false,
    ...overrides,
  };
}

// The URL cache is module-level and keyed by slot:peerId:messageId.
beforeEach(() => {
  forgetMediaUrls();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("quote to a deleted or off-window message", () => {
  it("draws the batched quote preview text instead of the generic placeholder", async () => {
    stubCommand("quote_previews", () => [
      preview(1, { text: "старая заметка", deleted: true }),
    ]);
    mountChat({ slot: "111", cached: [makeMessage(2, { text: "ответ", replyToId: 1 })] });
    await settle();

    const text = query('.message[data-key="2"] .q-text');
    expect(text?.textContent).toContain("старая заметка");
    expect(callsOf("quote_previews")).toHaveLength(1);
    expect(callsOf("quote_previews")[0].args[0]).toMatchObject({
      slot: "111",
      peerId: 7,
      ids: [1],
    });
  });

  it("asks quote_previews once and keeps the placeholder on a miss", async () => {
    stubCommand("quote_previews", () => []);
    mountChat({ slot: "111", cached: [makeMessage(2, { text: "ответ", replyToId: 1 })] });
    await settle();

    expect(query('.message[data-key="2"] .q-text')?.textContent).toBe("Сообщение");
    expect(callsOf("quote_previews")).toHaveLength(1);
  });

  it("never hits quote_previews when the target is loaded", async () => {
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "рядом" }), makeMessage(2, { text: "ответ", replyToId: 1 })],
    });
    await settle();

    expect(query('.message[data-key="2"] .q-text')?.textContent).toContain("рядом");
    expect(callsOf("quote_previews")).toHaveLength(0);
  });

  it("coalesces missing quote IDs into deduplicated batches capped at 48", async () => {
    // 55 distinct missing targets + 5 duplicates; all stay within the initial
    // bottom window (~28 rows? Wait: use 60 short messages; EST_ROW_H=72 ->
    // winHeight=800 + OVERSCAN=1200 covers ~27 rows from bottom; mount 55 rows?
    // Actually mount 26 rows? No, 55 rows is 55*72=3960px, so top+bottom overscan
    // won't fit 55 at 72px unless rowHeights or winHeight is large; let's check
    // with 60 rows and clientHeight=4500 on .messages!).
    stubCommand("quote_previews", (args: unknown[]) => {
      const payload = args[0] as { ids: number[] };
      return payload.ids.map((id) => preview(id));
    });
    const cached = Array.from({ length: 60 }, (_, i) =>
      makeMessage(i + 1, {
        text: `m-${i + 1}`,
        // First 55 unique targets (5001..5055), last 5 duplicate 5001..5005.
        replyToId: i < 55 ? 5001 + i : 5001 + (i - 55),
      }),
    );
    stubCommand("history", () => [...cached].reverse());

    mountChat({ slot: "111", cached });
    await settle();

    // Expand scroller height so all 60 rows enter windowed.list on scroll.
    const scroller = query(".messages")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 5000 });
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
    await new Promise((r) => setTimeout(r, 25));
    await settle();

    const batches = callsOf("quote_previews").map(
      (call) => (call.args[0] as { ids: number[] }).ids,
    );
    expect(batches.length).toBeGreaterThanOrEqual(2);
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(48);
    }
    const allIds = batches.flat();
    expect(new Set(allIds).size).toBe(55);
    expect(allIds).toHaveLength(55);
  });

  it("respects the 15s negative miss TTL and retries once expired", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T10:00:00Z"));
    stubCommand("quote_previews", () => []);

    const view = mountChat({
      slot: "111",
      cached: [makeMessage(2, { text: "ответ", replyToId: 50 })],
    });
    await settle();
    expect(callsOf("quote_previews")).toHaveLength(1);

    // Another reply to the same missing target within 15s must not re-query.
    view.component.receive({
      type: "message",
      message: makeMessage(3, { text: "ещё ответ", replyToId: 50 }),
      peer: makePeer(),
    });
    await settle();
    expect(callsOf("quote_previews")).toHaveLength(1);

    // After 15s TTL expires, the next pass re-queries and renders the new preview.
    vi.advanceTimersByTime(15_000);
    stubCommand("quote_previews", () => [preview(50, { text: "нашлось позже" })]);
    view.component.receive({
      type: "message",
      message: makeMessage(4, { text: "третий ответ", replyToId: 50 }),
      peer: makePeer(),
    });
    await settle();

    expect(callsOf("quote_previews")).toHaveLength(2);
    expect(query('.message[data-key="2"] .q-text')?.textContent).toContain("нашлось позже");
  });

  it("retries on the next pass after a transient quote_previews RPC error", async () => {
    const hist = deferredInvoke<Message[]>("history");
    let fail = true;
    stubCommand("quote_previews", () => {
      if (fail) throw new Error("temporary network error");
      return [preview(77, { text: "восстановлено" })];
    });

    const view = mountChat({
      slot: "111",
      cached: [makeMessage(2, { text: "ответ", replyToId: 77 })],
    });
    await settle();
    expect(callsOf("quote_previews")).toHaveLength(1);
    expect(query('.message[data-key="2"] .q-text')?.textContent).toBe("Сообщение");

    // Because RPC errors do NOT populate quoteMisses, the next pass retries cleanly.
    fail = false;
    hist.resolve([makeMessage(2, { text: "ответ", replyToId: 77 })]);
    view.component.receive({
      type: "message",
      message: makeMessage(3, { text: "триггер", replyToId: 77 }),
      peer: makePeer(),
    });
    await settle();

    expect(callsOf("quote_previews").length).toBeGreaterThanOrEqual(2);
    expect(query('.message[data-key="2"] .q-text')?.textContent).toContain("восстановлено");
  });

  it("ignores stale in-flight quote_previews on mid-flight edit and delete", async () => {
    const firstBatch = deferredInvoke<QuotePreview[]>("quote_previews");
    const secondBatch = deferredInvoke<QuotePreview[]>("quote_previews");

    const view = mountChat({
      slot: "111",
      cached: [makeMessage(2, { text: "ответ", replyToId: 1 })],
    });
    await settle();
    expect(callsOf("quote_previews")).toHaveLength(1);

    // Mid-flight edit for target 1 invalidates the in-flight response and queues a fresh fetch.
    view.component.receive({
      type: "edited",
      message: makeMessage(1, { text: "новое тело", edited: true }),
    });
    await settle();
    expect(callsOf("quote_previews")).toHaveLength(2);

    // Stale first response must be ignored; fresh second response wins.
    firstBatch.resolve([preview(1, { text: "старое тело" })]);
    await settle();
    expect(query('.message[data-key="2"] .q-text')?.textContent).toBe("Сообщение");

    secondBatch.resolve([preview(1, { text: "новое тело" })]);
    await settle();
    expect(query('.message[data-key="2"] .q-text')?.textContent).toContain("новое тело");

    // Deleting target 1 mid-flight / post-cache clears the cached quote preview.
    const thirdBatch = deferredInvoke<QuotePreview[]>("quote_previews");
    view.component.receive({ type: "deleted", peerId: 7, ids: [1] });
    await settle();
    thirdBatch.resolve([]);
    await settle();
    expect(query('.message[data-key="2"] .q-text')?.textContent).toBe("Сообщение");
  });

  it("drops delayed quote_previews after switching accounts with colliding IDs", async () => {
    const slot111 = deferredInvoke<QuotePreview[]>("quote_previews");
    const first = mountChat({
      slot: "111",
      dialog: { id: 7 },
      cached: [makeMessage(2, { peerId: 7, text: "ответ 111", replyToId: 1 })],
    });
    await settle();
    expect(callsOf("quote_previews")).toHaveLength(1);

    // Switch to slot 222 with the exact same peerId=7 and replyToId=1.
    first.unmount();
    activateAccount("222");
    const slot222 = deferredInvoke<QuotePreview[]>("quote_previews");
    mountChat({
      slot: "222",
      dialog: { id: 7 },
      cached: [makeMessage(2, { peerId: 7, text: "ответ 222", replyToId: 1 })],
    });
    await settle();
    expect(callsOf("quote_previews")).toHaveLength(2);

    // Delayed slot 111 response must not contaminate slot 222.
    slot111.resolve([preview(1, { text: "утечка 111" })]);
    await settle();
    expect(query('.message[data-key="2"] .q-text')?.textContent).toBe("Сообщение");

    slot222.resolve([preview(1, { text: "данные 222" })]);
    await settle();
    expect(query('.message[data-key="2"] .q-text')?.textContent).toContain("данные 222");
  });

  it("prunes off-window quote cache entries beyond 160 during a long scroll", async () => {
    const requestedBatches: number[][] = [];
    stubCommand("quote_previews", (args: unknown[]) => {
      const ids = (args[0] as { ids: number[] }).ids;
      requestedBatches.push(ids);
      return ids.map((id) => preview(id, { text: `q-${id}` }));
    });

    // 220 messages each replying to a distinct off-window ID (10_001..10_220).
    const cached = Array.from({ length: 220 }, (_, i) =>
      makeMessage(i + 1, {
        text: `row-${i + 1}`,
        replyToId: 10_001 + i,
      }),
    );
    stubCommand("history", () => [...cached].reverse());

    mountChat({ slot: "111", cached });
    await settle();

    const scroller = query(".messages") as HTMLElement;
    // Walk through the whole 220-row history in ~20-row steps so >160 distinct
    // quote previews are fetched while scrolling away from the top.
    for (let step = 0; step <= 220; step += 20) {
      scroller.scrollTop = step * EST_ROW_H;
      scroller.dispatchEvent(new Event("scroll"));
      await settle();
      await new Promise((r) => setTimeout(r, 20));
      await settle();
    }

    const totalFetched = new Set(requestedBatches.flat()).size;
    expect(totalFetched).toBeGreaterThan(160);

    // Scroll back to the very top: the earliest quote IDs were pruned once the
    // cache exceeded 160 entries, so scrolling back triggers a fresh fetch for 10_001.
    const callsBeforeBack = requestedBatches.length;
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
    await settle();
    await new Promise((r) => setTimeout(r, 20));
    await settle();

    const refetched = requestedBatches.slice(callsBeforeBack).flat();
    expect(refetched).toContain(10_001);
  });

  it("keeps a blocked reply hidden after its full quote preview is evicted", async () => {
    const slot = "907";
    const peerId = -1000000000911;
    const requested: number[] = [];
    acceptBlockedPeers(slot, { peers: [42], revision: 1, ready: true });
    stubCommand("quote_previews", ([args]: unknown[]) => {
      const { ids } = args as { ids: number[] };
      requested.push(...ids);
      return ids.map((id) => preview(id, { senderId: id === 10_001 ? 42 : 43 }));
    });
    const cached = Array.from({ length: 220 }, (_, i) => makeMessage(i + 1, {
      peerId, senderId: 43, date: 1_699_999_000 + i, text: `row-${i + 1}`, replyToId: 10_001 + i, outgoing: false,
    }));
    stubCommand("history", () => [...cached].reverse());
    mountChat({ slot, cached, dialog: { id: peerId, kind: "group" }, appSettings: makeSettings({
      hideBlockedMessages: true, hideBlockedReplies: true,
    }) });
    await settle();
    const scroller = query(".messages") as HTMLElement;
    async function scrollAt(row: number) {
      scroller.scrollTop = row * EST_ROW_H;
      scroller.dispatchEvent(new Event("scroll"));
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await settle();
    }
    await scrollAt(0);
    expect(requested).toContain(10_001);
    expect(query('.message[data-key="1"]')).toBeNull();
    for (let row = 20; row <= 220; row += 20) await scrollAt(row);
    expect(new Set(requested).size).toBeGreaterThan(160);
    const before = requested.length;
    await scrollAt(0);
    expect(requested.slice(before)).not.toContain(10_001);
    expect(query('.message[data-key="1"]')).toBeNull();
  });

  it("jumps to the original message when clicking a batched quote preview", async () => {
    stubCommand("quote_previews", () => [preview(1, { text: "оригинал для прыжка" })]);
    stubCommand("messages_around", () => [
      makeMessage(2, { text: "ответ", replyToId: 1 }),
      makeMessage(1, { text: "оригинал для прыжка" }),
    ]);

    mountChat({
      slot: "111",
      cached: [makeMessage(2, { text: "ответ", replyToId: 1 })],
    });
    await settle();

    const quote = query('.message[data-key="2"] .quote') as HTMLButtonElement;
    expect(quote.textContent).toContain("оригинал для прыжка");
    quote.click();
    await settle();

    expect(callsOf("messages_around")).toHaveLength(1);
    expect(query('.message[data-key="1"]')?.textContent).toContain("оригинал для прыжка");
  });
});
