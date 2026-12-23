import { describe, expect, it, vi } from "vitest";

// Must be hoisted before ipc.ts/Svelte components are imported.
vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync } from "svelte";
import { activateAccount, setShowSeconds, type Message } from "../../lib/ipc";
import { EST_ROW_H } from "../../lib/windowing";
import {
  maybeMessageElement,
  mountChat,
  settle,
  switchDuring,
} from "../../lib/test-setup/chat";
import { makeMessage, makePeer, makeSettings } from "../../lib/test-setup/fixtures";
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
function installHistoryLayout(scroller: HTMLElement, dividerInset?: number, rowHeight = EST_ROW_H) {
  const viewportTop = 100;
  const viewportHeight = 400;
  const content = scroller.querySelector<HTMLElement>(".content")!;
  const height = (el: HTMLElement) => {
    if (el.dataset.rowKey) return el.textContent?.includes("expanded row") ? 1_728 : rowHeight;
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
  it("fills a resync gap even when live delivery already supplied the newest message", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const page = (last: number) => Array.from({ length: 50 }, (_, i) => makeMessage(last - i));
    stubCommand("history", () => page(100));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    const fresh = deferredInvoke<Message[]>("history");
    view.component.receive({ type: "resyncRequired" });
    await settle();
    view.component.receive({ type: "message", message: makeMessage(250), peer: makePeer() });
    fresh.resolve(page(250));
    await settle();
    stubCommand("history", () => page(200));
    scroller.scrollTop = 50 * EST_ROW_H;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(callsOf("history").at(-1)?.args[0]).toMatchObject({ beforeId: 201 });
    // The reader stays on 201 after the new page is inserted above it.
    expect(maybeMessageElement(201)).toBeTruthy();
    stubCommand("history", () => page(150));
    scroller.scrollTop = 50 * EST_ROW_H - 72;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(callsOf("history").at(-1)?.args[0]).toMatchObject({ beforeId: 151 });
    expect(maybeMessageElement(100)).toBeTruthy();
    expect(maybeMessageElement(101)).toBeTruthy();
    expect(maybeMessageElement(102)).toBeTruthy();
  });

  it("fills the gap below a live row mixed into the previous server page by the cache", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const page = (head: number) => Array.from({ length: 50 }, (_, i) => makeMessage(head - i));
    deferredInvoke("history").resolve({
      messages: [makeMessage(250), ...page(100).slice(0, 49)], nextBeforeId: 52, serverHeadId: 100,
    });
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    deferredInvoke("history").resolve({ messages: page(250), nextBeforeId: 201, serverHeadId: 250 });
    view.component.receive({ type: "resyncRequired" });
    await settle();
    for (const [head, top] of [[200, 49 * EST_ROW_H], [150, 49 * EST_ROW_H - 72]]) {
      deferredInvoke("history").resolve({ messages: page(head), nextBeforeId: head - 49, serverHeadId: head });
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersToNextFrame();
      await settle();
    }
    expect(callsOf("history").map((c) => (c.args[0] as { beforeId: number | null }).beforeId))
      .toEqual([null, null, 201, 151]);
    expect(maybeMessageElement(100)).toBeTruthy();
    expect(maybeMessageElement(101)).toBeTruthy();
  });

  it.each([false, true])("preserves the older gap at a repeated cursor (two gaps: %s)", async (secondGap) => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const page = (head: number, serverHeadId = head) => ({
      messages: Array.from({ length: 50 }, (_, i) => makeMessage(head - i, { deleted: head > serverHeadId })),
      nextBeforeId: head - 49, serverHeadId,
    });
    deferredInvoke("history").resolve(page(100));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    // Retained copies displace the entire raw server page 180..131.
    for (const response of [page(250, 180), secondGap ? page(350) : page(250, 180)]) {
      deferredInvoke("history").resolve(response);
      view.component.receive({ type: "resyncRequired" });
      await settle();
    }
    if (secondGap) {
      // Paging the newer gap crosses a hidden page and lands back at 201.
      deferredInvoke("history").resolve({ messages: [], nextBeforeId: 251, serverHeadId: 300 });
      deferredInvoke("history").resolve(page(250, 180));
    }
    deferredInvoke("history").resolve(page(180));
    deferredInvoke("history").resolve(page(130));
    for (const row of secondGap ? [100, 50, 49] : [50, 49]) {
      scroller.scrollTop = row * EST_ROW_H;
      scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersToNextFrame();
      await settle();
    }
    expect(callsOf("history").map((c) => (c.args[0] as { beforeId: number | null }).beforeId))
      .toEqual([null, null, null, ...(secondGap ? [301, 251] : []), 201, 131]);
    expect(maybeMessageElement(100)).toBeTruthy();
    expect(maybeMessageElement(101)).toBeTruthy();
  });

  it("keeps the original server head when all rows on the first page are hidden", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const page = (head: number) => Array.from({ length: 50 }, (_, i) => makeMessage(head - i));
    deferredInvoke("history").resolve({ messages: [], nextBeforeId: 251, serverHeadId: 300 });
    deferredInvoke("history").resolve({ messages: page(250), nextBeforeId: 201, serverHeadId: 250 });
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    deferredInvoke("history").resolve({ messages: page(340).slice(0, 40), nextBeforeId: 291, serverHeadId: 340 });
    view.component.receive({ type: "resyncRequired" });
    await settle();
    stubCommand("history", []);
    scroller.scrollTop = 50 * EST_ROW_H;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(maybeMessageElement(301)).toBeTruthy();
    expect(callsOf("history").map((c) => (c.args[0] as { beforeId: number | null }).beforeId))
      .toEqual([null, 251, null]);
  });

  it("does not treat a local-only row as a server frontier after an empty response", async () => {
    deferredInvoke("history").resolve({ messages: [makeMessage(250)], nextBeforeId: null, serverHeadId: null });
    const view = mountChat();
    await settle();
    deferredInvoke("history").resolve({
      messages: [makeMessage(251, { replyToId: 120 }), makeMessage(250)], nextBeforeId: 201, serverHeadId: 251,
    });
    view.component.receive({ type: "resyncRequired" });
    await settle();
    stubCommand("messages_around", []);
    deferredInvoke("history").resolve({ messages: [makeMessage(120)], nextBeforeId: null, serverHeadId: 120 });
    view.target.querySelector<HTMLElement>('.message[data-key="251"] .quote')!.click();
    await settle(16);
    expect(callsOf("history").at(-1)?.args[0]).toMatchObject({ beforeId: 201 });
    expect(maybeMessageElement(120)?.classList.contains("flash")).toBe(true);
  });

  it("follows empty pages and the explicit cursor when the oldest row is hidden", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const page = (ids: number[], nextBeforeId: number | null) => ({
      messages: ids.map((id) => makeMessage(id)), nextBeforeId,
    });
    deferredInvoke("history").resolve(page([], 900));
    deferredInvoke("history").resolve(page([899, 898], 850));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    await settle();
    expect(maybeMessageElement(898)).toBeTruthy();
    deferredInvoke("history").resolve(page([], 800));
    deferredInvoke("history").resolve(page([799], null));
    scroller.scrollTop = 5;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(callsOf("history").map((c) => (c.args[0] as { beforeId: number | null }).beforeId))
      .toEqual([null, 900, 850, 800]);
    expect(maybeMessageElement(799)).toBeTruthy();
    expect(scroller.textContent).toContain("Начало переписки");
  });

  it("stops on a repeated empty cursor instead of looping", async () => {
    stubCommand("history", { messages: [], nextBeforeId: 40 });
    mountChat();
    await settle();
    expect(callsOf("history")).toHaveLength(2);
  });

  it("fills a short viewport when the server has more pages but scrolling is impossible", async () => {
    deferredInvoke("history").resolve({ messages: [makeMessage(200)], nextBeforeId: 180 });
    deferredInvoke("history").resolve({ messages: [makeMessage(179)], nextBeforeId: 160 });
    deferredInvoke("history").resolve({
      messages: Array.from({ length: 10 }, (_, i) => makeMessage(159 - i)), nextBeforeId: 130,
    });
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle(16);
    expect(callsOf("history").map((c) => (c.args[0] as { beforeId: number | null }).beforeId))
      .toEqual([null, 180, 160]);
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
    expect(maybeMessageElement(150)).toBeTruthy();
  });

  it("keeps a quote jump gap even when an isolated live message predates the target", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    deferredInvoke("history").resolve({ messages: [makeMessage(200, { replyToId: 40 })], nextBeforeId: 150 });
    const view = mountChat();
    await settle();
    view.component.receive({ type: "message", message: makeMessage(1), peer: makePeer() });
    await settle();
    vi.advanceTimersToNextFrame();
    stubCommand("messages_around", [makeMessage(40)]);
    stubCommand("history", ([arg]: unknown[]) => (arg as { beforeId: number }).beforeId === 150
      ? { messages: [makeMessage(149)], nextBeforeId: 40 }
      : { messages: [], nextBeforeId: null });
    view.target.querySelector<HTMLElement>('.message[data-key="200"] .quote')!.click();
    await settle();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    scroller.scrollTop = 10;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(callsOf("history").map((c) => (c.args[0] as { beforeId: number | null }).beforeId))
      .toEqual([null, 40, 150]);
    expect(maybeMessageElement(149)).toBeTruthy();
  });

  it("finds a quote in a resync gap even after the older section reached the start", async () => {
    deferredInvoke("history").resolve({ messages: [makeMessage(10)], nextBeforeId: null });
    const view = mountChat();
    await settle();
    deferredInvoke("history").resolve({ messages: [makeMessage(80, { replyToId: 35 })], nextBeforeId: 60 });
    view.component.receive({ type: "resyncRequired" });
    await settle();
    stubCommand("messages_around", []);
    deferredInvoke("history").resolve({ messages: [makeMessage(59)], nextBeforeId: 40 });
    deferredInvoke("history").resolve({ messages: [makeMessage(35)], nextBeforeId: 25 });
    view.target.querySelector<HTMLElement>('.message[data-key="80"] .quote')!.click();
    await settle(16);
    expect(callsOf("history").map((c) => (c.args[0] as { beforeId: number | null }).beforeId))
      .toEqual([null, null, 60, 40]);
    expect(maybeMessageElement(35)?.classList.contains("flash")).toBe(true);
    expect(view.target.querySelector(".reveal-state[role='alert']")).toBeNull();
  });

  it("uses the server frontier through a partially hidden resync gap", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const page = (ids: number[], nextBeforeId: number | null) => ({
      messages: ids.map((id) => makeMessage(id)), nextBeforeId,
    });
    deferredInvoke("history").resolve(page([100, 99, 98, 97, 96, 95], null));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    view.component.receive({ type: "message", message: makeMessage(199), peer: makePeer() });
    deferredInvoke("history").resolve(page([250, 220], 201));
    view.component.receive({ type: "resyncRequired" });
    await settle();
    deferredInvoke("history").resolve(page([200, 199], 151));
    deferredInvoke("history").resolve(page([], 130));
    deferredInvoke("history").resolve(page([129, 100], 90));
    for (const top of [20, 10]) {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersToNextFrame();
      await settle();
    }
    expect(callsOf("history").map((c) => (c.args[0] as { beforeId: number | null }).beforeId))
      .toEqual([null, null, 201, 151, 130]);
    expect(maybeMessageElement(129)).toBeTruthy();
    expect(view.target.querySelectorAll('.message[data-key="199"]')).toHaveLength(1);
  });

  it("keeps the visible row when a resync gap is filled above it", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const page = (last: number) => Array.from({ length: 50 }, (_, i) => makeMessage(last - i));
    stubCommand("history", () => page(100));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    stubCommand("history", () => page(250));
    view.component.receive({ type: "resyncRequired" });
    await settle();
    const pending = deferredInvoke<Message[]>("history");
    scroller.scrollTop = 50 * EST_ROW_H + 15;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(callsOf("history").at(-1)?.args[0]).toMatchObject({ beforeId: 201 });
    const position = () => maybeMessageElement(201)?.closest(".row")?.getBoundingClientRect().top;
    const before = position();
    expect(before).toBeDefined();
    pending.resolve(page(200));
    await settle();
    expect(position()).toBe(before);
  });

  it.each([36, 122])("keeps the visible message steady with %i px rows and a delayed delivery", async (height) => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const page = (last: number) => Array.from({ length: 50 }, (_, i) => makeMessage(last - i));
    stubCommand("history", () => page(100));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller, undefined, height);
    await settle();
    const pending = deferredInvoke<Message[]>("history");
    scroller.scrollTop = 142;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(callsOf("history").at(-1)?.args[0]).toMatchObject({ beforeId: 51 });
    const id = 51 + Math.ceil(142 / height);
    const position = () => maybeMessageElement(id)?.closest(".row")?.getBoundingClientRect().top;
    const before = position();
    expect(before).toBeDefined();
    view.component.receive({ type: "message", message: makeMessage(48, { text: "live" }), peer: makePeer() });
    await settle();
    const during = position();
    pending.resolve(page(50));
    await settle();
    expect({ during, after: position() }).toEqual({ during: before, after: before });
  });

  it("keeps the original top message when a late row splits the incoming page", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const page = (last: number) => Array.from({ length: 50 }, (_, i) => makeMessage(last - i));
    stubCommand("history", () => page(100));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller, undefined, 36);
    await settle();
    // The header leaves room for the late row to become visible too.
    scroller.querySelector<HTMLElement>(".content > .note")!.style.height = "60px";
    const pending = deferredInvoke<Message[]>("history");
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    const position = () => maybeMessageElement(51)?.closest(".row")?.getBoundingClientRect().top;
    const before = position();
    expect(before).toBeDefined();
    view.component.receive({ type: "message", message: makeMessage(48), peer: makePeer() });
    await settle();
    expect(position()).toBe(before);
    pending.resolve(page(50));
    await settle();
    expect(position()).toBe(before);
  });

  it("resumes paging after a rejected logout while the previous history page is still in flight", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    stubCommand("history", () => Array.from({ length: 50 }, (_, i) => makeMessage(100 - i)));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    const scrollUp = async () => {
      scroller.scrollTop = 20;
      scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersToNextFrame();
      await settle();
    };
    await settle();
    const previous = deferredInvoke<Message[]>("history");
    await scrollUp();
    expect(callsOf("history").at(-1)?.args[0]).toMatchObject({ beforeId: 51 });
    activateAccount("");
    activateAccount(view.slot);
    (view.component as typeof view.component & { resumeAfterFailedLogout(): void }).resumeAfterFailedLogout();
    await settle();
    const fresh = deferredInvoke<Message[]>("history");
    await scrollUp();
    expect(callsOf("history").at(-1)?.args[0]).toMatchObject({ beforeId: 51 });
    previous.reject(new Error("stale history request"));
    await settle();
    await scrollUp();
    expect(view.target.textContent).not.toContain("stale history request");
    expect(callsOf("history")).toHaveLength(4);
    fresh.resolve([makeMessage(50)]);
    await settle();
    expect(maybeMessageElement(50)?.textContent).toContain("message 50");
  });

  it("keeps older pages ordered when a delayed live row arrives during the request", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    stubCommand("history", () => Array.from({ length: 50 }, (_, i) => makeMessage(100 - i)));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    const pending = deferredInvoke<Message[]>("history");
    scroller.scrollTop = 20;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(callsOf("history").at(-1)?.args[0]).toMatchObject({ beforeId: 51 });
    view.component.receive({ type: "message", message: makeMessage(48, { text: "live" }), peer: makePeer() });
    pending.resolve([50, 49, 48, 47].map((id) => makeMessage(id)));
    await settle();
    const ids = [...view.target.querySelectorAll<HTMLElement>(".message[data-key]")].map((el) => Number(el.dataset.key));
    expect(ids.slice(0, 5)).toEqual([47, 48, 49, 50, 51]);
    expect(maybeMessageElement(48)?.textContent).toContain("live");
  });

  it("uses the history cursor even when a much older live row arrived first", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    stubCommand("history", () => Array.from({ length: 50 }, (_, i) => makeMessage(100 - i)));
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    view.component.receive({ type: "message", message: makeMessage(5), peer: makePeer() });
    await settle();
    stubCommand("history", () => []);
    scroller.scrollTop = 20;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(callsOf("history").at(-1)?.args[0]).toMatchObject({ beforeId: 51 });
  });

  it("keeps the current row while resyncing a chat already scrolled into older history", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const rows = Array.from({ length: 50 }, (_, i) => makeMessage(i + 1));
    stubCommand("history", () => [...rows].reverse());
    const view = mountChat();
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    scroller.scrollTop = 735;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    const before = maybeMessageElement(11)?.closest(".row")?.getBoundingClientRect().top;
    expect(before).toBeDefined();
    stubCommand("history", () => Array.from({ length: 50 }, (_, i) => makeMessage(70 - i)));
    view.component.receive({ type: "resyncRequired" });
    await settle();
    expect(maybeMessageElement(11)?.closest(".row")?.getBoundingClientRect().top).toBe(before);
    expect(callsOf("cached_history")).toHaveLength(1);
  });

  it("does not pull a reader back to the tail when a bottom correction is queued", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const view = mountChat({ cached: Array.from({ length: 50 }, (_, i) => makeMessage(i + 1)) });
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller);
    await settle();
    expect(scroller.scrollTop).toBeGreaterThan(1200);
    scroller.scrollTop = 1200;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    expect(scroller.scrollTop).toBe(1200);
  });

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
  it.each([false, true])("cancels the cache bottom correction when fresh history wins (user scrolled: %s)", async (moved) => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const history = deferredInvoke<Message[]>("history");
    const cached = Array.from({ length: 50 }, (_, i) => makeMessage(i + 1, { outgoing: true }));
    const view = mountChat({ cached, dialog: { unread: 20 } });
    const scroller = view.target.querySelector<HTMLElement>(".messages")!;
    installHistoryLayout(scroller, 0);
    await settle();
    expect(scroller.scrollTop).toBeGreaterThan(1800);
    // History can arrive before the scroll event, within the same frame.
    if (moved) scroller.scrollTop = 24 * EST_ROW_H + 15;
    history.resolve(Array.from({ length: 50 }, (_, i) => makeMessage(70 - i, { outgoing: i >= 20 })));
    await settle();
    const row = () => scroller.querySelector<HTMLElement>(moved ? '[data-row-key="25"]' : '.unread-divider');
    const offset = () => row()!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    expect(offset()).toBe(moved ? -15 : 12);
    vi.advanceTimersToNextFrame();
    await settle();
    expect(offset()).toBe(moved ? -15 : 12);
  });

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

  it.each([false, true])(
    "cancels stale cached scrollToUnread when superseded before tick() (fast loadFresh: %s)",
    async (fastFresh) => {
      const cachedHistory = deferredInvoke<Message[]>("cached_history");
      const history = deferredInvoke<Message[]>("history");
      const rows = Array.from({ length: 50 }, (_, i) => makeMessage(i + 1));
      const view = mountChat({ dialog: { unread: 10 } });
      const scroller = view.target.querySelector<HTMLElement>(".messages")!;
      installHistoryLayout(scroller, 0);
      await settle();
      expect(callsOf("cached_history")).toHaveLength(1);
      expect(callsOf("history")).toHaveLength(0);

      // Resolve cached_history and stop on the exact microtask where loadCached()
      // has started scrollToUnread() (paused at await tick()) and kicked off loadFresh().
      cachedHistory.resolve([...rows].reverse());
      for (let i = 0; i < 10 && callsOf("history").length === 0; i += 1) {
        await Promise.resolve();
      }
      expect(callsOf("history")).toHaveLength(1);
      expect(scroller.scrollTop).toBe(0);

      // User scrolls manually before cached scrollToUnread()'s tick() resolves.
      const manualTop = 10 * EST_ROW_H + 15;
      scroller.scrollTop = manualTop;
      if (!fastFresh) {
        scroller.dispatchEvent(new Event("scroll"));
      } else {
        // Fast loadFresh() resolves before cached scrollToUnread() resumes and calls restoreViewport().
        history.resolve([...rows].reverse());
      }

      await settle();
      if (!fastFresh) {
        // Cached scrollToUnread() must not have overwritten the user's scroll.
        expect(scroller.scrollTop).toBe(manualTop);
        history.resolve([...rows].reverse());
        await settle();
      }

      const row = scroller.querySelector<HTMLElement>('[data-row-key="11"]');
      expect(row).not.toBeNull();
      expect(row!.getBoundingClientRect().top - scroller.getBoundingClientRect().top).toBe(-15);
      expect(scroller.scrollTop).toBe(manualTop);
    },
  );

  it("drops cached bottom pin so ResizeObserver, row measurements, and bottomPinTimer cannot snap during fresh scrollToUnread()", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"] });
    const observers = new Map<Element, ResizeObserverCallback>();
    class RecordingResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(el: Element) { observers.set(el, this.callback); }
      unobserve(el: Element) { observers.delete(el); }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    try {
      const history = deferredInvoke<Message[]>("history");
      const cached = Array.from({ length: 50 }, (_, i) => makeMessage(i + 1, { outgoing: true }));
      const view = mountChat({ cached, dialog: { unread: 20 } });
      const scroller = view.target.querySelector<HTMLElement>(".messages")!;
      const content = scroller.querySelector<HTMLElement>(".content")!;
      installHistoryLayout(scroller, 0);
      await settle();

      // Cached phase had no incoming unread rows -> scrollToBottom() pinned to bottom.
      expect(scroller.scrollTop).toBeGreaterThan(1800);
      // Arm bottomPinTimer (140ms) and pendingBottomPin via scroll + content ResizeObserver.
      scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersToNextFrame();
      const contentObserver = observers.get(content);
      expect(contentObserver).toBeDefined();
      contentObserver!(
        [{ target: content } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );

      const writes = trackScrollTop(scroller);
      // Fresh history brings 20 unread incoming rows -> loadFresh() calls
      // resetBottomPin() and switches to scrollToUnread(), pausing at await tick().
      history.resolve(Array.from({ length: 50 }, (_, i) => makeMessage(70 - i, { outgoing: i >= 20 })));
      // Advance past invoke -> historyPage -> revocablePromise -> loadHistoryPage -> revocablePromise
      // so loadFresh().then() has run, while stopping before scrollToUnread()'s await tick() resumes.
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(scroller.querySelector(".unread-divider")).toBeNull();
      expect(writes).toEqual([]);

      // Fire content ResizeObserver, row ResizeObserver + flushRowMeasurements rAF,
      // and advance past the 140ms bottomPinTimer during scrollToUnread()'s tick() gap.
      contentObserver!(
        [{ target: content } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      const mountedRow = scroller.querySelector<HTMLElement>("[data-row-key]")!;
      const rowObserver = observers.get(mountedRow);
      expect(rowObserver).toBeDefined();
      const grown = [{ blockSize: EST_ROW_H + 40, inlineSize: 600 }];
      rowObserver!(
        [{
          target: mountedRow,
          borderBoxSize: grown,
          contentBoxSize: grown,
          devicePixelContentBoxSize: grown,
          contentRect: new DOMRect(0, 0, 600, EST_ROW_H + 40),
        }],
        {} as ResizeObserver,
      );
      vi.advanceTimersToNextFrame();
      vi.advanceTimersByTime(200);

      // None of the bottom-pin callbacks may snap scrollTop to scrollHeight during the gap.
      expect(writes).toEqual([]);

      await settle();
      const divider = scroller.querySelector<HTMLElement>(".unread-divider");
      expect(divider).not.toBeNull();
      expect(divider!.getBoundingClientRect().top - scroller.getBoundingClientRect().top).toBe(12);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toBeLessThan(3000);

      // Subsequent content ResizeObserver / timer ticks must also leave the divider alone.
      contentObserver!(
        [{ target: content } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      vi.advanceTimersToNextFrame();
      vi.advanceTimersByTime(200);
      expect(divider!.getBoundingClientRect().top - scroller.getBoundingClientRect().top).toBe(12);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
