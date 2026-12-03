import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";
import { forgetMediaUrls, type AccountInfo, type UiEventEnvelope, api } from "../../lib/ipc";
import * as dialogBatch from "../../lib/dialogBatch";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

function mountMain() {
  const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  return render(Main, { props: { me, onstate: vi.fn() } });
}

/** The live-event channel Main handed to the backend's subscribe command. */
function eventChannel(): MockChannel {
  const call = callsOf("subscribe")[0];
  if (!call) throw new Error("Main never subscribed to events");
  return (call.args[0] as { onEvent: MockChannel }).onEvent;
}

function emit(channel: MockChannel, envelopes: UiEventEnvelope[]) {
  channel.onmessage?.(envelopes);
  flushSync();
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
});

describe("Main presence events", () => {
  it("applies presence to a listed chat and ignores an unknown peer", async () => {
    const view = mountMain();
    await settle();
    const channel = eventChannel();
    const at = Math.floor(Date.now() / 1000) + 60;

    emit(channel, [
      { account: "42", event: { type: "presence", peerId: 7, presence: { kind: "online", at } } },
    ]);
    expect(document.querySelector(".dialog .online")).not.toBeNull();

    // patchIn reports "no such chat" itself: no row appears and no publish.
    emit(channel, [
      { account: "42", event: { type: "presence", peerId: 999, presence: { kind: "online", at } } },
    ]);
    expect(document.querySelectorAll(".dialog").length).toBe(2);
    view.unmount();
  });
});

