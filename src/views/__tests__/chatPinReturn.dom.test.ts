import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { activateAccount } from "../../lib/ipc";
import { click, mountChat, query, settle } from "../../lib/test-setup/chat";
import { makeMessage, makePeer } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

const RETURN = '[aria-label="Вернуться к месту чтения"]';
const LATEST = '[aria-label="К последним сообщениям"]';

afterEach(() => vi.restoreAllMocks());

async function nextFrame() {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await settle();
}

async function openChat(pinId: number, kind: "local" | "server" = "server", topicId?: number) {
  const peerId = topicId === undefined ? 7 : -1000000000055;
  const rows = Array.from({ length: 120 }, (_, index) => makeMessage(index + 1, { peerId }));
  const pin = rows[pinId - 1] ?? makeMessage(pinId, { peerId });
  stubCommand("history", () => [...rows].reverse());
  stubCommand("pinned_summary", () => kind === "server" ? { total: 1, latest: pin } : { total: 0, latest: null });
  stubCommand("shared_media", () => kind === "server" ? [pin] : []);
  stubCommand("list_local_message_pins", () => kind === "local"
    ? [{ peerId: pin.peerId, messageId: pin.id, pinnedAt: pin.date, message: pin }]
    : []);
  if (topicId !== undefined) {
    stubCommand("forum_topic_history", { messages: [...rows].reverse(), nextBeforeId: null });
    stubCommand("forum_topic_pins", { rows: [pin], total: 1, nextBeforeId: null });
  }

  const chat = topicId === undefined ? mountChat({ cached: rows }) : mountChat({
    dialog: { id: peerId, kind: "group" },
    forumTopic: {
      id: topicId, title: "Общая", iconColor: 0, iconEmojiId: null, topMessageId: 120, lastDate: 0,
      readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false, hidden: false, preview: "",
    },
  });
  await settle();
  const scroller = chat.target.querySelector<HTMLElement>(".messages")!;
  const maxScroll = 120 * 72 - 360;
  let extraHeightAtRowTen = 0;
  let top = 0;
  Object.defineProperties(scroller, {
    scrollTop: {
      get: () => top,
      set: (value: number) => { top = Math.max(0, Math.min(value, maxScroll + extraHeightAtRowTen)); },
    },
    scrollHeight: { get: () => maxScroll + 360 + extraHeightAtRowTen },
    clientHeight: { get: () => 360 },
  });
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 600, 360));
  const defaultRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (!this.dataset.rowKey) return defaultRect.call(this);
    const id = Number(this.dataset.rowKey);
    const rowTop = 100 + (id - 1) * 72 + (id > 10 ? extraHeightAtRowTen : 0) - top;
    return new DOMRect(0, rowTop, 600, 72 + (id === 10 ? extraHeightAtRowTen : 0));
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    scroller.scrollTop = (Number(this.dataset.key) - 1) * 72 - 140;
  });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  await nextFrame();

  return { chat, scroller, maxScroll, growRowBeforeAnchor: () => { extraHeightAtRowTen = 36; } };
}

async function scrollTo(scroller: HTMLElement, top: number) {
  scroller.scrollTop = top;
  scroller.dispatchEvent(new Event("scroll"));
  await nextFrame();
}

