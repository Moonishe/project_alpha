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

/** Gives happy-dom just enough geometry to represent rows and virtual spacers. */
function installHistoryLayout(scroller: HTMLElement, dividerInset?: number) {
  const viewportTop = 100;
  const viewportHeight = 400;
  const content = scroller.querySelector<HTMLElement>(".content")!;
  const height = (el: HTMLElement) => {
    if (el.dataset.rowKey) return el.textContent?.includes("expanded row") ? 1_728 : 72;
    return Number.parseFloat(el.style.height) || 0;
  };
  const rect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return new DOMRect(0, viewportTop, 600, viewportHeight);
    if (dividerInset !== undefined && this.classList.contains("unread-divider")) {
      const row = this.parentElement!.getBoundingClientRect();
      return new DOMRect(0, row.top + dividerInset, 600, 20);
    }
    if (this.parentElement !== content || !this.dataset.rowKey) return rect.call(this);
    let top = viewportTop - scroller.scrollTop;
    let previous = this.previousElementSibling as HTMLElement | null;
    while (previous) {
      top += height(previous);
      previous = previous.previousElementSibling as HTMLElement | null;
    }
    return new DOMRect(0, top, 600, height(this));
  });
  Object.defineProperties(scroller, {
    clientHeight: { get: () => viewportHeight },
    scrollHeight: {
      get: () => [...content.children].reduce((sum, el) => sum + height(el as HTMLElement), 0),
    },
  });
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

  it("keeps the replacement chat on its own unread divider after the old chat's history arrives", async () => {
    const history = deferredInvoke<Message[]>("history");
    const old = mountChat({ cached: [makeMessage(1)], dialog: { id: 7, unread: 1 } });
    await settle();
    expect(callsOf("history")).toHaveLength(1);
    old.unmount();

    const fresh = Array.from({ length: 50 }, (_, i) => makeMessage(101 + i, { peerId: 8 }));
    stubCommand("history", [...fresh].reverse());
    const current = mountChat({ cached: fresh, dialog: { id: 8, unread: 3 } });
    const scroller = current.target.querySelector<HTMLElement>(".messages")!;
    const writes = trackScrollTop(scroller);
    await settle();
    expect(current.target.querySelector('.row[data-row-key="148"] .unread-divider')).not.toBeNull();
    const currentScroll = scroller.scrollTop;
    writes.length = 0;

    history.resolve([makeMessage(2), makeMessage(1)]);
    await settle();

    expect(writes).toEqual([]);
    expect(scroller.scrollTop).toBe(currentScroll);
    expect(maybeMessageElement(2)).toBeNull();
    expect(old.handlers.onread).not.toHaveBeenCalled();
    expect(current.handlers.onread).toHaveBeenCalledWith(8);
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
  it("anchors an unread divider after a day pill in a positioned row", async () => {
    const history = deferredInvoke<Message[]>("history");
    const messages = Array.from({ length: 50 }, (_, i) =>
      makeMessage(i + 1, { date: i < 38 ? 1_700_000_000 : 1_700_086_400 }),
    );
    const view = mountChat({ cached: messages, dialog: { unread: 12 } });
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller, 32);
    // The divider sits 32px below its positioned row, due to the day pill.
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("unread-divider") ? 32 : 0;
    });
    await settle();

    expect(scroller.scrollTop).toBe(2_756);
    const divider = view.target.querySelector('.row[data-row-key="39"] .unread-divider');
    expect(divider?.previousElementSibling?.classList.contains("day")).toBe(true);
    expect(divider?.getBoundingClientRect().top).toBe(scroller.getBoundingClientRect().top + 12);

    history.resolve([...messages].reverse());
    await settle();
    expect(scroller.scrollTop).toBe(2_756);
    expect(divider?.isConnected).toBe(true);
  });

  it.each([false, true])("preserves the manually scrolled row when the head page changes (row grows: %s)", async (grows) => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const history = deferredInvoke<Message[]>("history");
    const cached = Array.from({ length: 50 }, (_, i) => makeMessage(i + 1));
    const fresh = Array.from({ length: 50 }, (_, i) =>
      makeMessage(i + 11, { text: grows && i + 11 === 24 ? "expanded row" : `fresh ${i + 11}` }),
    );
    const view = mountChat({ cached, dialog: { unread: 3 } });
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    expect(view.target.querySelector('.row[data-row-key="48"] .unread-divider')).not.toBeNull();
    // Row 25 starts at 1,728px in the cache. The reader scrolls 15px into it,
    // then the IPC resolves before the animation frame can re-window the list.
    scroller.scrollTop = 1_743;
    scroller.dispatchEvent(new Event("scroll"));
    history.resolve([...fresh].reverse());
    await settle();

    // The new page drops the first ten rows and may grow row 24 by 1,656px.
    expect(scroller.scrollTop).toBe(grows ? 2_679 : 1_023);
    expect(maybeMessageElement(25)?.textContent).toContain("fresh 25");
    const row = view.target.querySelector<HTMLElement>('[data-row-key="25"]');
    expect(row?.getBoundingClientRect().top).toBe(scroller.getBoundingClientRect().top - 15);
  });

  it("repositions at the fresh divider after a scroll event from the cache anchor", async () => {
    const history = deferredInvoke<Message[]>("history");
    const cached = Array.from({ length: 50 }, (_, i) => makeMessage(i + 1));
    const fresh = Array.from({ length: 50 }, (_, i) => makeMessage(i + 1, { outgoing: i >= 45 }));
    const view = mountChat({ cached, dialog: { unread: 3 } });
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    await settle();
    expect(view.target.querySelector('.row[data-row-key="48"] .unread-divider')).not.toBeNull();
    // Browsers emit an asynchronous scroll event after the app sets scrollTop.
    scroller.dispatchEvent(new Event("scroll"));
    history.resolve([...fresh].reverse());
    await settle();

    expect(view.target.querySelector('.row[data-row-key="43"] .unread-divider')).not.toBeNull();
    expect(scroller.scrollTop).toBe(42 * EST_ROW_H - 12);
  });

  it("positions an empty cache at the first unread row once history arrives", async () => {
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({ dialog: { unread: 3 } });
    await settle();
    expect(view.target.querySelector(".unread-divider")).toBeNull();
    const fresh = Array.from({ length: 50 }, (_, i) => makeMessage(i + 1));

    history.resolve([...fresh].reverse());
    await settle();

    expect(view.target.querySelector('.row[data-row-key="48"] .unread-divider')).not.toBeNull();
    expect(view.target.querySelector(".messages")?.scrollTop).toBe(47 * EST_ROW_H - 12);
  });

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
