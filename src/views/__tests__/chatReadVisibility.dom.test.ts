import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { activateAccount } from "../../lib/ipc";
import { mountChat, settle, type MountedChat } from "../../lib/test-setup/chat";
import { makeMessage, makePeer, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

function incoming(view: MountedChat, id: number, outgoing = false) {
  view.component.receive({ type: "message", message: makeMessage(id, { outgoing }), peer: makePeer() });
}

function withScroll(extraHeight = 0) {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  const view = mountChat({ cached: Array.from({ length: 60 }, (_, i) => makeMessage(i + 1)) });
  const scroller = view.target.querySelector<HTMLElement>(".messages")!;
  Object.defineProperties(scroller, { clientHeight: { value: 400 }, scrollHeight: { value: 4320 + extraHeight } });
  const scroll = async (top: number) => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
  };
  return { view, scroll };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Chat visibility and read receipts", () => {
  it("mounts the final window before jumping past the chat insets", async () => {
    const { view, scroll } = withScroll(172);
    await settle();
    await scroll(900);
    const box = view.target.querySelector<HTMLElement>(".messages")!;
    const firstRow = () => box.querySelector<HTMLElement>("[data-row-key]")?.dataset.rowKey;
    let firstAtJump: string | undefined;
    let top = box.scrollTop;
    Object.defineProperty(box, "scrollTop", {
      get: () => top,
      set(value: number) {
        top = Math.min(value, box.scrollHeight - box.clientHeight);
        if (top === box.scrollHeight - box.clientHeight) firstAtJump ??= firstRow();
      },
    });
    view.target.querySelector<HTMLButtonElement>(".to-bottom")!.click();
    await settle();
    // Removing leading rows after the jump can make Chromium clamp scrollTop
    // before the virtual spacer catches up, cancelling the queued correction.
    expect(firstAtJump).toBeDefined();
    expect(firstAtJump).toBe(firstRow());
    expect(box.querySelector('[data-row-key="60"]')).not.toBeNull();
  });

  it("renders a live batch at the tail on the first flush while letting a real scroll cancel the pin", async () => {
    const { view, scroll } = withScroll();
    await settle();
    await scroll(3920);
    const box = view.target.querySelector<HTMLElement>(".messages")!;
    view.component.receiveBatch(Array.from({ length: 70 }, (_, i) => ({
      type: "message", message: makeMessage(61 + i), peer: makePeer(),
    })));
    flushSync();
    expect(box.querySelector('[data-row-key="130"]')).not.toBeNull();
    expect(box.scrollTop).toBe(3920);
    await scroll(900);
    expect(box.scrollTop).toBe(900);
    expect(box.querySelector('[data-row-key="130"]')).toBeNull();
    expect(view.component.isViewingLatest()).toBe(false);
    const reads = callsOf("mark_read").length;
    incoming(view, 131);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(reads);
    expect(view.target.querySelector(".to-bottom .badge")?.textContent).toBe("1");
  });

  it("keeps an older viewport unread, skips outgoing bubbles and reads on a manual scroll down", async () => {
    const { view, scroll } = withScroll();
    await settle();
    await scroll(900);
    expect(view.component.isViewingLatest()).toBe(false);
    incoming(view, 61, true);
    incoming(view, 62);
    await settle();
    expect(view.target.querySelector(".to-bottom .badge")?.textContent).toBe("1");
    expect(callsOf("mark_read")).toHaveLength(0);
    await scroll(3920);
    await scroll(3920);
    expect(view.component.isViewingLatest()).toBe(true);
    expect(callsOf("mark_read")).toHaveLength(1);
    expect(view.handlers.onread).toHaveBeenCalledTimes(1);
  });

  it("respects an upward scroll before the browser dispatches the scroll event", async () => {
    const { view, scroll } = withScroll();
    await settle();
    await scroll(3920);
    const box = view.target.querySelector<HTMLElement>(".messages")!;
    box.scrollTop = 900;
    const shown = view.component.isViewingLatest();
    incoming(view, 61);
    await settle();
    expect([shown, box.scrollTop, callsOf("mark_read").length]).toEqual([false, 900, 0]);
    await scroll(900);
    await scroll(3920);
    expect(callsOf("mark_read")).toHaveLength(1);
  });

  it("does not mark messages read in a hidden window even while the document reports focus", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    const view = mountChat({ cached: [makeMessage(1)], dialog: { unread: 1 } });
    await settle();
    incoming(view, 2);
    await settle();
    expect(view.component.isViewingLatest()).toBe(false);
    expect(callsOf("mark_read")).toHaveLength(0);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(callsOf("mark_read")).toHaveLength(1);
  });

  it("catches up on focus once and keeps an old completion from clearing a new unread", async () => {
    const receipt = deferredInvoke("mark_read");
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const view = mountChat({ dialog: { unread: 1 }, cached: [makeMessage(1)] });
    await settle();
    expect(callsOf("mark_read")).toHaveLength(1);
    focused.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    incoming(view, 2);
    incoming(view, 3);
    receipt.resolve(undefined);
    await settle();
    expect(view.component.isViewingLatest()).toBe(false);
    expect(view.handlers.onread).not.toHaveBeenCalled();
    expect(callsOf("mark_read")).toHaveLength(1);
    focused.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(callsOf("mark_read")).toHaveLength(2);
    expect(view.handlers.onread).toHaveBeenCalledTimes(1);
  });

  it("keeps newer readInbox state authoritative after a pending receipt", async () => {
    const receipt = deferredInvoke("mark_read");
    const view = mountChat({ dialog: { unread: 1 }, cached: [makeMessage(1)] });
    await settle();
    view.component.receive({ type: "readInbox", peerId: 7, stillUnread: 2 });
    receipt.resolve(undefined);
    await settle();
    expect(view.handlers.onread).not.toHaveBeenCalled();
    expect(callsOf("mark_read")).toHaveLength(1);
  });

  it("serializes bursts into one active and one trailing receipt", async () => {
    const receipt = deferredInvoke("mark_read");
    const view = mountChat({ cached: [makeMessage(1)] });
    await settle();
    for (let i = 2; i < 12; i += 1) incoming(view, i);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(1);
    receipt.resolve(undefined);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(2);
    expect(view.handlers.onread).toHaveBeenCalledTimes(1);
  });

  it.each(["modal", "lock-overlay", "custom-dialog"])("defers until %s is closed", async (surface) => {
    const overlay = document.createElement("div");
    overlay.className = surface;
    if (surface === "custom-dialog") overlay.setAttribute("aria-modal", "true");
    document.body.append(overlay);
    try {
      const view = mountChat({ cached: [makeMessage(1)], dialog: { unread: 1 } });
      await settle();
      incoming(view, 2);
      await settle();
      expect(view.component.isViewingLatest()).toBe(false);
      expect(callsOf("mark_read")).toHaveLength(0);
      overlay.remove();
      await vi.waitFor(() => expect(callsOf("mark_read")).toHaveLength(1));
      expect(view.handlers.onread).toHaveBeenCalledTimes(1);
    } finally {
      overlay.remove();
    }
  });

  it("does not acknowledge a background pane after switching accounts", async () => {
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const view = mountChat({ cached: [makeMessage(1)], dialog: { unread: 1 } });
    await settle();
    activateAccount("222");
    focused.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(view.component.isViewingLatest()).toBe(false);
    expect(callsOf("mark_read")).toHaveLength(0);
  });

  it("preserves ghost read through a focus transition", async () => {
    stubCommand("get_settings", makeSettings({ ghostRead: true }));
    const view = mountChat({ cached: [makeMessage(1)], dialog: { unread: 1 } });
    await settle();
    window.dispatchEvent(new Event("blur"));
    incoming(view, 2);
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(view.component.isViewingLatest()).toBe(true);
    expect(callsOf("mark_read")).toHaveLength(0);
  });

  it.each([1, 21])("qualifies incoming peer and General while viewing topic %i", async (id) => {
    stubCommand("forum_topic_history", { messages: [makeMessage(1)], nextBeforeId: null });
    const view = mountChat({ forumTopic: {
      id, title: "Topic", iconColor: 0, iconEmojiId: null, topMessageId: 1, lastDate: 0,
      readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false,
      hidden: false, preview: "",
    } });
    expect(view.component.isViewingLatest()).toBe(false);
    await settle();
    expect(view.component.isViewingLatest()).toBe(true);
    expect(view.component.isViewingLatest(8, id)).toBe(false);
    expect(view.component.isViewingLatest(7, 22)).toBe(false);
    expect(view.component.isViewingLatest(7, null)).toBe(id === 1);
    view.target.setAttribute("inert", "");
    expect(view.component.isViewingLatest(7, id)).toBe(false);
  });
});