describe("Main after unmount", () => {
  it("drops a connection batch instead of loading dialogs for a dead view", async () => {
    const view = mountMain();
    await settle();
    const channel = eventChannel();
    const before = callsOf("load_dialogs").length;

    view.unmount();
    emit(channel, [{ account: "42", event: { type: "connection", online: true } }]);
    await settle();

    expect(callsOf("load_dialogs").length).toBe(before);
  });

  it("clears pending typing timers on destroy", async () => {
    const view = mountMain();
    await settle();
    const channel = eventChannel();

    emit(channel, [{ account: "42", event: { type: "typing", peerId: 7, userId: 1, action: "typing" } }]);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    view.unmount();

    // The 30 s clock and the 6 s typing expiry must both be gone.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not prefetch chat history when destroyed mid-subscribe", async () => {
    const subscribe = deferredInvoke("subscribe");
    const view = mountMain();
    await settle();
    expect(callsOf("subscribe")).toHaveLength(1);

    view.unmount();
    subscribe.resolve(undefined);
    await settle();

    expect(callsOf("prefetch_history")).toHaveLength(0);
    expect(callsOf("history")).toHaveLength(0);
  });

  it("prefetches top dialogs via prefetch_history instead of history", async () => {
    const view = mountMain();
    await settle();
    expect(callsOf("prefetch_history")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1800);
    await settle();
    expect(callsOf("prefetch_history")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(450);
    await settle();

    const prefetchCalls = callsOf("prefetch_history");
    expect(prefetchCalls).toHaveLength(2);
    expect(prefetchCalls.map((call) => (call.args[0] as { peerId: number }).peerId)).toEqual([7, 9]);
    expect(callsOf("history")).toHaveLength(0);
    view.unmount();
  });

  it("aborts prefetch() immediately on FLOOD_WAIT without hitting remaining chats", async () => {
    const dialogs = [
      makeDialog({ id: 7, title: "Alice" }),
      makeDialog({ id: 9, title: "Bob" }),
      makeDialog({ id: 11, title: "Carol" }),
      makeDialog({ id: 13, title: "Dave" }),
      makeDialog({ id: 15, title: "Eve" }),
    ];
    stubCommand("cached_dialogs", () => dialogs);
    stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
    stubCommand("folders", () => []);
    stubCommand("accounts_list", () => []);
    stubCommand("set_active_chat", () => undefined);
    stubCommand("set_unread", () => undefined);
    let attempts = 0;
    stubCommand("prefetch_history", () => {
      attempts += 1;
      if (attempts === 2) {
        throw { code: "FLOOD_WAIT", message: "FLOOD_WAIT_30", waitSeconds: 30 };
      }
      return undefined;
    });

    const view = render(Main, { props: { me, onstate: vi.fn() } });
    await settle();
    expect(callsOf("prefetch_history")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1800);
    await settle();
    expect(callsOf("prefetch_history")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(450);
    await settle();
    expect(callsOf("prefetch_history")).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(callsOf("prefetch_history")).toHaveLength(2);
    expect(callsOf("prefetch_history").map((c) => (c.args[0] as { peerId: number }).peerId)).toEqual([7, 9]);
    view.unmount();
  });

  it("calls unsubscribeEvents on unmount and stops forwarding events to old Main", async () => {
    const unsub = vi.fn();
    const origSubscribe = api.subscribe;
    const subSpy = vi.spyOn(api, "subscribe").mockImplementation(async (handler) => {
      const realUnsub = await origSubscribe(handler);
      return () => {
        unsub();
        realUnsub();
      };
    });
    try {
      const view = mountMain();
      await settle();
      const channel = eventChannel();
      const beforeLoads = callsOf("load_dialogs").length;

      view.unmount();
      expect(unsub).toHaveBeenCalledTimes(1);

      emit(channel, [{ account: "42", event: { type: "connection", online: true } }]);
      await settle();
      expect(callsOf("load_dialogs").length).toBe(beforeLoads);
    } finally {
      subSpy.mockRestore();
    }
  });

  it("detaches subscribe immediately when destroyed while awaiting subscribe", async () => {
    const subscribe = deferredInvoke("subscribe");
    const unsub = vi.fn();
    const origSubscribe = api.subscribe;
    const subSpy = vi.spyOn(api, "subscribe").mockImplementation(async (handler) => {
      const realUnsub = await origSubscribe(handler);
      return () => {
        unsub();
        realUnsub();
      };
    });
    try {
      const view = mountMain();
      await settle();

      view.unmount();
      expect(unsub).not.toHaveBeenCalled();

      subscribe.resolve(undefined);
      await settle();
      expect(unsub).toHaveBeenCalledTimes(1);
    } finally {
      subSpy.mockRestore();
    }
  });

  it("does not shallow-copy or replace dialogs on no-op event batches", async () => {
    const view = mountMain();
    await settle();
    const channel = eventChannel();
    const at = Math.floor(Date.now() / 1000) + 60;

    // Seed an initial presence and unread count so we can emit identical values.
    emit(channel, [
      { account: "42", event: { type: "presence", peerId: 7, presence: { kind: "online", at } } },
      { account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 2 } },
    ]);

    const patchSpy = vi.spyOn(dialogBatch, "patchIn");
    const liftSpy = vi.spyOn(dialogBatch, "liftIn");
    const reduceSpy = vi.spyOn(Array.prototype, "reduce");
    try {
      // No-op batch: identical presence, identical unread, stale readOutbox, unknown peer, typing, foreign account.
      emit(channel, [
        { account: "99", event: { type: "readInbox", peerId: 7, stillUnread: 0 } },
        { account: "42", event: { type: "presence", peerId: 7, presence: { kind: "online", at } } },
        { account: "42", event: { type: "presence", peerId: 999, presence: { kind: "online", at } } },
        { account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 2 } },
        { account: "42", event: { type: "readOutbox", peerId: 7, maxId: 0, source: "live" } },
        { account: "42", event: { type: "typing", peerId: 7, userId: 1, action: "typing" } },
      ]);
      expect(patchSpy).not.toHaveBeenCalled();
      expect(liftSpy).not.toHaveBeenCalled();
      expect(reduceSpy).not.toHaveBeenCalled();

      // Mutating event: changing unread triggers a single copy + dialogs reference update.
      emit(channel, [{ account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 0 } }]);
      expect(patchSpy).toHaveBeenCalledTimes(1);
      expect(reduceSpy).toHaveBeenCalled();
    } finally {
      patchSpy.mockRestore();
      liftSpy.mockRestore();
      reduceSpy.mockRestore();
      view.unmount();
    }
  });

  it("keeps paging after a new resync generation returns a short first page", async () => {
    const all = Array.from({ length: 120 }, (_, i) =>
      makeDialog({ id: 1000 + i, title: `Chat ${i}` }),
    );
    stubCommand("cached_dialogs", () => all);
    let page = 0;
    stubCommand("load_dialogs", () => {
      page += 1;
      const start = (page - 1) * 50;
      const slice = all.slice(start, start + 50);
      return { dialogs: slice, done: start + slice.length >= all.length, start, resync_id: 2 };
    });
    stubCommand("folders", () => []);
    stubCommand("accounts_list", () => []);
    stubCommand("set_active_chat", () => undefined);
    stubCommand("set_unread", () => undefined);
    const view = render(Main, { props: { me, onstate: vi.fn() } });
    await settle(12);

    // The first new-generation page is 50 rows while the cached list had 120:
    // Main must keep paging in the background instead of truncating the list.
    expect(callsOf("load_dialogs").length).toBeGreaterThanOrEqual(3);
    view.unmount();
  });
});

