import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { activateAccount, type Message } from "../../lib/ipc";
import { acceptBlockedPeers } from "../../lib/moderation.svelte";
import { settings } from "../../lib/settings.svelte";
import { mountChat, settle, type MountChatOptions } from "../../lib/test-setup/chat";
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

const offline = { code: "NETWORK", message: "offline" };
const highlighted = () => document.querySelector(".message.flash")?.getAttribute("data-key");
const missing = () => {
  expect(highlighted()).toBeUndefined();
  expect(document.querySelector('.message[data-key="23"]')).toBeNull();
  expect(document.querySelector('.reveal-state[role="alert"]')).not.toBeNull();
};

function openChat(options: MountChatOptions = {}, error: unknown = offline) {
  const peerId = options.dialog?.id ?? 7;
  const head = makeMessage(90, { peerId, senderId: 77 });
  stubCommand("history", { messages: [head], nextBeforeId: null, serverHeadId: 90 });
  stubCommand("messages_around", () => { throw error; });
  const mounted = mountChat({ cached: [], jumpTo: 23, appSettings: makeSettings(), ...options });
  Object.defineProperty(document.querySelector(".messages")!, "scrollTop", { value: 500, writable: true });
  return mounted;
}

it.each(["user", "group", "channel"] as const)("jumps to just the exact cached %s message when offline", async (kind) => {
  const peerId = kind === "user" ? 7 : kind === "group" ? -11 : -1000000000055;
  stubCommand("cached_history", [makeMessage(23, { peerId }), makeMessage(22, { peerId })]);
  const mounted = openChat({ dialog: { id: peerId, kind }, appSettings: null });
  await settle(24);
  expect(callsOf("cached_history")[1]?.args[0]).toEqual({ slot: "111", peerId, beforeId: 24, limit: 1, topicId: null });
  expect(highlighted()).toBe("23");
  expect(document.querySelector('.message[data-key="22"]')).toBeNull();
  expect(document.querySelector('.message[data-key="90"]')).not.toBeNull();
  expect(mounted.handlers.onjumped).toHaveBeenCalledTimes(1);
});

it("opens an older cached row even when refreshing the head also fails", async () => {
  deferredInvoke("history").reject(offline);
  stubCommand("cached_history", [makeMessage(23)]);
  openChat({ cached: [makeMessage(90)] });
  await settle(24);
  expect(highlighted()).toBe("23");
  expect(document.querySelector('.message[data-key="90"]')).not.toBeNull();
  expect(callsOf("messages_around")).toHaveLength(1);
});

it("uses an unbounded cursor at Telegram's largest signed 32-bit ID", async () => {
  const max = 0x7fffffff;
  stubCommand("cached_history", [makeMessage(max, { date: 1_700_000_100 })]);
  openChat({ jumpTo: max });
  await settle(20);
  expect(callsOf("cached_history")[1]?.args[0]).toMatchObject({ beforeId: null, limit: 1 });
  expect(highlighted()).toBe(String(max));
});

it.each(["same topic", "other topic", "network error"])("keeps topic lookups on the forum endpoint (%s)", async (outcome) => {
  const peerId = -1000000000055;
  const topicId = 21;
  const head = makeMessage(90, { peerId, topicId });
  stubCommand("forum_topic_history", ([{ aroundId }]: [{ aroundId: number | null }]) => {
    if (!aroundId) return { messages: [head], nextBeforeId: null };
    if (outcome === "network error") throw offline;
    return { messages: [makeMessage(23, { peerId, topicId: outcome === "same topic" ? topicId : 22 })], nextBeforeId: null };
  });
  stubCommand("cached_history", [makeMessage(23, { peerId })]);
  openChat({ dialog: { id: peerId, kind: "group" }, forumTopic: {
    id: topicId, title: "Планы", iconColor: 0, iconEmojiId: null, topMessageId: 90, lastDate: head.date,
    readInboxMaxId: 90, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false, hidden: false, preview: "",
  } });
  await settle(22);
  expect(callsOf("messages_around")).toHaveLength(0);
  expect(callsOf("cached_history")).toHaveLength(1);
  expect(callsOf("forum_topic_history")[1]?.args[0]).toMatchObject({ peerId, topicId, aroundId: 23 });
  if (outcome === "same topic") expect(highlighted()).toBe("23");
  else missing();
});

it.each([
  ["older neighbor", makeMessage(22)], ["another chat", makeMessage(23, { peerId: 8 })],
  ["retained deletion", makeMessage(23, { deleted: true })], ["deleted timestamp", makeMessage(23, { deletedAt: 1 })],
  ["view-once message", makeMessage(23, { ephemeral: true })], ["forum topic", makeMessage(23, { topicId: 20 })],
] as const)("does not reveal a cached %s", async (_, row) => {
  stubCommand("cached_history", [row]);
  openChat();
  await settle(20);
  missing();
  expect(callsOf("history")).toHaveLength(1);
  expect(document.querySelector('.message[data-key="22"]')).toBeNull();
});

