import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import { makeDialog, makeMessage, makePeer, makeSettings } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";
import { forgetMediaUrls, type AccountInfo, type UiEventEnvelope, api } from "../../lib/ipc";
import { presenceText } from "../../lib/ipc";
import * as dialogBatch from "../../lib/dialogBatch";
import * as dialogUpdates from "../../lib/dialogUpdates";
import { settings } from "../../lib/settings.svelte";
import { clearLookerSlot, getLookerEntry } from "../../lib/theLooker.svelte";
import * as sound from "../../lib/notifySound";

describe("presence timestamp semantics", () => {
  it("does not present an online expiry as an exact last-seen time", () => {
    expect(presenceText({ kind: "online", at: 1_700_000_000 }, 1_700_000_060)).toBe("был(а) недавно");
    expect(presenceText({ kind: "offline", at: 1_700_000_000 }, 1_700_000_030)).toBe("был(а) только что");
  });

  it("does not promote an expired online expiry timestamp to last seen", async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    expect(presenceText({ kind: "online", at: future }, future + 60)).toBe("был(а) недавно");
  });
});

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

it("uses an outbox confirmation in the closed chat preview without replaying stale rows", async () => {
  mountMain();
  await settle();
  const channel = eventChannel();
  const ack = (id: number, text: string, account = "42"): UiEventEnvelope => ({
    account, event: { type: "outgoingQueue", peerId: 7, topicId: null,
      messages: [makeMessage(id, { peerId: 7, outgoing: true, text })] },
  });
  emit(channel, [ack(120, "delivered offline")]);
  const preview = () => document.querySelector(".dialog")?.textContent;
  expect(preview()).toContain("delivered offline");
  emit(channel, [ack(119, "old"), ack(120, "duplicate"), ack(121, "other account", "99")]);
  expect(preview()).toContain("delivered offline");
  emit(channel, [
    { account: "42", event: { type: "deleted", peerId: null, ids: [121] } }, ack(121, "late deletion"),
  ]);
  expect(preview()).toContain("delivered offline");
  emit(channel, [
    { account: "42", event: { type: "edited", message: makeMessage(122, {
      peerId: 7, text: "new revision", outgoing: true, edited: true,
    }) } }, ack(122, "before edit"),
  ]);
  expect(preview()).toContain("new revision");
});

