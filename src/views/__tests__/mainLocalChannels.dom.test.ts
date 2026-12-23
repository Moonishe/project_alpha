import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { settle } from "../../lib/test-setup/chat";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../../lib/test-setup/tauri";
import { settings } from "../../lib/settings.svelte";
import Main from "../Main.svelte";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };
const channel = {
  subscriptionId: "original",
  readThroughId: 234,
  peerId: -1000000000123, accessHash: 8, username: "private_publication", title: "Новости района",
  photoId: null, unreadCount: 3, lastMsgId: 234, lastDate: 1700000000, lastText: "Закрытая встреча", addedAt: 1600000000,
};
const { peerId } = channel;
const joined = makeDialog({ id: peerId - 1, kind: "channel", title: "Подписка", unread: 2, lastId: 234 });
const joinedLocal = { ...channel, peerId: joined.id, title: joined.title, unreadCount: 2, subscriptionId: "joined" };
const post = makeMessage(234, { peerId, text: channel.lastText });
const defaults = { localChannelsBarButton: settings.localChannelsBarButton, localChannelsJoinButton: settings.localChannelsJoinButton, streamerMode: settings.streamerMode };
const badge = () => document.querySelector(".local-channels-badge")?.textContent?.trim();
const button = (name: string) => document.querySelector<HTMLButtonElement>(name)!;

beforeEach(() => {
  resetTauriMock();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  settings.localChannelsBarButton = settings.localChannelsJoinButton = true;
  const dialogs = [joined];
  stubCommand("cached_dialogs", dialogs);
  stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
  stubCommand("folders", []);
  stubCommand("accounts_list", []);
  stubCommand("set_active_chat", undefined);
  stubCommand("set_unread", undefined);
  let unread = 3;
  stubCommand("list_local_channels", () => [
    { ...channel, unreadCount: unread },
    joinedLocal,
  ]);
  stubCommand("channel_status", (args: unknown[]) => ({
    joined: (args[0] as { peerId: number }).peerId === joined.id,
    canPost: false, isPublic: true, username: channel.username, isLocal: true,
  }));
  stubCommand("mark_local_channel_read", () => { unread = 0; return true; });
  stubCommand("mark_read", undefined);
  stubCommand("cached_history", []);
  stubCommand("history", (args: unknown[]) => [{ ...post, peerId: (args[0] as { peerId: number }).peerId }]);
});
afterEach(() => { cleanup(); Object.assign(settings, defaults); vi.restoreAllMocks(); });

async function openList(expectedRows = 2) {
  await settle(20);
  await fireEvent.click(button(".local-channels-btn"));
  await settle(20);
  await waitFor(() => expect(document.querySelectorAll(".row-main")).toHaveLength(expectedRows));
}

async function selectChannel(index = 0) {
  await fireEvent.click(document.querySelectorAll(".row-main")[index]);
  await settle(20);
}

it("reloads local counters after A → B → A without waiting for the old visit", async () => {
  const bob = { ...me, name: "Bob", id: 777 };
  const accounts = [me, bob].map((user) => ({ ...user, slot: String(user.id), userId: user.id, unread: 0, online: true }));
  const startup = deferredInvoke("accounts_list");
  const old = deferredInvoke("list_local_channels");
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  await settle(20);
  expect(callsOf("list_local_channels")).toHaveLength(1);
  stubCommand("accounts_list", accounts);
  stubCommand("accounts_switch", (args: unknown[]) => ({
    stage: "ready", me: (args[0] as { slot: string }).slot === "42" ? me : bob,
  }));
  stubCommand("list_local_channels", (args: unknown[]) => (args[0] as { slot: string }).slot === "42" ? [channel] : []);
  startup.resolve(accounts);
  await settle();
  for (const name of [bob.name, me.name]) {
    await fireEvent.click(view.getByRole("button", { name: "Меню" }));
    await settle();
    await fireEvent.click(document.querySelector('.account[title="' + name + '"] .account-switch')!);
    await settle(20);
  }
  expect(callsOf("accounts_switch")).toHaveLength(2);
  expect.soft(callsOf("list_local_channels")).toHaveLength(3);
  expect.soft(badge()).toBe("3");
  old.resolve([{ ...channel, unreadCount: 42 }]);
  await settle();
  expect(badge()).toBe("3");
});