it.each(["CHANNEL_PRIVATE", "MESSAGE_ID_INVALID", "FLOOD_WAIT", "AUTH_KEY_UNREGISTERED"])("never falls back to cache for %s", async (code) => {
  stubCommand("cached_history", [makeMessage(23)]);
  openChat({}, { code, message: code });
  await settle(20);
  missing();
  expect(callsOf("cached_history")).toHaveLength(1);
});

it("does not revive a local copy after a successful empty response", async () => {
  stubCommand("cached_history", [makeMessage(23)]);
  deferredInvoke<Message[]>("messages_around").resolve([]);
  openChat();
  await settle(20);
  missing();
  expect(callsOf("cached_history")).toHaveLength(1);
});

it("skips the cache when the current channel is known to be private and inaccessible", async () => {
  const peerId = -1000000000055;
  stubCommand("channel_status", { joined: false, isPublic: false, isLocal: false, username: null, canPost: false });
  stubCommand("cached_history", [makeMessage(23, { peerId })]);
  openChat({ dialog: { id: peerId, kind: "channel" } });
  await settle(20);
  missing();
  expect(callsOf("cached_history")).toHaveLength(1);
});

it("checks the updated block list after a delayed local lookup", async () => {
  const slot = "005";
  acceptBlockedPeers(slot, { ready: true, peers: [], revision: 1 });
  openChat({ slot, appSettings: makeSettings({ hideBlockedMessages: true }) });
  const pending = deferredInvoke<Message[]>("cached_history");
  await settle(16);
  acceptBlockedPeers(slot, { ready: true, peers: [42], revision: 2 });
  pending.resolve([makeMessage(23)]);
  await settle();
  missing();
});

it.each([false, true])("discards a concurrent delete, including retained rows (keepLocally = %s)", async (keepLocally) => {
  const chat = openChat();
  const pending = deferredInvoke<Message[]>("cached_history");
  await settle(16);
  expect(callsOf("cached_history")).toHaveLength(2);
  chat.component.receive({ type: "deleted", peerId: 7, ids: [23], keepLocally });
  pending.resolve([makeMessage(23)]);
  await settle();
  missing();
});

it("discards a cached result after an account round trip", async () => {
  openChat();
  const pending = deferredInvoke<Message[]>("cached_history");
  await settle(16);
  expect(callsOf("cached_history")).toHaveLength(2);
  activateAccount("222");
  activateAccount("111");
  pending.resolve([makeMessage(23)]);
  await settle();
  expect(highlighted()).toBeUndefined();
  expect(document.querySelector('.message[data-key="23"]')).toBeNull();
});

it.each(["missing list", "blocked", "blocked quote", "streamer"])("enforces visibility when offline (%s)", async (reason) => {
  const slot = reason === "missing list" ? "003" : "004";
  if (reason !== "missing list") acceptBlockedPeers(slot, { ready: true, peers: [42], revision: 1 });
  const reply = reason === "blocked quote";
  stubCommand("cached_history", [makeMessage(23, { senderId: reason === "blocked" ? 42 : 77, replyToId: reply ? 4 : null })]);
  stubCommand("quote_previews", [{ id: 4, senderId: 42, outgoing: false }]);
  openChat({ slot, appSettings: makeSettings({ hideBlockedMessages: true, hideBlockedReplies: true, streamerMode: reason === "streamer" }) });
  await settle(20);
  missing();
  if (reply) expect(callsOf("quote_previews")[0].args[0]).toMatchObject({ slot, peerId: 7, ids: [4] });
});

it("does not flash a cached message before the local text filter resolves", async () => {
  const prior = settings.adRegexCustom;
  try {
    settings.adRegexCustom = ["secret"];
    stubCommand("cached_history", [makeMessage(23, { text: "secret" })]);
    const filter = deferredInvoke("filter_match_batch");
    openChat();
    await settle(20);
    expect(document.querySelector('.message[data-key="23"]')).toBeNull();
    filter.resolve({ matches: [{ index: 0, matched: true }] });
    await settle();
    missing();
  } finally {
    settings.adRegexCustom = prior;
  }
});

it("retries a cache miss against Telegram without walking backwards through the chat", async () => {
  openChat();
  await settle(20);
  missing();
  expect(callsOf("history")).toHaveLength(1);
  stubCommand("messages_around", [makeMessage(23)]);
  document.querySelector<HTMLButtonElement>(".reveal-state .link")!.click();
  await settle();
  expect(highlighted()).toBe("23");
});