describe("live dialog previews", () => {
  const message = (id: number, peerId = 7, text = "received"): UiEventEnvelope => ({
    account: "42", event: { type: "message", message: makeMessage(id, { peerId, text }), peer: makePeer() },
  });
  const edit = (id: number, text: string): UiEventEnvelope => ({
    account: "42", event: { type: "edited", message: makeMessage(id, { peerId: 7, text, edited: true }) },
  });
  const remove = (ids: number[], peerId: number | null = null): UiEventEnvelope => ({
    account: "42", event: { type: "deleted", peerId, ids },
  });
  const preview = () => document.querySelector("button.dialog .preview")?.textContent?.trim();
  const unread = () => document.querySelector("button.dialog .unread")?.textContent?.trim();

  it("holds a masked chat editor without losing its draft or keyboard focus", async () => {
    const old = settings.streamerMode;
    try {
      mountMain();
      await settle();
      document.querySelector<HTMLElement>("button.dialog")!.click();
      await settle(20);
      const input = document.querySelector<HTMLTextAreaElement>("footer textarea")!;
      await fireEvent.input(input, { target: { value: "secret" } });
      input.focus();
      await fireEvent.keyDown(input, { ctrlKey: true, key: "k", code: "KeyK" });
      await settle(20);
      const link = document.querySelector<HTMLInputElement>(".chat-overlays-portal .link-modal input")!;
      expect(link).toBeTruthy();
      await fireEvent.input(link, { target: { value: "private caption" } });
      link.focus();
      const historyKey = () => window.dispatchEvent(new MouseEvent("mouseup", { button: 3, cancelable: true }));
      expect.soft(historyKey()).toBe(false);
      settings.streamerMode = true;
      await settle(20);
      const cover = document.querySelector<HTMLElement>(".masked-modal")!;
      expect.soft(cover).toBeTruthy();
      expect.soft(!!cover && document.activeElement === cover).toBe(true);
      expect.soft(document.querySelector(".layout")?.hasAttribute("inert")).toBe(true);
      await fireEvent.keyDown(window, { key: "Tab" });
      expect.soft(cover?.contains(document.activeElement)).toBe(true);
      await fireEvent.keyDown(window, { key: "Escape" });
      await settle();
      expect.soft(historyKey()).toBe(false);
      expect.soft(link.isConnected).toBe(true);
      expect.soft(settings.streamerMode).toBe(true);
      settings.streamerMode = false;
      await settle(20);
      expect.soft(document.querySelector(".masked-modal")).toBeNull();
      expect.soft(document.activeElement === link).toBe(true);
      expect.soft(document.querySelector(".layout")?.hasAttribute("inert")).toBe(false);
      expect.soft(document.querySelector<HTMLInputElement>(".link-modal input")?.value).toBe("private caption");
      expect(input.value).toBe("secret");
    } finally {
      settings.streamerMode = old;
    }
  });

  it("offers navigation without destructive actions in a masked list", async () => {
    const { closeMenu, contextMenu } = await import("../../lib/menu.svelte");
    const old = settings.streamerMode;
    try {
      mountMain();
      await settle();
      const dialog = document.querySelector<HTMLElement>("button.dialog")!;
      await fireEvent.contextMenu(dialog);
      expect(contextMenu.items.some(item => item.danger)).toBe(true);
      settings.streamerMode = true;
      await settle();
      expect(contextMenu.items).toHaveLength(0);
      await fireEvent.contextMenu(dialog);
      expect(contextMenu.items[0]?.label).toBe("Открыть");
      expect(contextMenu.items.some(item => item.danger || item.label.startsWith("Очистить"))).toBe(false);
    } finally {
      closeMenu();
      settings.streamerMode = old;
    }
  });

  it.each(["mask", "ime", "repeat"])("ignores invalid composer key events (%s)", async (kind) => {
    const old = settings.streamerMode;
    try {
      mountMain();
      await settle();
      document.querySelector<HTMLElement>("button.dialog")!.click();
      await settle(20);
      const input = document.querySelector<HTMLTextAreaElement>("footer textarea")!;
      await fireEvent.input(input, { target: { value: "secret" } });
      input.setSelectionRange(0, 6);
      settings.streamerMode = kind === "mask";
      await settle();
      const flags = { repeat: kind === "repeat", keyCode: kind === "ime" ? 229 : 0 };
      await fireEvent.keyDown(input, { ...flags, key: "b", code: "KeyB", ctrlKey: true });
      await settle();
      expect.soft(input.value).toBe("secret");
      const enter = new KeyboardEvent("keydown", { ...flags, key: "Enter", bubbles: true, cancelable: true });
      input.dispatchEvent(enter);
      await settle(20);
      if (kind === "ime") expect.soft(enter.defaultPrevented).toBe(false);
      expect.soft(callsOf("submit_outgoing")).toHaveLength(0);
      expect.soft(callsOf("send_message")).toHaveLength(0);
      expect(input.value).toBe("secret");
    } finally {
      settings.streamerMode = old;
    }
  });

  it("keeps a masked delivery unread, hides identities and restores the same draft", async () => {
    const old = settings.streamerMode;
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      settings.streamerMode = false;
      stubCommand("cached_history", [makeMessage(20)]);
      stubCommand("history", [makeMessage(20)]);
      stubCommand("mark_read", () => undefined);
      mountMain();
      await settle();
      document.querySelector<HTMLElement>("button.dialog")!.click();
      await settle(20);
      const composer = document.querySelector<HTMLTextAreaElement>("footer textarea")!;
      await fireEvent.input(composer, { target: { value: "private draft" } });
      expect(document.querySelector(".peer .title")?.textContent).toContain("Alice");
      const reads = callsOf("mark_read").length;
      settings.streamerMode = true;
      emit(eventChannel(), [message(21, 7, "private words")]);
      await settle(20);
      expect.soft(callsOf("mark_read")).toHaveLength(reads);
      expect.soft(unread()).toBe("1");
      expect.soft(document.querySelector(".dialog .body")?.textContent).not.toMatch(/Alice|private words/);
      expect.soft(document.querySelector(".peer .names")?.outerHTML).not.toContain("Alice");
      expect.soft(document.querySelector(".peer .title")?.textContent).toBe(document.querySelector(".dialog .title")?.textContent);
      expect.soft(document.querySelector(".messages")?.closest("[inert]")).toBeTruthy();
      expect.soft(composer.closest("[inert]")).toBeTruthy();
      expect.soft(document.querySelector(".avatar img, .avatar>span")).toBeNull();
      settings.streamerMode = false;
      await settle(20);
      expect(callsOf("mark_read")).toHaveLength(reads + 1);
      expect(preview()).toContain("private words");
      expect(document.querySelector(".peer .title")?.textContent).toContain("Alice");
      expect(composer.closest("[inert]")).toBeNull();
      expect(composer.value).toBe("private draft");
    } finally {
      settings.streamerMode = old;
      focus.mockRestore();
    }
  });

  it("merges legacy and later spoiler flags before dispatching keyword notifications", async () => {
    const { pluginEngine } = await import("../../lib/plugins/engine.svelte");
    const { keywordRadarEnabled, keywordRadarWords, streamerMode } = settings;
    const hooks = vi.spyOn(pluginEngine, "hasNotificationHooks", "get").mockReturnValue(true);
    const run = vi.spyOn(pluginEngine, "runNotification").mockResolvedValue({});
    const snapshot = makeSettings({
      accountPrivacy: { "42": { ...makeSettings(), spoilerChatIds: [9] } },
      spoilerChatsBySlot: { "42": [7, 9], "99": [11] },
    });
    try {
      stubCommand("get_settings", snapshot);
      mountMain();
      await settle();
      settings.keywordRadarEnabled = true;
      settings.keywordRadarWords = "private";
      settings.streamerMode = false;
      const incoming = (peerId: number): UiEventEnvelope => ({ account: "42", event: {
        type: "message", peer: makePeer(),
        message: makeMessage(peerId + 9, { text: "private notice", peerId, date: Math.floor(Date.now() / 1000) }),
      } });
      emit(eventChannel(), [incoming(7), incoming(9), incoming(11)]);
      await settle();
      expect(run.mock.calls.map(([n]) => [n.peerId, n.body])).toEqual([
        [7, "Новое сообщение"], [9, "Новое сообщение"], [11, "private notice"],
      ]);
      expect(snapshot.accountPrivacy?.["42"].spoilerChatIds).toEqual([9]);
    } finally {
      Object.assign(settings, { keywordRadarEnabled, keywordRadarWords, streamerMode });
      run.mockRestore();
      hooks.mockRestore();
    }
  });

  it.each(["active", "pending", "failed"])("suppresses private keyword notifications when streamer mode is %s", async (phase) => {
    const { pluginEngine } = await import("../../lib/plugins/engine.svelte");
    const { toastState } = await import("../../lib/notify.svelte");
    const { customNotifySound, streamerMode, keywordRadarEnabled, keywordRadarWords } = settings;
    const play = vi.spyOn(sound, "playCustomNotifySound").mockImplementation(() => {});
    const hooks = vi.spyOn(pluginEngine, "hasNotificationHooks", "get").mockReturnValue(phase !== "active");
    let respond!: () => void;
    const run = vi.spyOn(pluginEngine, "runNotification").mockImplementation(() => new Promise((resolve, reject) => {
      respond = () => phase === "failed" ? reject(new Error("offline")) : resolve({ title: "private reply" });
    }));
    try {
      mountMain();
      await settle();
      settings.customNotifySound = "chime";
      settings.keywordRadarEnabled = true;
      settings.keywordRadarWords = "private";
      settings.streamerMode = phase === "active";
      const initialToast = toastState.seq;
      const urgent: UiEventEnvelope = { account: "42", event: { type: "message", peer: makePeer(),
        message: makeMessage(751, { text: "private notice", peerId: 7, date: Math.floor(Date.now() / 1000) }) } };
      emit(eventChannel(), [urgent]);
      if (phase !== "active") {
        expect(run).toHaveBeenCalledTimes(1);
        settings.streamerMode = true;
        respond();
      }
      await settle(20);
      expect.soft(play).toHaveBeenCalledTimes(phase === "active" ? 0 : 1);
      expect.soft(toastState.seq).toBe(initialToast);
      expect(callsOf("show_local_notification")).toHaveLength(0);
      expect(unread()).toBe("1");
    } finally {
      Object.assign(settings, { customNotifySound, streamerMode, keywordRadarEnabled, keywordRadarWords });
      play.mockRestore();
      hooks.mockRestore();
      run.mockRestore();
    }
  });

  it("reserves Ctrl+Shift+P for the screen mask and applies the spoiler shortcut in the composer", async () => {
    mountMain();
    await settle();
    document.querySelector<HTMLElement>("button.dialog")!.click();
    await settle(20);
    const input = document.querySelector<HTMLTextAreaElement>("footer textarea")!;
    await fireEvent.input(input, { target: { value: "word" } });
    input.setSelectionRange(0, 4);
    await fireEvent.keyDown(input, { key: "Р", code: "KeyH", ctrlKey: true, shiftKey: true });
    await settle();
    expect(input.value).toBe("||word||");
    expect(document.documentElement.dataset.streamerMode).toBeUndefined();
  });

  it("plays a single sound per delivery across overlapping batches", async () => {
    const old = settings.customNotifySound;
    const play = vi.spyOn(sound, "playCustomNotifySound").mockImplementation(() => {});
    try {
      mountMain();
      await settle();
      settings.customNotifySound = "chime";
      const current = (id: number): UiEventEnvelope => ({
        account: "42", event: { type: "message", peer: makePeer(),
          message: makeMessage(id, { peerId: 7, date: Math.floor(Date.now() / 1000) }) },
      });
      emit(eventChannel(), [current(541), current(541), current(542)]);
      emit(eventChannel(), [current(541), current(542)]);
      expect(unread()).toBe("2");
      expect(play).toHaveBeenCalledTimes(2);
    } finally {
      settings.customNotifySound = old;
      play.mockRestore();
    }
  });

  it.each([false, true])("deduplicates a short update before its peer details arrive (muted %s)", async (muted) => {
    const previous = settings.customNotifySound;
    const play = vi.spyOn(sound, "playCustomNotifySound").mockImplementation(() => {});
    try {
      mountMain();
      await settle();
      const initialPages = callsOf("load_dialogs").length;
      settings.customNotifySound = "chime";
      const arrival = (title: string): UiEventEnvelope => ({
        account: "42", event: { type: "message", peer: makePeer({ title }), muted,
          message: makeMessage(543, { peerId: 17, date: Math.floor(Date.now() / 1000) }) },
      });
      emit(eventChannel(), [arrival(""), arrival("")]);
      emit(eventChannel(), [arrival("")]);
      await settle();
      emit(eventChannel(), [arrival("New chat"), arrival("New chat")]);
      expect(document.querySelector("button.dialog")?.textContent).toContain("New chat");
      expect(unread()).toBe("1");
      expect.soft(play).toHaveBeenCalledTimes(muted ? 0 : 1);
      expect(callsOf("load_dialogs")).toHaveLength(initialPages + 1);
    } finally {
      settings.customNotifySound = previous;
      play.mockRestore();
    }
  });

  it("keeps the next dialog's delivery when events arrive before the keyed pane switches", async () => {
    stubCommand("cached_history", []);
    stubCommand("history", []);
    stubCommand("mark_read", () => undefined);
    mountMain();
    await settle();
    const [first, second] = [...document.querySelectorAll<HTMLButtonElement>("button.dialog")];
    first.click();
    await settle(20);
    const reads = callsOf("mark_read").length;
    second.click();
    emit(eventChannel(), [message(36, 7, "old pane"), message(37, 9, "new pane"), message(37, 9, "new pane")]);
    await settle(20);
    const rendered = document.querySelectorAll(".message[data-key='37']");
    expect(rendered).toHaveLength(1);
    expect(rendered[0].textContent).toContain("new pane");
    expect(document.querySelector(".message[data-key='36']")).toBeNull();
    const readPeers = callsOf("mark_read").slice(reads).map((c) => (c.args[0] as { peerId: number }).peerId);
    expect(readPeers).not.toContain(7);
  });

  it("defers reads when the drawer opens before its DOM is attached", async () => {
    stubCommand("cached_history", [makeMessage(20)]);
    stubCommand("history", [makeMessage(20)]);
    stubCommand("mark_read", () => undefined);
    mountMain();
    await settle();
    document.querySelector<HTMLElement>("button.dialog")!.click();
    await settle(20);
    const reads = callsOf("mark_read").length;
    const menu = screen.getByRole("button", { name: "Меню" });
    menu.click();
    emit(eventChannel(), [message(21)]);
    await settle();
    expect(document.querySelector('.drawer[role="dialog"]')).toBeTruthy();
    expect(callsOf("mark_read").length).toBe(reads);
    expect(unread()).toBe("1");
    await fireEvent.keyDown(window, { key: "Escape" });
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(callsOf("mark_read").length).toBe(reads + 1);
  });

  it("counts arrivals while the focused chat is still covered by the drawer", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      stubCommand("cached_history", () => [makeMessage(20)]);
      stubCommand("history", () => [makeMessage(20)]);
      stubCommand("mark_read", () => undefined);
      mountMain();
      await settle();
      document.querySelector<HTMLElement>("button.dialog")!.click();
      await settle(20);
      expect(document.querySelector(".message[data-key]")).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
      await settle();
      expect(document.querySelector('.drawer[role="dialog"]')).toBeTruthy();
      const reads = callsOf("mark_read").length;
      emit(eventChannel(), [message(21), message(22), message(22)]);
      await settle();
      expect(unread()).toBe("2");
      expect(callsOf("mark_read").length).toBe(reads);
    } finally {
      focus.mockRestore();
    }
  });

  it("keeps the unread badge for arrivals above the bottom of a focused history", async () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const history = Array.from({ length: 60 }, (_, index) => makeMessage(index + 1));
      stubCommand("cached_history", () => history);
      stubCommand("history", () => history);
      stubCommand("mark_read", () => undefined);
      mountMain();
      await settle();
      document.querySelector<HTMLElement>("button.dialog")!.click();
      await settle(20);
      const pane = document.querySelector<HTMLElement>(".messages")!;
      await vi.advanceTimersByTimeAsync(64);
      Object.defineProperties(pane, {
        scrollHeight: { configurable: true, value: 2200 },
        clientHeight: { configurable: true, value: 500 },
        scrollTop: { configurable: true, writable: true, value: 650 },
      });
      await fireEvent.scroll(pane);
      await vi.advanceTimersByTimeAsync(40);
      await settle();
      expect(pane.scrollTop).toBe(650);
      emit(eventChannel(), [message(61), message(62)]);
      await settle();
      expect(unread()).toBe("2");
    } finally {
      focus.mockRestore();
    }
  });

  it("refreshes only the edited head and keeps its unread counter and position", async () => {
    mountMain();
    await settle();
    const channel = eventChannel();
    emit(channel, [message(100), message(101), edit(101, "accurate"), edit(100, "older")]);
    expect(preview()).toBe("accurate");
    expect(unread()).toBe("2");
    emit(channel, [message(102, 9, "latest"), edit(101, "updated again")]);
    expect(preview()).toBe("latest");
    expect(document.querySelectorAll("button.dialog .preview")[1].textContent).toContain("updated again");
  });

  it("removes a deleted preview immediately and restores just its live predecessor from SQLite", async () => {
    mountMain();
    await settle();
    const channel = eventChannel();
    const previous = deferredInvoke<ReturnType<typeof makeDialog>[]>("cached_dialogs");
    emit(channel, [message(122, 7, "sensitive"), remove([121]), remove([122, 122]), edit(122, "late")]);
    expect(preview()).not.toContain("sensitive");
    expect(preview()).not.toContain("late");
    expect(callsOf("cached_dialogs").slice(1).map((x) => x.args[0])).toEqual([{ slot: "42", peerIds: [7] }]);
    previous.resolve([makeDialog({ id: 7, lastText: "previous", lastId: 119, lastDate: 1600000000 })]);
    await settle();
    expect(preview()).toBe("previous");
    expect(unread()).toBeUndefined();
    expect(callsOf("load_dialogs")).toHaveLength(1);
  });

  it("moves a restored preview below more recent dialogs", async () => {
    mountMain();
    await settle();
    const previous = deferredInvoke<ReturnType<typeof makeDialog>[]>("cached_dialogs");
    emit(eventChannel(), [message(120, 9, "newer"), message(122), remove([122], 7)]);
    previous.resolve([makeDialog({ id: 7, lastId: 119, lastText: "older", lastDate: 1700000119 })]);
    await settle();
    expect(Array.from(document.querySelectorAll("button.dialog .preview"), e => e.textContent?.trim()))
      .toEqual(["newer", "older"]);
  });

  it.each(["cache", "network"])("keeps a read receipt before the first %s row arrives", async (source) => {
    const cache = deferredInvoke<ReturnType<typeof makeDialog>[]>("cached_dialogs");
    const page = deferredInvoke("load_dialogs");
    mountMain();
    if (source === "network") cache.resolve([]);
    await settle();
    emit(eventChannel(), [remove([122], 7),
      { account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 0 } }]);
    const dialogs = [makeDialog({ id: 7, title: "Alice", lastId: 122, lastText: "removed", unread: 1, unreadMark: true })];
    if (source === "cache") cache.resolve(dialogs);
    else page.resolve({ dialogs, done: true, start: 0, resync_id: 1 });
    await settle();
    expect(document.querySelector("button.dialog")?.textContent).toContain("Alice");
    expect(preview()).not.toContain("removed");
    expect(unread()).toBeUndefined();
    if (source === "cache") {
      page.resolve({ dialogs, done: true, start: 0, resync_id: 1 });
      await settle();
      expect(preview()).not.toContain("removed");
      expect(unread()).toBeUndefined();
    }
  });

  it("applies the latest pending read only once, before counting a new arrival", async () => {
    const cache = deferredInvoke("cached_dialogs");
    const page = deferredInvoke("load_dialogs");
    mountMain();
    await settle();
    const channel = eventChannel();
    emit(channel, [
      { account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 0 } },
      { account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 2 } },
      { account: "99", event: { type: "readInbox", peerId: 7, stillUnread: 8 } },
      message(123, 7, "latest"),
    ]);
    cache.resolve([]);
    await settle();
    expect(unread()).toBe("3");
    emit(channel, [{ account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 1 } }]);
    page.resolve({ dialogs: [makeDialog({ id: 7, unread: 9, lastId: 122 })], done: true, start: 0, resync_id: 1 });
    await settle();
    expect(preview()).toBe("latest");
    expect(unread()).toBe("1");
  });

  it("restarts a resync when the page can no longer retain every deletion", async () => {
    mountMain();
    await settle();
    const channel = eventChannel();
    const page = deferredInvoke("load_dialogs");
    emit(channel, [{ account: "42", event: { type: "resyncRequired" } }]);
    const retry = deferredInvoke("load_dialogs");
    emit(channel, [remove([122], 7), remove(Array.from({ length: 5000 }, (_, i) => i + 200), 9)]);
    page.resolve({ dialogs: [makeDialog({ lastId: 122, lastText: "removed" })], done: true, start: 0, resync_id: 2 });
    await settle();
    expect(preview()).not.toContain("removed");
    expect(callsOf("load_dialogs")).toHaveLength(3);
    retry.resolve({ dialogs: [makeDialog({ lastId: 124, lastText: "fresh" })], done: true, start: 0, resync_id: 3 });
    await settle();
    expect(preview()).toBe("fresh");
  });

  it.each(["before", "during"])("does not resurrect a head received %s a delayed page after tombstone eviction", async (arrival) => {
    mountMain();
    await settle();
    const channel = eventChannel();
    emit(channel, arrival === "before" ? [message(122)] : [message(119, 7, "previous"),
      { account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 0 } }]);
    const page = deferredInvoke("load_dialogs");
    emit(channel, [{ account: "42", event: { type: "resyncRequired" } }]);
    if (arrival === "during") emit(channel, [message(122)]);
    const previous = deferredInvoke<ReturnType<typeof makeDialog>[]>("cached_dialogs");
    emit(channel, [remove([122], 7), remove(Array.from({ length: 501 }, (_, i) => i + 200), 9)]);
    previous.resolve([makeDialog({ id: 7, lastId: 119, lastText: "previous", lastDate: 1700000119 })]);
    await settle();
    expect(preview()).toBe("previous");
    page.resolve({ dialogs: [makeDialog({ id: 7, lastId: 122, lastText: "removed", lastDate: 1700000122, unread: 1 })],
      done: true, start: 0, resync_id: 2 });
    await settle();
    expect(preview()).toBe("previous");
    expect(unread()).toBeUndefined();
  });

  it.each([null, 7])("refreshes a predecessor deleted during the cache lookup (peer %s)", async (peerId) => {
    mountMain();
    await settle();
    const channel = eventChannel();
    const first = deferredInvoke<ReturnType<typeof makeDialog>[]>("cached_dialogs");
    emit(channel, [message(122), remove([122], 7)]);
    const second = deferredInvoke<ReturnType<typeof makeDialog>[]>("cached_dialogs");
    emit(channel, [remove([121], peerId)]);
    first.resolve([makeDialog({ id: 7, lastId: 121, lastText: "also deleted" })]);
    await settle();
    expect(preview()).not.toContain("also deleted");
    expect(callsOf("cached_dialogs")).toHaveLength(3);
    second.resolve([makeDialog({ id: 7, lastId: 119, lastText: "new predecessor", lastDate: 1700000119 })]);
    await settle();
    expect(preview()).toBe("new predecessor");
  });

  it("reconciles the unread count even after deleting the only message", async () => {
    mountMain();
    await settle();
    const previous = deferredInvoke<ReturnType<typeof makeDialog>[]>("cached_dialogs");
    emit(eventChannel(), [message(122), remove([122], 7)]);
    previous.resolve([makeDialog({ id: 7, unread: 0 })]);
    await settle();
    expect(unread()).toBeUndefined();
  });

  it("keeps a read receipt delivered after deleting the head", async () => {
    mountMain();
    await settle();
    const previous = deferredInvoke<ReturnType<typeof makeDialog>[]>("cached_dialogs");
    emit(eventChannel(), [message(121), message(122), remove([122], 7),
      { account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 0 } }]);
    previous.resolve([makeDialog({ id: 7, lastId: 121, lastText: "older", unread: 1 })]);
    await settle();
    expect(unread()).toBeUndefined();
    expect(preview()).toBe("older");
  });

  it("never restores a deleted preview over a new arrival or a channel using the same id", async () => {
    mountMain();
    await settle();
    const channel = eventChannel();
    const group = -1000000000050;
    const previous = deferredInvoke<ReturnType<typeof makeDialog>[]>("cached_dialogs");
    emit(channel, [message(122, group, "channel"), message(122, 7, "deleted"), remove([122])]);
    expect(callsOf("cached_dialogs").at(-1)?.args[0]).toEqual({ slot: "42", peerIds: [7] });
    emit(channel, [message(124, 7, "newest")]);
    previous.resolve([makeDialog({ id: 7, lastText: "previous", lastId: 120 })]);
    await settle();
    expect(preview()).toBe("newest");
    expect(document.body.textContent).toContain("channel");
  });

  it("keeps an edit and a read receipt while a stale resync page is in flight", async () => {
    mountMain();
    await settle();
    const channel = eventChannel();
    emit(channel, [message(90)]);
    const response = deferredInvoke("load_dialogs");
    emit(channel, [{ account: "42", event: { type: "resyncRequired" } }]);
    emit(channel, [edit(90, "live edit"), { account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 0 } }]);
    response.resolve({ dialogs: [makeDialog({ id: 7, lastId: 90, lastText: "stale", unread: 1, lastDate: 1700000090 })],
      done: true, start: 0, resync_id: 2 });
    await settle();
    expect(preview()).toBe("live edit");
    expect(unread()).toBeUndefined();
  });

  it.each([true, false])("archives a new dialog once with mute event first = %s", async (first) => {
    const { settings } = await import("../../lib/settings.svelte");
    const old = { autoArchiveEnabled: settings.autoArchiveEnabled, autoArchiveMuted: settings.autoArchiveMuted,
      autoArchiveInactive: settings.autoArchiveInactive, autoArchiveSkipUnread: settings.autoArchiveSkipUnread };
    try {
      Object.assign(settings, { autoArchiveEnabled: true, autoArchiveMuted: true,
        autoArchiveInactive: false, autoArchiveSkipUnread: false });
      stubCommand("archive_dialog", undefined);
      mountMain();
      await settle();
      const mute: UiEventEnvelope = { account: "42", event: { type: "dialogMuted", peerId: 17, muted: true } };
      const messages = [message(130, 17), message(131, 17), message(132, 17)];
      emit(eventChannel(), first ? [mute, ...messages] : [...messages, mute]);
      await settle();
      expect(callsOf("archive_dialog").map((x) => x.args[0])).toEqual([{ slot: "42", peerId: 17, archived: true }]);
    } finally { Object.assign(settings, old); }
  });
});