it("opens a local channel without a user lookup and marks it only at the visible tail", async () => {
  const request = deferredInvoke("history");
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  expect.soft(badge()).toBe("3");
  await selectChannel();
  expect.soft(callsOf("peer_presence")).toHaveLength(0);
  expect.soft(document.querySelector(".peer .title")?.textContent).toBe(channel.title);
  expect.soft(callsOf("mark_local_channel_read")).toHaveLength(0);
  request.resolve([post]);
  await settle(20);
  expect.soft(callsOf("mark_local_channel_read")).toHaveLength(1);
  expect(callsOf("mark_local_channel_read")[0].args[0]).toMatchObject({ peerId, subscriptionId: channel.subscriptionId, maxId: 234 });
  expect.soft(callsOf("mark_read")).toHaveLength(0);
  expect.soft(badge()).toBeUndefined();
  expect(document.querySelector(".lc-local.active")).not.toBeNull();
});

it("keeps later posts unread while a delayed visible-tail read is being reconciled", async () => {
  const read = deferredInvoke("mark_local_channel_read");
  stubCommand("history", [{ ...post, id: 235 }]);
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  await selectChannel();
  expect(callsOf("mark_local_channel_read")[0].args[0]).toMatchObject({ maxId: 235 });
  // Partial catch-up has not advanced lastMsgId yet.
  const fresh = { ...channel, readThroughId: 236, unreadCount: 4 };
  stubCommand("list_local_channels", [fresh, joinedLocal]);
  await openList();
  expect(badge()).toBe("4");
  const reload = deferredInvoke("list_local_channels");
  read.resolve(true);
  await settle(20);
  expect(badge()).toBe("4");
  reload.resolve([{ ...fresh, unreadCount: 1 }, joinedLocal]);
  await settle(20);
  expect(badge()).toBe("1");
});

it("ignores a successful read response after the same channel was re-added", async () => {
  const read = deferredInvoke("mark_local_channel_read");
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  await selectChannel();
  expect(callsOf("mark_local_channel_read")).toHaveLength(1);
  stubCommand("list_local_channels", [{ ...channel, subscriptionId: "new", unreadCount: 7 }, joinedLocal]);
  await openList();
  expect(badge()).toBe("7");
  const count = callsOf("list_local_channels").length;
  read.resolve(true);
  await settle(20);
  expect(badge()).toBe("7");
  expect(callsOf("list_local_channels")).toHaveLength(count);
});

it("discards a closed visit and defers the next one while streamer mode is enabled", async () => {
  const request = deferredInvoke("history");
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  await selectChannel();
  await fireEvent.keyDown(window, { key: "Escape" });
  await settle();
  request.resolve([post]);
  await settle();
  expect.soft(callsOf("mark_local_channel_read")).toHaveLength(0);
  settings.streamerMode = true;
  await openList();
  await selectChannel();
  expect.soft(callsOf("mark_local_channel_read")).toHaveLength(0);
  expect.soft(badge()).toBe("3");
  settings.streamerMode = false;
  await settle(20);
  expect(callsOf("mark_local_channel_read")).toHaveLength(1);
});

it("treats an already joined channel as a regular dialog, counted only once", async () => {
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  expect.soft(badge()).toBe("3");
  await selectChannel(1);
  expect.soft(callsOf("mark_local_channel_read")).toHaveLength(0);
  expect.soft(callsOf("mark_read")).toHaveLength(1);
  expect.soft(document.querySelector(".peer .title")?.textContent).toBe(joined.title);
  expect.soft(document.querySelector(".lc-join")).toBeNull();
  expect(badge()).toBe("3");
});

it("keeps partial or empty history unread until the actual last post is available", async () => {
  stubCommand("history", [{ ...post, id: post.id - 1 }]);
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  await selectChannel();
  expect(callsOf("mark_local_channel_read")).toHaveLength(0);
  expect(callsOf("mark_read")).toHaveLength(0);
  expect(badge()).toBe("3");
});

async function openMentionPreview() {
  const user = makeDialog({ id: 9, title: "Друг" });
  const mention = "@" + channel.username;
  stubCommand("cached_dialogs", [user]);
  stubCommand("load_dialogs", { dialogs: [user], done: true, start: 0, resync_id: 1 });
  stubCommand("list_local_channels", []);
  stubCommand("history", (args: unknown[]) => (args[0] as { peerId: number }).peerId === user.id
    ? [makeMessage(88, { peerId: user.id, text: mention, entities: [{ kind: "mention", offset: 0, length: mention.length }] })] : []);
  stubCommand("resolve_username", { id: peerId, title: channel.title, kind: "channel", photoId: null });
  stubCommand("channel_status", { joined: false, isPublic: true, isLocal: false, username: channel.username, canPost: false });
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  await settle(20);
  await fireEvent.click(view.getByText(user.title));
  await settle(20);
  await fireEvent.click(view.getByText(mention));
  await settle(20);
  expect(document.querySelector(".peer .title")?.textContent).toBe(channel.title);
}

