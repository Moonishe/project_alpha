import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync } from "svelte";
import { EST_ROW_H } from "../../lib/windowing";
import { forgetMediaUrls, type ChatUiEvent, type Message } from "../../lib/ipc";
import { closeMenu, contextMenu, openMenu } from "../../lib/menu.svelte";
import {
  maybeMessageElement,
  messageElement,
  mountChat,
  openContextMenu,
  settle,
} from "../../lib/test-setup/chat";
import { makeMessage, makePeer } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

beforeEach(() => {
  forgetMediaUrls();
  closeMenu();
});

describe("Chat RAM cleanup and bounded windowing", () => {
  it("fetches missing quote previews only for messages inside windowed.list", async () => {
    stubCommand("quote_previews", () => []);
    const many = Array.from({ length: 120 }, (_, i) =>
      makeMessage(i + 1, {
        text: `msg-${i + 1}`,
        replyToId: 10_000 + i + 1,
      }),
    );
    stubCommand("history", () => [...many].reverse());

    mountChat({ slot: "111", cached: many });
    await settle();

    const mountedCount = document.querySelectorAll("[data-key]").length;
    expect(mountedCount).toBeGreaterThan(0);
    expect(mountedCount).toBeLessThan(120);

    const requestedIds = callsOf("quote_previews").flatMap(
      (call) => (call.args[0] as { ids: number[] }).ids,
    );
    expect(requestedIds.length).toBeGreaterThan(0);
    expect(requestedIds.length).toBeLessThan(120);
    expect(requestedIds).toContain(10_120);
    expect(requestedIds).not.toContain(10_060);
  });

  it("ignores delayed history IPC after unmount and closes only its own context menu", async () => {
    const history = deferredInvoke<Message[]>("history");
    const allowed = deferredInvoke<string[] | null>("allowed_reactions");
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(1, { peerId: 7, text: "hello" })],
      dialog: { id: 7, unread: 1 },
    });
    await settle();

    // Menu owned by this Chat closes on unmount.
    const items = openContextMenu(messageElement(1));
    expect(items.length).toBeGreaterThan(0);
    expect(contextMenu.items.length).toBeGreaterThan(0);

    view.unmount();
    expect(contextMenu.items).toHaveLength(0);

    // Resolving delayed IPC after unmount must not trigger reads or errors.
    history.resolve([makeMessage(2, { peerId: 7, text: "late" }), makeMessage(1, { peerId: 7 })]);
    allowed.resolve(["👍"]);
    await settle();

    expect(maybeMessageElement(2)).toBeNull();
    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();

    // A newer menu opened by another owner survives Chat unmount.
    const second = mountChat({
      slot: "111",
      cached: [makeMessage(10, { peerId: 8, text: "second" })],
      dialog: { id: 8 },
    });
    await settle();

    openContextMenu(messageElement(10));
    expect(contextMenu.items.length).toBeGreaterThan(0);

    const otherOwner = Symbol("other");
    openMenu(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
      [{ label: "Other owner item", action: () => {} }],
      null,
      otherOwner,
    );
    flushSync();

    second.unmount();
    expect(contextMenu.items).toHaveLength(1);
    expect(contextMenu.items[0].label).toBe("Other owner item");
  });

  it("handles foreign and no-op receiveBatch events without breaking live updates", async () => {
    const initial = [
      makeMessage(1, { peerId: 7, outgoing: true, text: "hello" }),
      makeMessage(2, { peerId: 7, outgoing: false, text: "world" }),
    ];
    stubCommand("history", () => [...initial].reverse());
    const view = mountChat({ slot: "111", cached: initial, dialog: { id: 7 } });
    await settle();

    const batchReceiver = view.component as unknown as {
      receiveBatch: (events: ChatUiEvent[]) => void;
    };
    batchReceiver.receiveBatch([
      { type: "readOutbox", peerId: 7, maxId: 1, source: "live" },
      { type: "message", message: makeMessage(99, { peerId: 999, text: "foreign msg" }), peer: makePeer() },
      { type: "edited", message: makeMessage(1, { peerId: 999, text: "foreign edit" }) },
      { type: "reactions", peerId: 999, id: 1, reactions: [{ emoji: "🔥", count: 1, mine: true }] },
      { type: "forwards", peerId: 999, id: 1, forwards: 12 },
    ]);
    await settle();

    expect(messageElement(1).textContent).toContain("hello");
    expect(messageElement(1).querySelector(".ticks")?.getAttribute("aria-label")).toBe("Прочитано");
    expect(maybeMessageElement(99)).toBeNull();

    batchReceiver.receiveBatch([
      { type: "message", message: makeMessage(3, { peerId: 7, outgoing: false, text: "after batch" }), peer: makePeer() },
    ]);
    await settle();

    expect(messageElement(3).textContent).toContain("after batch");
  });

  it("mounts distant scroll targets before the next frame without expanding the window", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      const history = Array.from({ length: 500 }, (_, i) => makeMessage(i + 1));
      stubCommand("history", () => [...history].reverse());
      const view = mountChat({ slot: "111", cached: history });
      const scroller = view.target.querySelector<HTMLElement>(".messages")!;
      Object.defineProperties(scroller, {
        clientHeight: { value: 600 }, scrollHeight: { value: EST_ROW_H * history.length },
      });
      await settle();
      vi.advanceTimersToNextFrame();
      await settle();
      for (const id of [201, 451, 51]) {
        expect(maybeMessageElement(id)).toBeNull();
        scroller.scrollTop = (id - 1) * EST_ROW_H;
        scroller.dispatchEvent(new Event("scroll"));
        flushSync();
        expect(maybeMessageElement(id) !== null).toBe(true);
        expect(scroller.querySelectorAll("[data-key]").length).toBeLessThan(70);
      }
      vi.advanceTimersToNextFrame();
      await settle();
      expect(maybeMessageElement(51) !== null).toBe(true);
      expect(callsOf("mark_read")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds mounted DOM and cleans up floating-day timers across repeated long-chat open/close cycles", async () => {
    const longHistory = Array.from({ length: 500 }, (_, i) =>
      makeMessage(i + 1, { peerId: 7, text: `long-msg-${i + 1}` }),
    );
    stubCommand("history", () => [...longHistory].reverse());
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      for (let cycle = 0; cycle < 10; cycle += 1) {
        const view = mountChat({ slot: "111", cached: longHistory, dialog: { id: 7 } });
        await settle();
        const mounted = document.querySelectorAll("[data-key]").length;
        expect(mounted).toBeGreaterThan(0);
        expect(mounted).toBeLessThan(120);
        const scroller = view.target.querySelector<HTMLElement>(".messages")!;
        scroller.dispatchEvent(new Event("scroll"));
        await settle();
        view.unmount();
      }
      expect(document.querySelectorAll("[data-key]").length).toBe(0);
      expect(clearSpy).toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
    }
  }, 30_000);
});