describe("return to reading after opening a pin", () => {
  it("lets a pin jump supersede a live batch before the next render", async () => {
    const { chat, scroller, maxScroll } = await openChat(3);
    await scrollTo(scroller, maxScroll);
    chat.component.receiveBatch(Array.from({ length: 70 }, (_, i) => ({
      type: "message", message: makeMessage(121 + i), peer: makePeer(),
    })));
    click(".pin-body");
    await nextFrame();
    expect(query(".reveal-state")).toBeNull();
    const pin = query('[data-row-key="3"]')!.getBoundingClientRect();
    expect(pin.top).toBeGreaterThanOrEqual(scroller.getBoundingClientRect().top);
    expect(pin.bottom).toBeLessThanOrEqual(scroller.getBoundingClientRect().bottom);
  });

  it("loads General's pins, jumps from the drawer and returns within the same topic", async () => {
    const { chat, scroller, maxScroll } = await openChat(120, "server", 1);
    await scrollTo(scroller, 744);
    click(".pin-all");
    await settle();
    click(".pins-drawer-jump");
    await settle();
    expect(scroller.scrollTop).toBe(maxScroll);
    click(RETURN);
    await settle();
    expect(scroller.scrollTop).toBe(744);
    expect(callsOf("forum_topic_pins").map(({ args }) => args[0])).toEqual([
      { slot: chat.slot, peerId: chat.dialog.id, topicId: 1, beforeId: null, limit: 1 },
      { slot: chat.slot, peerId: chat.dialog.id, topicId: 1, beforeId: null, limit: 20 },
    ]);
    expect(callsOf("pinned_summary")).toHaveLength(0);
    expect(callsOf("list_local_message_pins")).toHaveLength(0);

    stubCommand("pin_message", undefined);
    click(".pin-all");
    await settle();
    click(".pins-row-btn");
    await settle();
    expect(callsOf("pin_message")[0]?.args[0]).toEqual({ slot: chat.slot, peerId: chat.dialog.id, messageId: 120, pinned: false });
  });
  it.each(["bar", "server drawer", "local drawer"])("restores the offset after jumping from the %s", async (entry) => {
    const { chat, scroller, maxScroll, growRowBeforeAnchor } = await openChat(120, entry === "local drawer" ? "local" : "server");
    await scrollTo(scroller, 744);
    expect(query('[data-row-key="11"]')?.getBoundingClientRect().top).toBe(76);
    if (entry === "bar") {
      click(".pin-body");
    } else {
      click(".pin-all");
      await settle();
      click(".pins-drawer-jump");
      expect(query(".pins-drawer")).toBeNull();
    }
    await settle();
    expect(scroller.scrollTop).toBe(maxScroll);
    expect(query('[data-row-key="11"]')).toBeNull();

    growRowBeforeAnchor();
    chat.component.receive({ type: "readInbox", peerId: chat.dialog.id, stillUnread: 2 });
    await settle();
    click(RETURN);
    await settle();
    expect(scroller.scrollTop).toBe(780);
    expect(query('[data-row-key="11"]')?.getBoundingClientRect().top).toBe(76);
    expect(query(RETURN)).toBeNull();
    expect(callsOf("mark_read")).toHaveLength(0);

    click(LATEST);
    await settle();
    expect(scroller.scrollTop).toBe(maxScroll + 36);
  });

  it("falls back to latest without a read receipt when the saved row was removed", async () => {
    const { chat, scroller, maxScroll } = await openChat(75);
    await scrollTo(scroller, 744);
    click(".pin-body");
    await settle();
    chat.component.receive({ type: "deleted", peerId: chat.dialog.id, ids: [11] });
    await settle();
    expect(scroller.scrollTop).not.toBe(maxScroll);

    click(RETURN);
    await settle();
    expect(scroller.scrollTop).toBe(maxScroll);
    expect(query(RETURN)).toBeNull();
    expect(query(".reveal-state")).toBeNull();
    expect(callsOf("mark_read")).toHaveLength(0);
  });

  it("keeps the normal latest action when starting at the newest messages", async () => {
    const { scroller, maxScroll } = await openChat(75);
    await scrollTo(scroller, maxScroll);
    click(".pin-body");
    await settle();
    expect(scroller.scrollTop).not.toBe(maxScroll);
    expect(query(RETURN)).toBeNull();
    click(LATEST);
    await settle();
    expect(scroller.scrollTop).toBe(maxScroll);
  });

  it("discards a pending pin jump after an account switch", async () => {
    const around = deferredInvoke("messages_around");
    const { chat, scroller } = await openChat(200);
    await scrollTo(scroller, 744);
    click(".pin-body");
    await settle();
    expect(callsOf("messages_around")).toHaveLength(1);

    activateAccount("222");
    around.resolve([makeMessage(200)]);
    await settle();
    expect(scroller.scrollTop).toBe(744);
    expect(query(RETURN)).toBeNull();
    chat.unmount();
  });

  it("keeps General's anchor when a topic pin lookup finishes under another account", async () => {
    const { chat, scroller } = await openChat(200, "server", 1);
    const around = deferredInvoke<{ messages: ReturnType<typeof makeMessage>[]; nextBeforeId: null }>("forum_topic_history");
    await scrollTo(scroller, 744);
    click(".pin-body");
    await settle();
    expect(callsOf("forum_topic_history").at(-1)?.args[0]).toMatchObject({ slot: chat.slot, peerId: chat.dialog.id, topicId: 1, aroundId: 200 });
    expect(callsOf("messages_around")).toHaveLength(0);

    activateAccount("222");
    around.resolve({ messages: [makeMessage(200, { peerId: chat.dialog.id })], nextBeforeId: null });
    await settle();
    expect(scroller.scrollTop).toBe(744);
    expect(query(RETURN)).toBeNull();
    chat.unmount();
  });
});