it("keeps a public channel local after opening its mention and adding it from the preview", async () => {
  await openMentionPreview();
  stubCommand("add_local_channel", { channel: { ...channel, unreadCount: 0 }, softWarning: false });
  stubCommand("list_local_channels", [channel]);
  await fireEvent.click(button(".lc-local"));
  await settle(20);
  expect(callsOf("add_local_channel")).toHaveLength(1);
  expect(callsOf("add_local_channel")[0].args[0]).toEqual({
    slot: "42", usernameOrLink: channel.username, expectedPeerId: peerId,
  });
  expect.soft(badge()).toBe("3");
  expect(document.querySelector(".peer .title")?.textContent).toBe(channel.title);
  expect(document.querySelector(".lc-local.active")).not.toBeNull();
});

it("keeps the preview unsaved and explains a reassigned username", async () => {
  await openMentionPreview();
  const add = deferredInvoke("add_local_channel");
  await fireEvent.click(button(".lc-local"));
  add.reject({ code: "CHANNEL_USERNAME_CHANGED", message: "changed", waitSeconds: null });
  await settle(20);
  expect(document.body.textContent).toContain("Это имя теперь принадлежит другому каналу");
  expect(button(".lc-local").getAttribute("aria-pressed")).toBe("false");
  expect(button(".lc-local").disabled).toBe(false);
  expect(badge()).toBeUndefined();
});

it.each(["original", "replacement", null])("ignores a delayed add after the local list changed (subscription=%s)", async (subscriptionId) => {
  await openMentionPreview();
  const add = deferredInvoke("add_local_channel");
  await fireEvent.click(button(".lc-local"));
  expect(callsOf("add_local_channel")).toHaveLength(1);
  const fresh = { ...channel, subscriptionId: subscriptionId ?? "other", unreadCount: 7, title: "Обновлённый канал" };
  const list = [subscriptionId === null ? { ...fresh, peerId: peerId - 2 } : fresh];
  stubCommand("list_local_channels", list);
  await openList(1);
  await fireEvent.click(button(".local-modal .sheet-close-btn"));
  await settle();
  const loads = callsOf("list_local_channels").length;
  const reload = deferredInvoke("list_local_channels");
  add.resolve({ channel, softWarning: false });
  await settle(20);
  // Hold the follow-up reload so it cannot hide a transient rollback.
  expect(callsOf("list_local_channels")).toHaveLength(loads + 1);
  expect(badge()).toBe("7");
  expect(document.querySelector(".peer .title")?.textContent).toBe(subscriptionId === null ? channel.title : fresh.title);
  expect(button(".lc-local").getAttribute("aria-pressed")).toBe(String(subscriptionId !== null));
  reload.resolve(list);
  await settle(20);
  expect(badge()).toBe("7");
});

it.each([false, true])("keeps the open modal and chat in sync across an add (modal resolves last=%s)", async (modalLast) => {
  await openMentionPreview();
  const add = deferredInvoke("add_local_channel");
  await fireEvent.click(button(".lc-local"));
  const loads = callsOf("list_local_channels").length;
  const old = deferredInvoke("list_local_channels");
  await fireEvent.click(button(".local-channels-btn"));
  await waitFor(() => expect(callsOf("list_local_channels")).toHaveLength(loads + 1));
  if (!modalLast) {
    old.resolve([]);
    await settle(20);
  }
  stubCommand("list_local_channels", [channel]);
  add.resolve({ channel, softWarning: false });
  await settle(20);
  expect(badge()).toBe("3");
  expect(callsOf("list_local_channels")).toHaveLength(loads + 2);
  if (modalLast) {
    old.resolve([]);
    await settle(20);
  }
  expect(badge()).toBe("3");
  expect(document.querySelector(".local-modal .row-title")?.textContent).toBe(channel.title);
  expect(button(".lc-local").getAttribute("aria-pressed")).toBe("true");
});

it("refreshes local counters after closing a list with a removal still in flight", async () => {
  const removal = deferredInvoke("remove_local_channel");
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  expect(badge()).toBe("3");
  await fireEvent.click(button(".del-btn"));
  await fireEvent.click(button(".local-modal .sheet-close-btn"));
  await settle();
  expect(document.querySelector(".local-modal")).toBeNull();
  stubCommand("list_local_channels", []);
  removal.resolve(true);
  await settle(20);
  expect(badge()).toBeUndefined();
});