describe("Main drawer & cleaner", () => {
  it("#8 removes .cleaner-icon-btn from the drawer footer and opens MessageCleanerModal from Chat header", async () => {
    const view = mountMain();
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle();

    expect(document.querySelector(".drawer .cleaner-icon-btn")).toBeNull();

    // Close drawer, open a chat, and trigger MessageCleanerModal from Chat's header.
    await fireEvent.click(document.querySelector<HTMLElement>(".backdrop")!);
    await settle();

    const aliceRow = [...document.querySelectorAll<HTMLButtonElement>("button.dialog")].find((b) =>
      b.textContent?.includes("Alice"),
    );
    expect(aliceRow).toBeDefined();
    await fireEvent.click(aliceRow!);
    await settle();

    const headerCleanerBtn = document.querySelector<HTMLButtonElement>(".chat header .cleaner-icon-btn");
    expect(headerCleanerBtn).not.toBeNull();
    headerCleanerBtn!.click();
    await settle();

    const modal = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Очистка сообщений"]');
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain("Очистка сообщений");
    view.unmount();
  });

  it("Stage 7: renders all 16 accounts in the drawer and requests avatars with each account's own slot", async () => {
    forgetMediaUrls();
    const accounts: AccountInfo[] = Array.from({ length: 16 }, (_, i) => ({
      slot: `slot-${i + 1}`,
      userId: 1000 + i,
      name: `Account ${i + 1}`,
      username: null,
      phone: null,
      photoId: `photo-${i + 1}`,
      unread: i,
      online: i % 2 === 0,
    }));

    stubCommand("cached_dialogs", () => []);
    stubCommand("load_dialogs", () => ({ dialogs: [], done: true, start: 0, resync_id: 1 }));
    stubCommand("folders", () => []);
    stubCommand("accounts_list", () => accounts);
    stubCommand("set_active_chat", () => undefined);
    stubCommand("set_unread", () => undefined);
    stubCommand("avatar", (_args: unknown[]) => "asset://avatar.jpg");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ blob: async () => new Blob(["px"], { type: "image/jpeg" }) })),
    );

    const view = render(Main, { props: { me, onstate: vi.fn() } });
    try {
      await settle();

      await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
      await settle();

      const rows = document.querySelectorAll(".drawer .account");
      expect(rows).toHaveLength(16);

      const avatarCalls = callsOf("avatar").map(
        (call) => call.args[0] as { slot: string; peerId: number; photoId: string },
      );
      expect(avatarCalls).toHaveLength(16);
      for (const acc of accounts) {
        expect(avatarCalls).toContainEqual({
          slot: acc.slot,
          peerId: acc.userId,
          photoId: acc.photoId,
        });
      }
    } finally {
      view.unmount();
      forgetMediaUrls();
      vi.unstubAllGlobals();
    }
  });

  it("paginates cached_dialogs beyond 250 when offline on startup", async () => {
    const first250 = Array.from({ length: 250 }, (_, i) =>
      makeDialog({ id: 1000 + i, title: `Chat ${i + 1}` }),
    );
    const next50 = Array.from({ length: 50 }, (_, i) =>
      makeDialog({ id: 2000 + i, title: `Chat ${251 + i}` }),
    );
    stubCommand("cached_dialogs", (args: unknown) => {
      const payload = (args as [{ offset?: number }] | undefined)?.[0];
      return payload?.offset === 250 ? next50 : first250;
    });
    stubCommand("load_dialogs", () => {
      throw new Error("NETWORK: offline");
    });
    stubCommand("folders", () => []);
    stubCommand("accounts_list", () => []);
    stubCommand("set_active_chat", () => undefined);
    stubCommand("set_unread", () => undefined);

    const roCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        cb: ResizeObserverCallback;
        constructor(cb: ResizeObserverCallback) {
          this.cb = cb;
          roCallbacks.push(cb);
        }
        observe(target: Element) {
          if (target.classList.contains("viewport")) {
            Object.defineProperty(target, "clientHeight", { value: 600, configurable: true });
          }
          this.cb([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver);
        }
        unobserve() {}
        disconnect() {}
      },
    );

    const view = render(Main, { props: { me, onstate: vi.fn() } });
    try {
      await settle();

      const viewport = document.querySelector<HTMLElement>(".list .viewport") ?? document.querySelector<HTMLElement>(".viewport");
      expect(viewport).not.toBeNull();
      Object.defineProperty(viewport!, "clientHeight", { value: 600, configurable: true });
      Object.defineProperty(viewport!, "scrollTop", { value: 15000, configurable: true });
      for (const cb of roCallbacks) {
        cb([{ target: viewport! } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
      viewport!.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(150);
      await settle();

      const cachedCalls = callsOf("cached_dialogs").map(
        (c) => (c.args[0] as { offset?: number; limit?: number }) ?? {},
      );
      expect(cachedCalls[0]).toMatchObject({ offset: 0, limit: 250 });
      expect(cachedCalls.some((c) => c.offset === 250 && c.limit === 250)).toBe(true);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });
});