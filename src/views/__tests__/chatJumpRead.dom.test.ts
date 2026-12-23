import { render } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { activateAccount } from "../../lib/ipc";
import { messageJump } from "../../lib/messageJump";
import { settle } from "../../lib/test-setup/chat";
import { makeDialog, makeMessage, makePeer } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import Chat from "../Chat.svelte";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const contexts = ["user", "forum", "topic", "channel", "local"] as const;
function open(context: typeof contexts[number], target: number | null) {
  activateAccount("111");
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"] });
  const peerId = context === "user" ? 7 : -1000000000055;
  const topic = context === "topic" ? {
    id: 21, title: "Планы", iconColor: 0, iconEmojiId: null, topMessageId: 90, lastDate: 0,
    readInboxMaxId: 89, readOutboxMaxId: 0, unread: 1, pinned: false, closed: false, hidden: false, preview: "",
  } : null;
  const kind = context === "local" || context === "channel" ? "channel" : context === "user" ? "user" : "group";
  const topicId = topic?.id ?? (context === "forum" ? 21 : null);
  const rows = Array.from({ length: 40 }, (_, i) => makeMessage(90 - i, { peerId, topicId }));
  stubCommand("cached_history", rows);
  stubCommand(topic ? "forum_topic_history" : "history", { messages: rows, nextBeforeId: null, serverHeadId: 90 });
  const receipt = topic ? "forum_topic_mark_read" : context === "local" ? "mark_local_channel_read" : "mark_read";
  stubCommand(receipt, context === "local" ? true : undefined);
  const onjumped = vi.fn();
  const onlocalchannelchange = vi.fn();
  const view = render(Chat, { props: {
    dialog: makeDialog({ id: peerId, kind, lastId: 90, unread: 1, localSubscriptionId: context === "local" ? "" : undefined }),
    slot: "111", now: 1_700_000_000, onlocalchannelchange,
    forumTopic: topic, localChannel: context === "local", jumpTo: messageJump("111", peerId, target, topic?.id),
    onjumped, onread: vi.fn(), onforward: vi.fn(), onsent: vi.fn(), onopenchat: vi.fn(), ondraft: vi.fn(), oninfo: vi.fn(),
  } });
  const scroller = view.container.querySelector<HTMLElement>(".messages")!;
  // The last unread fits in the initial viewport. Centre the older target far above it.
  let top = 0;
  Object.defineProperties(scroller, {
    scrollTop: { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, 1200)); } },
    clientHeight: { value: 400 }, scrollHeight: { value: 1600 },
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    scroller.scrollTop = this.dataset.key === "90" ? 1200 : 500;
  });
  return { view, onjumped, onlocalchannelchange, scroller, receipt, peerId, topicId };
}

function expectNoReads() {
  for (const command of ["mark_read", "forum_topic_mark_read", "mark_local_channel_read"]) {
    expect(callsOf(command), command).toHaveLength(0);
  }
}

it.each(contexts)("keeps %s unread until returning to the tail after an older jump", async context => {
  const { view, onjumped, scroller, receipt, peerId, topicId } = open(context, 23);
  const topic = context === "topic";
  const around = topic ? deferredInvoke("forum_topic_history", { callIndex: 1 }) : deferredInvoke("messages_around");
  await settle(18);
  expect(scroller.scrollTop).toBe(1200);
  expect(view.component.isViewingLatest()).toBe(false);
  expectNoReads();
  const messages = [makeMessage(23, { peerId, topicId })];
  around.resolve(topic ? { messages, nextBeforeId: null } : messages);
  await settle(18);
  expect(onjumped).toHaveBeenCalledTimes(1);
  await view.rerender({ jumpTo: null });
  expect(scroller.scrollTop).toBe(500);
  expectNoReads();
  scroller.scrollTop = 1200;
  scroller.dispatchEvent(new Event("scroll"));
  vi.advanceTimersToNextFrame();
  await settle();
  expect(callsOf(receipt)).toHaveLength(1);
  if (topic) expect(callsOf(receipt)[0].args[0]).toMatchObject({ peerId, topicId, maxId: 90 });
  if (topic || context === "local") expect(callsOf("mark_read")).toHaveLength(0);
});

it.each(contexts)("still reads the visible tail on an ordinary %s open", async context => {
  const { view, receipt } = open(context, null);
  await settle(18);
  expect(view.component.isViewingLatest()).toBe(true);
  expect(callsOf(receipt)).toHaveLength(1);
});

it("allows a new local subscription to read the same tail after a legacy read was rejected", async () => {
  const { view, receipt, peerId, onlocalchannelchange } = open("local", null);
  const old = deferredInvoke(receipt);
  await settle(18);
  expect(callsOf(receipt)[0].args[0]).toEqual({ peerId, slot: "111", subscriptionId: "", maxId: 90 });
  const preview = makeDialog({ id: peerId, kind: "channel", lastId: 90, unread: 1 });
  await view.rerender({ dialog: preview });
  old.resolve(false);
  await settle();
  expect(onlocalchannelchange).not.toHaveBeenCalled();
  expect(callsOf(receipt)).toHaveLength(1);
  await view.rerender({ dialog: { ...preview, localSubscriptionId: "new" } });
  await settle();
  expect(callsOf(receipt)[1].args[0]).toEqual({ peerId, slot: "111", subscriptionId: "new", maxId: 90 });
  expect(onlocalchannelchange).toHaveBeenCalledOnce();
});

it("rechecks the visible tail once Main consumes a jump to the latest message", async () => {
  const { view, onjumped } = open("user", 90);
  await settle(18);
  expect(onjumped).toHaveBeenCalledTimes(1);
  expectNoReads();
  await view.rerender({ jumpTo: null });
  await settle();
  expect(callsOf("mark_read")).toHaveLength(1);
});

it("does not let an arrival cancel a pending jump or mark the new message read", async () => {
  const { view, scroller } = open("user", 23);
  const around = deferredInvoke("messages_around");
  await settle(18);
  vi.advanceTimersByTime(260);
  await settle();
  expect(view.container.querySelector('.reveal-state[role="status"]')).not.toBeNull();
  view.component.receive({ type: "message", message: makeMessage(91), peer: makePeer() });
  await settle();
  expectNoReads();
  expect(view.container.querySelector('.reveal-state[role="status"]')).not.toBeNull();
  around.resolve([makeMessage(23)]);
  await settle(18);
  await view.rerender({ jumpTo: null });
  vi.advanceTimersToNextFrame();
  await settle();
  expect(scroller.scrollTop).toBe(500);
  expectNoReads();
});

it("keeps an older target in the loaded page unread without fetching more history", async () => {
  const { view, onjumped, scroller } = open("user", 55);
  await settle(18);
  expect(onjumped).toHaveBeenCalledTimes(1);
  expect(callsOf("messages_around")).toHaveLength(0);
  await view.rerender({ jumpTo: null });
  await settle();
  expect(scroller.scrollTop).toBe(500);
  expectNoReads();
});

it("does not acknowledge the temporary tail until the failed jump is dismissed", async () => {
  const { view, onjumped } = open("user", 23);
  const around = deferredInvoke("messages_around");
  await settle(18);
  around.reject({ code: "CHANNEL_PRIVATE", message: "denied" });
  await settle();
  expect(onjumped).toHaveBeenCalledTimes(1);
  await view.rerender({ jumpTo: null });
  await settle();
  expectNoReads();
  view.container.querySelector<HTMLButtonElement>('.reveal-state[role="alert"] .pin-x')!.click();
  await settle();
  expect(callsOf("mark_read")).toHaveLength(1);
});
