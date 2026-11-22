import { describe, expect, it, vi } from "vitest";

// Must be hoisted before ipc.ts/Svelte components are imported.
vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync } from "svelte";
import { setShowSeconds, type Message } from "../../lib/ipc";
import { EST_ROW_H } from "../../lib/windowing";
import {
  maybeMessageElement,
  mountChat,
  settle,
  switchDuring,
} from "../../lib/test-setup/chat";
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

/** Records every scrollTop assignment on the scroller. happy-dom has no
 *  layout, so a jump to the bottom (scrollHeight = 0) only shows up as a
 *  write: "open() did not go to the bottom" means no 0 was written. */
function trackScrollTop(element: HTMLElement): number[] {
  const writes: number[] = [];
  let descriptor: PropertyDescriptor | undefined;
  let proto: object | null = element;
  while (proto && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(proto, "scrollTop");
    proto = Object.getPrototypeOf(proto);
  }
  const get = descriptor?.get;
  const set = descriptor?.set;
  if (!get || !set) throw new Error("no scrollTop accessor to track");
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => get.call(element) as number,
    set: (value: number) => {
      writes.push(value);
      set.call(element, value);
    },
  });
  return writes;
}

describe("Chat open() lifecycle", () => {
  it("stops after getSettings when the account switched while it was pending", async () => {
    const settings = deferredInvoke("get_settings");
    const view = mountChat({ slot: "111" });
    await settle();

    expect(callsOf("get_settings")).toHaveLength(1);
    expect(callsOf("cached_history")).toHaveLength(0);
    expect(view.target.querySelector(".chat")).not.toBeNull();

    const switched = switchDuring(settings.promise, "222");
    settings.resolve(makeSettings());
    await switched;
    await settle();

    expect(callsOf("cached_history")).toHaveLength(0);
    expect(callsOf("history")).toHaveLength(0);
    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it("stops after an unmount while getSettings is pending", async () => {
    const settings = deferredInvoke("get_settings");
    const view = mountChat({ slot: "111" });
    await settle();

    expect(callsOf("get_settings")).toHaveLength(1);
    view.unmount();
    settings.resolve(makeSettings());
    await settle();

    expect(callsOf("cached_history")).toHaveLength(0);
    expect(callsOf("history")).toHaveLength(0);
    expect(callsOf("mark_read")).toHaveLength(0);
  });

  it("does not request the network page when the switch happened during cachedHistory", async () => {
    const cached = deferredInvoke<Message[]>("cached_history");
    const view = mountChat({ slot: "111", dialog: { unread: 1 } });
    await settle();

    expect(callsOf("cached_history")).toHaveLength(1);

    const switched = switchDuring(cached.promise, "222");
    cached.resolve([makeMessage(1)]);
    await switched;
    await settle();

    expect(callsOf("history")).toHaveLength(0);
    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();
    // The cached rows must not be published into the new context either.
    expect(maybeMessageElement(1)).toBeNull();
  });

  it("does not publish the fresh page when the switch happened during history", async () => {
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(1)],
      dialog: { unread: 1 },
    });
    await settle();

    expect(maybeMessageElement(1)).not.toBeNull();
    expect(callsOf("history")).toHaveLength(1);

    const switched = switchDuring(history.promise, "222");
    history.resolve([makeMessage(2), makeMessage(1)]);
    await switched;
    await settle();

    expect(maybeMessageElement(2)).toBeNull();
    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it("loads the cached head and the fresh page on the current account", async () => {
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "cached one" })],
      dialog: { unread: 1 },
    });
    await settle();

    expect(callsOf("cached_history")).toHaveLength(1);
    expect(callsOf("history")).toHaveLength(1);
    expect(maybeMessageElement(1)).not.toBeNull();

    history.resolve([makeMessage(1, { text: "fresh one" })]);
    await settle();

    expect(document.body.textContent).toContain("fresh one");
    expect(callsOf("mark_read")).toHaveLength(1);
    expect(view.handlers.onread).toHaveBeenCalledWith(7);
  });

  it("re-renders already drawn times when showSeconds toggles", async () => {
    stubCommand("get_settings", () => makeSettings({ showSeconds: true }));
    const message = makeMessage(1);
    mountChat({ slot: "111", cached: [message], dialog: {} });
    await settle();

    const meta = () => maybeMessageElement(1)?.querySelector(".meta")?.textContent ?? "";
    const date = message.date * 1000;
    const withSeconds = new Intl.DateTimeFormat("ru", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(date);
    expect(meta()).toContain(withSeconds);

    setShowSeconds(false);
    flushSync();

    const withoutSeconds = new Intl.DateTimeFormat("ru", {
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
    expect(meta()).toContain(withoutSeconds);
    expect(meta()).not.toContain(withSeconds);
    setShowSeconds(true);
  });
});

describe("Chat open() with unread messages", () => {
  it("mounts the unread divider instead of only the tail of the page", async () => {
    // 60 rows at EST_ROW_H each. The default window (800 + OVERSCAN_PX of
    // overscan) covers rows 0..27, so the divider at index 57 (unread = 3)
    // stays unmounted unless winTop is re-based on the model first.
    const rows = Array.from({ length: 60 }, (_, i) => makeMessage(i + 1));
    stubCommand("history", () => [...rows].reverse()); // backend: newest first
    const view = mountChat({ slot: "111", cached: rows, dialog: { unread: 3 } });
    const writes = trackScrollTop(view.target.querySelector(".messages") as HTMLElement);
    await settle(12);

    const divider = document.querySelector(".unread-divider");
    expect(divider).not.toBeNull();
    // The divider precedes the first unread row (id 58 = incoming[60 - 3]).
    expect(divider?.closest(".row")?.querySelector('.message[data-key="58"]')).not.toBeNull();

    // No intermediate scrollToBottom: the cache phase wrote the divider
    // offset, never 0 (scrollHeight is 0 in happy-dom, so a bottom jump is 0).
    expect(Math.min(...writes)).toBeGreaterThan(0);
    expect(writes[writes.length - 1]).toBe(57 * EST_ROW_H - 12);
  });

  it("stays on the divider when unread is larger than one page", async () => {
    // The fresh page holds rows 11..60, of which 21..60 are incoming (40).
    // unread = 41: the true first unread is older than the page, so the old
    // guard `unread < incoming.length + 1` was false and sent the view to the
    // bottom. The anchor must be row 10 (id 21), not row 0.
    const rows = Array.from({ length: 60 }, (_, i) =>
      makeMessage(i + 1, { outgoing: i >= 10 && i < 20 }),
    );
    stubCommand("history", () => rows.slice(10).reverse());
    const view = mountChat({ slot: "111", cached: rows, dialog: { unread: 41 } });
    const writes = trackScrollTop(view.target.querySelector(".messages") as HTMLElement);
    await settle(12);

    const divider = document.querySelector(".unread-divider");
    expect(divider).not.toBeNull();
    expect(divider?.closest(".row")?.querySelector('.message[data-key="21"]')).not.toBeNull();
    // The cache phase already anchored (did not jump to the bottom) and the
    // fresh page re-based the window around row 10: rows up to index 37 are
    // mounted, while a winTop of 0 would stop at index 27.
    expect(Math.min(...writes)).toBeGreaterThan(0);
    expect(writes[writes.length - 1]).toBe(10 * EST_ROW_H - 12);
    expect(maybeMessageElement(39)).not.toBeNull();
  });
});