it("resets the local toggle when removing the open channel from the list", async () => {
  stubCommand("history", []);
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  await selectChannel();
  expect(document.querySelector(".lc-local.active")).not.toBeNull();
  await openList();
  stubCommand("remove_local_channel", true);
  stubCommand("list_local_channels", []);
  await fireEvent.click(button(".del-btn"));
  await settle(15);
  await fireEvent.click(button(".local-modal .sheet-close-btn"));
  await settle();
  expect(document.querySelector(".peer .title")?.textContent).toBe(channel.title);
  expect.soft(document.querySelector(".lc-local.active")).toBeNull();
  stubCommand("add_local_channel", { channel, softWarning: false });
  stubCommand("list_local_channels", [channel]);
  await fireEvent.click(button(".lc-local"));
  await settle(20);
  expect.soft(callsOf("remove_local_channel")).toHaveLength(1);
  expect.soft(callsOf("add_local_channel")).toHaveLength(1);
  expect(document.querySelector(".lc-local.active")).not.toBeNull();
  expect(badge()).toBe("3");
});

it.each([false, true])("keeps a replacement subscription visible after a delayed chat removal (removed=%s)", async (removed) => {
  stubCommand("history", []);
  const request = deferredInvoke("remove_local_channel");
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  await selectChannel();
  await fireEvent.click(button(".lc-local"));
  expect(callsOf("remove_local_channel")[0].args[0]).toEqual({ peerId, subscriptionId: channel.subscriptionId, slot: "42" });
  const fresh = { ...channel, subscriptionId: "new", unreadCount: 7 };
  stubCommand("list_local_channels", [fresh, joinedLocal]);
  await openList();
  await fireEvent.click(button(".local-modal .sheet-close-btn"));
  await settle();
  expect(badge()).toBe("7");
  const reload = deferredInvoke("list_local_channels");
  request.resolve(removed);
  await settle(20);
  expect(badge()).toBe("7");
  expect(button(".lc-local.active").disabled).toBe(false);
  reload.resolve([fresh, joinedLocal]);
  await settle(20);
  expect(badge()).toBe("7");
});

it.each([
  { subscriptionId: "replacement", isLocal: false },
  { subscriptionId: "replacement", isLocal: true },
  { subscriptionId: channel.subscriptionId, isLocal: true },
  { subscriptionId: channel.subscriptionId, isLocal: false },
])("only drops the joined subscription after confirmed cleanup ($subscriptionId, isLocal=$isLocal)", async ({ subscriptionId, isLocal }) => {
  stubCommand("history", []);
  const join = deferredInvoke("join_channel");
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  await selectChannel();
  await fireEvent.click(button(".lc-join"));
  expect(callsOf("join_channel")).toHaveLength(1);
  const updated = { ...channel, subscriptionId, title: "Обновлённый канал", unreadCount: 7 };
  stubCommand("list_local_channels", [updated]);
  await openList(1);
  expect(badge()).toBe("7");
  const reload = deferredInvoke("list_local_channels");
  join.resolve({ joined: true, isLocal, canPost: false, isPublic: true, username: channel.username });
  await settle(20);
  const kept = isLocal || subscriptionId !== channel.subscriptionId;
  expect(document.querySelector(".local-modal .row-title")?.textContent).toBe(kept ? updated.title : undefined);
  expect(document.querySelector(".local-modal .unread-badge")?.textContent).toBe(kept ? "7" : undefined);
  expect(badge()).toBeUndefined(); // Joined channels are counted in regular dialogs.
  reload.resolve(kept ? [updated] : []);
  await settle(20);
  expect(document.querySelector(".local-modal .row-title")?.textContent).toBe(kept ? updated.title : undefined);
});

it("serializes local removal and join, refreshes the badge and keeps the channel open", async () => {
  stubCommand("history", []);
  const request = deferredInvoke("remove_local_channel");
  render(Main, { props: { me, onstate: vi.fn() } });
  await openList();
  await selectChannel();
  const local = button(".lc-local");
  const join = button(".lc-join");
  local.click();
  local.click();
  join.click();
  await settle();
  expect.soft(callsOf("remove_local_channel")).toHaveLength(1);
  expect.soft(callsOf("join_channel")).toHaveLength(0);
  expect.soft(join.disabled).toBe(true);
  stubCommand("list_local_channels", []);
  request.resolve(true);
  await settle();
  expect.soft(badge()).toBeUndefined();
  expect.soft(document.querySelector(".peer .title")?.textContent).toBe(channel.title);
  expect.soft(document.querySelector(".lc-local.active")).toBeNull();
  expect.soft(join.disabled).toBe(false);
  const joinRequest = deferredInvoke("join_channel");
  join.click();
  local.click();
  await settle();
  expect.soft(callsOf("add_local_channel")).toHaveLength(0);
  expect.soft(callsOf("join_channel")).toHaveLength(1);
  joinRequest.resolve({ joined: true, canPost: false, isPublic: true, username: channel.username, isLocal: false });
  await settle();
  expect.soft(document.querySelector(".lc-join")).toBeNull();
  expect.soft(document.querySelector(".peer .title")?.textContent).toBe(channel.title);
});