describe("Main presence events", () => {
  it("keeps the tray and archive current across presence-only and mixed batches", async () => {
    mountMain();
    await settle();
    const channel = eventChannel();
    const online = { type: "presence", peerId: 7, presence: { kind: "online", at: 500 } } as const;
    const offline = { ...online, presence: { kind: "offline", at: 510 } } as const;
    const send = (...events: UiEventEnvelope["event"][]) => emit(channel, events.map(event => ({ account: "42", event })));
    const unread = () => callsOf("set_unread").at(-1)?.args[0];
    send(online, { type: "readInbox", peerId: 7, stillUnread: 3 });
    await settle();
    expect(unread()).toEqual({ unread: 3, expectedSlot: "42" });
    send(offline);
    send({ type: "dialogArchived", peerId: 7, archived: true }, online);
    await settle();
    expect(unread()).toEqual({ unread: 0, expectedSlot: "42" });
    expect(document.querySelector('[aria-label="Архив (1)"]')).not.toBeNull();
    send(offline);
    send({ type: "dialogArchived", peerId: 7, archived: false });
    await settle();
    expect(unread()).toEqual({ unread: 3, expectedSlot: "42" });
    expect(document.querySelector('[aria-label="Архив (1)"]')).toBeNull();
  });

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

it("keeps a repeated DM observation separate from hidden presence after typing expires", async () => {
  const enabled = settings.theLookerEnabled;
  try {
    settings.theLookerEnabled = true;
    clearLookerSlot("42");
    stubCommand("peer_presence", () => ({ kind: "hidden", at: 0 }));
    mountMain();
    await settle(20);
    document.querySelector<HTMLElement>("button.dialog")!.click();
    await settle(20);
    const channel = eventChannel();
    const typing: UiEventEnvelope = { account: "42", event: { type: "typing", peerId: 7, userId: 7, action: "typing" } };
    emit(channel, [typing]);
    vi.advanceTimersByTime(4500);
    emit(channel, [typing]);
    const last = Date.now();
    await settle();
    expect(getLookerEntry("42", 7)).toMatchObject({ direct: true, action: "typing", at: last });
    vi.advanceTimersByTime(6100);
    await settle();
    expect(document.querySelector(".chat header .status")?.textContent).toContain("был(а) давно");
    expect(document.querySelector(".chat header .status.online")).toBeNull();
    expect(document.querySelector(".chat header .looker-pill")?.textContent).toMatch(/Действие в этом чате · \d{2}:\d{2}/);
    expect(document.querySelector(".chat header .approx-time")).toBeNull();
  } finally {
    settings.theLookerEnabled = enabled;
    clearLookerSlot("42");
  }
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
    const summarySpy = vi.spyOn(dialogUpdates, "summarizeDialogs");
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
      expect(summarySpy).not.toHaveBeenCalled();

      emit(channel, [{ account: "42", event: { type: "presence", peerId: 7, presence: { kind: "offline", at } } }]);
      expect(patchSpy).toHaveBeenCalledTimes(1);
      expect(summarySpy).not.toHaveBeenCalled();
      patchSpy.mockClear();

      // Mutating event: changing unread triggers a single copy + dialogs reference update.
      emit(channel, [{ account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 0 } }]);
      expect(patchSpy).toHaveBeenCalledTimes(1);
      expect(summarySpy).toHaveBeenCalledTimes(1);
    } finally {
      patchSpy.mockRestore();
      liftSpy.mockRestore();
      summarySpy.mockRestore();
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
      makeDialog({ id: 2000 + i, title: `Chat ${251 + i}`, unread: i === 0 ? 1 : i === 1 ? 3 : 0, lastId: 122 }),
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

      emit(eventChannel(), [
        { account: "42", event: { type: "deleted", peerId: 2000, ids: [122] } },
        { account: "42", event: { type: "readInbox", peerId: 2000, stillUnread: 0 } },
      ]);
      const viewport = document.querySelector<HTMLElement>(".list .viewport") ?? document.querySelector<HTMLElement>(".viewport");
      expect(viewport).not.toBeNull();
      // A resize should fill the viewport even before the next animation frame.
      Object.defineProperty(viewport!, "clientHeight", { value: 0, configurable: true });
      for (const cb of roCallbacks) {
        cb([{ target: viewport! } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
      flushSync();
      expect(viewport!.querySelectorAll("button.dialog")).toHaveLength(4);
      Object.defineProperty(viewport!, "clientHeight", { value: 600, configurable: true });
      Object.defineProperty(viewport!, "scrollTop", { value: 15000, configurable: true });
      for (const cb of roCallbacks) {
        cb([{ target: viewport! } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
      flushSync();
      expect(viewport!.querySelectorAll("button.dialog").length).toBeGreaterThan(4);
      viewport!.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(150);
      await settle();

      const cachedCalls = callsOf("cached_dialogs").map(
        (c) => (c.args[0] as { offset?: number; limit?: number }) ?? {},
      );
      expect(cachedCalls[0]).toMatchObject({ offset: 0, limit: 250 });
      expect(cachedCalls.some((c) => c.offset === 250 && c.limit === 250)).toBe(true);
      expect(callsOf("set_unread").at(-1)?.args[0]).toEqual({ unread: 3, expectedSlot: "42" });
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the first message while an unrelated chat floods the pre-mount queue", async () => {
    stubCommand("cached_history", () => []);
    stubCommand("history", () => []);
    mountMain();
    await settle();
    const channel = eventChannel();
    document.querySelector<HTMLElement>(".dialog")!.click();
    flushSync();
    emit(channel, [{
      account: "42",
      event: {
        type: "message",
        message: makeMessage(123, { peerId: 7, text: "early-before-burst" }),
        peer: makePeer({ title: "Alice" }),
      },
    }]);
    emit(channel, Array.from({ length: 501 }, (_, id): UiEventEnvelope => ({
      account: "42", event: { type: "reactions", peerId: 9, id, reactions: [] },
    })));
    await settle(16);
    expect(document.querySelector(".message[data-key]")?.textContent).toContain("early-before-burst");
  });

  it("buffers UiEvents arriving before lazy Chat mounts and replays them in order", async () => {
    stubCommand("cached_history", () => []);
    stubCommand("history", () => []);
    const view = mountMain();
    try {
      await settle();
      const channel = eventChannel();
      const aliceRow = document.querySelector<HTMLElement>(".dialog")!;
      aliceRow.click();
      flushSync();

      // Emit two live messages immediately on the same tick before lazy Chat resolves/mounts.
      emit(channel, [
        {
          account: "42",
          event: {
            type: "message",
            message: makeMessage(101, { peerId: 7, text: "early-first" }),
            peer: makePeer({ title: "Alice" }),
          },
        },
        {
          account: "42",
          event: {
            type: "message",
            message: makeMessage(102, { peerId: 7, text: "early-second" }),
            peer: makePeer({ title: "Alice" }),
          },
        },
      ]);

      await settle(16);
      const rendered = Array.from(document.querySelectorAll<HTMLElement>(".message[data-key]")).map(
        (el) => el.textContent ?? "",
      );
      const i1 = rendered.findIndex((t) => t.includes("early-first"));
      const i2 = rendered.findIndex((t) => t.includes("early-second"));
      expect(i1).toBeGreaterThanOrEqual(0);
      expect(i2).toBeGreaterThan(i1);
    } finally {
      view.unmount();
    }
  });
});
