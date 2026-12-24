import { fromStore, writable } from "svelte/store";
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import type { Dialog, Folder, FoundMessage, PeerStoryGroup, SearchGlobalPage, TypingState } from "../lib/ipc";
import { formatShortDate, formatTime, setShowSeconds } from "../lib/ipc";
import { chatOrderKey } from "../lib/chatOrder";
import { prepareStories } from "../lib/dialogStories";
import { folderOrderKey } from "../lib/folderOrder";
import { settings } from "../lib/settings.svelte";
import { closeMenu, contextMenu } from "../lib/menu.svelte";
import { acceptBlockedPeers } from "../lib/moderation.svelte";
import { makeDialog, makeMessage, makePeer, makeSettings } from "../lib/test-setup/fixtures";
import { callsOf, deferredInvoke } from "../lib/test-setup/tauri";
import DialogList from "./DialogList.svelte";

const globalPage = (messages: FoundMessage[], nextCursor: string | null = null, hasMore = false): SearchGlobalPage => ({ messages, nextCursor, hasMore });

function makeFolder(id: number): Folder {
  return {
    id,
    title: `Folder ${id}`,
    emoticon: null,
    contacts: true,
    nonContacts: true,
    groups: true,
    channels: true,
    bots: true,
    excludeMuted: false,
    excludeRead: false,
    excludeArchived: false,
    include: [],
    pinnedPeers: [],
    exclude: [],
  };
}

function mountList(
  options: {
    compact?: boolean;
    privacy?: ReturnType<typeof makeSettings>;
    slot?: string;
    folders?: Folder[];
    dialogs?: Dialog[];
    onmanagefolders?: () => void;
    onopensettings?: () => void;
    oneditfolder?: (id: number) => void;
    onreorderfolders?: (order: number[]) => void;
    onvisiblechange?: (rows: Dialog[]) => void;
    unlimitedPins?: boolean;
    now?: number;
    showArchive?: boolean;
    stories?: PeerStoryGroup[];
    onopenstory?: (peerId: number, scope?: "main" | "archive") => void;
    drafts?: Record<number, string>;
    typing?: TypingState;
  } = {},
) {
  const target = document.createElement("div");
  document.body.append(target);
  const onopen = vi.fn();
  const onopenmessage = vi.fn();
  const rows = fromStore(writable(options.dialogs ?? []));
  const component = mount(DialogList, {
    target,
    props: {
      get dialogs() { return rows.current; },
      privacy: options.privacy,
      activeId: null,
      now: options.now ?? 1_700_000_000,
      loading: false,
      error: "",
      online: true,
      showArchive: options.showArchive ?? false,
      stories: options.stories ?? [],
      onopenstory: options.onopenstory,
      drafts: options.drafts ?? {},
      typing: options.typing ?? {},
      onopen,
      onend: vi.fn(),
      onmenu: vi.fn(),
      onmarkread: vi.fn(),
      oninfo: vi.fn(),
      onpin: vi.fn(),
      onunread: vi.fn(),
      onarchive: vi.fn(),
      onmute: vi.fn(),
      onopenmessage,
      onclear: vi.fn(),
      ondelete: vi.fn(),
      onmanagefolders: options.onmanagefolders,
      onopensettings: options.onopensettings,
      oneditfolder: options.oneditfolder,
      onreorderfolders: options.onreorderfolders,
      onvisiblechange: options.onvisiblechange,
      unlimitedPins: options.unlimitedPins ?? false,
      compact: options.compact ?? false,
      slot: options.slot,
      folders: options.folders ?? [],
    },
  });
  flushSync();
  return { target, rows, onopen, onopenmessage, unmount: () => unmount(component) };
}

async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function search(target: HTMLElement, value: string): void {
  const input = target.querySelector<HTMLInputElement>("input.search");
  if (!input) throw new Error("search input is not rendered");
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

function buttonNamed(target: HTMLElement, name: string): HTMLButtonElement {
  const button = [...target.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name,
  );
  if (!button) throw new Error(`button ${name} is not rendered`);
  return button as HTMLButtonElement;
}

/** Tabs carry a badge, so an exact-text lookup would miss: match the prefix. */
function tabNamed(target: HTMLElement, name: string): HTMLButtonElement {
  const tab = [...target.querySelectorAll<HTMLButtonElement>("button.tab")].find((candidate) =>
    candidate.textContent?.trim().startsWith(name),
  );
  if (!tab) throw new Error(`tab ${name} is not rendered`);
  return tab;
}

beforeEach(() => {
  localStorage.clear();
});

describe("DialogList unread reaction indicator", () => {
  it.each([false, true])("places one visible marker beside the unread count (compact: %s)", async (compact) => {
    const view = mountList({
      compact,
      dialogs: [
        makeDialog({ id: 7, unread: 4, unreadReactions: 2 }),
        makeDialog({ id: 9, unread: 1, unreadReactions: 0 }),
      ],
    });
    await settle();

    const row = view.target.querySelector('[data-dialog-id="7"]');
    const badges = row?.querySelectorAll('[role="img"][aria-label="Новые реакции"]');
    expect(badges).toHaveLength(1);
    expect(badges?.[0].closest(compact ? ".ava" : ".bottom")).not.toBeNull();
    expect(row?.querySelector(compact ? ".ava .unread" : ".bottom .unread")?.textContent?.trim()).toBe("4");
    expect(view.target.querySelector('[data-dialog-id="9"] [aria-label="Новые реакции"]')).toBeNull();
    view.unmount();
  });
});

function pressKey(target: Element, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

describe("DialogList search keyboard", () => {
  it("moves through the results, returns to the query, and opens once on Enter", () => {
    const view = mountList({ dialogs: [
      makeDialog({ id: 7, title: "Alpha" }), makeDialog({ id: 8, title: "Alpine" }),
    ] });
    try {
      const input = view.target.querySelector<HTMLInputElement>("input.search")!;
      input.focus();
      search(view.target, "al");
      pressKey(input, "Enter", { isComposing: true });
      pressKey(input, "Enter", { repeat: true });
      pressKey(input, "ArrowDown", { altKey: true });
      expect(document.activeElement).toBe(input);
      expect(view.onopen).not.toHaveBeenCalled();
      expect(pressKey(input, "ArrowDown").defaultPrevented).toBe(true);
      expect((document.activeElement as HTMLElement).dataset.dialogId).toBe("7");
      pressKey(document.activeElement!, "ArrowDown");
      expect((document.activeElement as HTMLElement).dataset.dialogId).toBe("8");
      pressKey(document.activeElement!, "ArrowUp");
      pressKey(document.activeElement!, "ArrowUp");
      expect(document.activeElement).toBe(input);
      pressKey(input, "Enter");
      expect(view.onopen).toHaveBeenCalledTimes(1);
      expect(view.onopen).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }));
    } finally { view.unmount(); }
  });

  it("opens a global message with Enter when it is the only match", async () => {
    vi.useFakeTimers();
    const messages = deferredInvoke<SearchGlobalPage>("search_global");
    const hit = { message: makeMessage(80), peer: makePeer() };
    const view = mountList();
    try {
      search(view.target, "test");
      await vi.advanceTimersByTimeAsync(450);
      messages.resolve(globalPage([hit]));
      await settle();
      const input = view.target.querySelector<HTMLInputElement>("input.search")!;
      input.focus();
      pressKey(input, "Enter");
      expect(view.onopenmessage).toHaveBeenCalledWith(hit);
    } finally { view.unmount(); }
  });

  it.each([0, 1])("makes folder management available in the compact rail with %i folders", (count) => {
    const onmanagefolders = vi.fn();
    const view = mountList({ compact: true, folders: count ? [makeFolder(12)] : [], onmanagefolders });
    try {
      const folderButton = view.target.querySelector<HTMLButtonElement>(".folder-menu-btn");
      expect(folderButton).not.toBeNull();
      folderButton!.click();
      contextMenu.items.find(item => item.label === "Управление папками")?.action();
      expect(onmanagefolders).toHaveBeenCalledTimes(1);
    } finally { closeMenu(); view.unmount(); }
  });

  it("D7: renders a visible compact-mode folder settings button and omits the collapsed side rail settings button", () => {
    const onmanagefolders = vi.fn();
    const onopensettings = vi.fn();
    const view = mountList({ compact: true, folders: [makeFolder(12)], onmanagefolders, onopensettings });
    try {
      expect(view.target.querySelector(".side-rail.collapsed .side-settings-btn")).toBeNull();
      expect(view.target.querySelector(".folders-wrap.side .folders-manage-btn")).toBeNull();
      const buttons = [...view.target.querySelectorAll<HTMLButtonElement>('button[aria-label="Настроить папки"]')];
      expect(buttons).toHaveLength(1);
      expect(buttons[0].classList.contains("compact-manage-btn")).toBe(true);
      buttons[0].click();
      expect(onmanagefolders).toHaveBeenCalledTimes(1);
    } finally { closeMenu(); view.unmount(); }
  });

  it("keeps search pinning global even if the previous folder did not contain this peer", () => {
    const view = mountList({ dialogs: [makeDialog({ id: 7, title: "Alice", pinned: true })],
      folders: [{ ...makeFolder(12), exclude: [7] }],
    });
    try {
      tabNamed(view.target, "Folder 12").click();
      flushSync();
      search(view.target, "Alice");
      const row = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="7"]')!;
      expect(row.querySelector(".pin")).not.toBeNull();
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      expect(contextMenu.items.some(item => item.label === "Открепить")).toBe(true);
    } finally { closeMenu(); view.unmount(); }
  });

  it("clears a focused search before leaving the archive and restores archive focus", async () => {
    const view = mountList({ dialogs: [makeDialog({ archived: true })] });
    try {
      view.target.querySelector<HTMLButtonElement>(".archive-row")!.click();
      await settle();
      const input = view.target.querySelector<HTMLInputElement>("input.search")!;
      expect(document.activeElement).toBe(input);
      search(view.target, "test");
      expect(pressKey(document.body, "Escape", { isComposing: true }).defaultPrevented).toBe(false);
      expect(pressKey(input, "Escape").defaultPrevented).toBe(true);
      expect(input.value).toBe("");
      expect(input.placeholder).toBe("Поиск в архиве");
      expect(pressKey(input, "Escape", { repeat: true }).defaultPrevented).toBe(false);
      expect(pressKey(input, "Escape").defaultPrevented).toBe(true);
      await settle();
      expect(document.activeElement).toBe(view.target.querySelector(".archive-row"));
    } finally { view.unmount(); }
  });

  it("leaves Escape to the conversation outside the expanded list", () => {
    const view = mountList();
    try {
      search(view.target, "needle");
      expect(pressKey(document.body, "Escape").defaultPrevented).toBe(false);
      const input = view.target.querySelector<HTMLInputElement>("input.search")!;
      expect(input.value).toBe("needle");
      input.focus();
      expect(pressKey(input, "Escape").defaultPrevented).toBe(true);
      expect(input.value).toBe("");
    } finally { view.unmount(); }
  });

  it("leaves compact search untouched under an overlay or during composition", async () => {
    const view = mountList({ compact: true, folders: [makeFolder(12)] });
    const layer = document.createElement("div");
    layer.className = "modal";
    try {
      view.target.querySelector<HTMLButtonElement>('button[aria-label="Поиск"]')!.click();
      await settle();
      search(view.target, "needle");
      const input = view.target.querySelector<HTMLInputElement>("input.search")!;
      pressKey(input, "Escape", { isComposing: true });
      expect(input.isConnected).toBe(true);
      document.body.append(layer);
      pressKey(input, "Escape");
      expect(input.isConnected).toBe(true);
      layer.remove();
      pressKey(input, "2", { code: "Digit2", ctrlKey: true, isComposing: true });
      expect(input.value).toBe("needle");
      expect(pressKey(input, "2", { code: "Digit2", ctrlKey: true }).defaultPrevented).toBe(true);
      await settle();
      expect(input.isConnected).toBe(false);
      expect(document.activeElement).toBe(view.target.querySelector('button[aria-label="Поиск"]'));
    } finally { layer.remove(); view.unmount(); }
  });
});

describe("DialogList global search states", () => {
  it("shows only archived chats and messages with live rows overriding stale cached flags", async () => {
    vi.useFakeTimers();
    const cached = deferredInvoke<Dialog[]>("search_cached_dialogs");
    const messages = deferredInvoke<SearchGlobalPage>("search_global");
    const view = mountList({ showArchive: true, dialogs: [
      makeDialog({ id: 1, title: "Needle active" }),
      makeDialog({ id: 2, title: "Needle local", archived: true }),
      makeDialog({ id: 3, title: "Other", archived: true }),
    ] });
    try {
      search(view.target, "needle");
      await vi.advanceTimersByTimeAsync(450);
      cached.resolve([
        makeDialog({ id: 1, title: "Needle stale", archived: true }),
        makeDialog({ id: 4, title: "Needle cached", archived: true }),
        makeDialog({ id: 5, title: "Needle cached active" }),
      ]);
      messages.resolve(globalPage([1, 3, 4, 5, 6].map(peerId => ({
        message: makeMessage(1, { peerId }), peer: makePeer({ title: "From " + peerId }),
      }))));
      await settle();
      const titles = [...view.target.querySelectorAll(".results .title")].map(el => el.textContent?.trim());
      expect(titles).toEqual(["Needle local", "Needle cached", "From 3", "From 4"]);
      expect(callsOf("search_people")).toHaveLength(0);
      const media = deferredInvoke<SearchGlobalPage>("search_global");
      buttonNamed(view.target, "Фото").click();
      await vi.advanceTimersByTimeAsync(450);
      media.resolve(globalPage([{ message: makeMessage(2, { peerId: 1 }), peer: makePeer() }]));
      await settle();
      expect(view.target.querySelector(".dialog.hit")).toBeNull();
      expect(view.target.textContent).toContain("Ничего не найдено");
    } finally { view.unmount(); }
  });

  it("masks blocked cached previews and filters blocked message hits as the account list changes", async () => {
    vi.useFakeTimers();
    const cached = deferredInvoke<Dialog[]>("search_cached_dialogs");
    const messages = deferredInvoke<SearchGlobalPage>("search_global");
    const slot = "blocked-search";
    const privacy = makeSettings({ hideBlockedMessages: true, hideBlockedReplies: true });
    const view = mountList({ slot, privacy });
    try {
      search(view.target, "needle");
      await vi.advanceTimersByTimeAsync(450);
      cached.resolve([
        makeDialog({ id: 42, title: "Needle Alice", lastText: "secret cache" }),
        makeDialog({ id: -2, kind: "group", title: "Needle group", lastReplySenderId: 42, lastText: "secret reply" }),
      ]);
      messages.resolve(globalPage([
        { message: makeMessage(1, { text: "secret global" }), peer: makePeer() },
        { message: makeMessage(2, { replyToId: 1, senderId: 99, text: "secret quote" }), peer: makePeer() },
        { message: makeMessage(3, { outgoing: true, text: "my outgoing" }), peer: makePeer() },
        { message: makeMessage(4, { peerId: -4, senderId: 99, text: "safe text" }), peer: makePeer() },
      ]));
      await settle();
      expect(view.target.textContent).not.toContain("secret");
      acceptBlockedPeers(slot, { peers: [42], revision: 1, ready: true });
      await settle();
      expect(view.target.textContent).not.toContain("secret");
      expect(view.target.textContent).toContain("my outgoing");
      expect(view.target.textContent).toContain("safe text");
      expect(view.target.textContent).toContain("Сообщение скрыто");
      acceptBlockedPeers(slot, { peers: [], revision: 2, ready: true });
      await settle();
      expect(view.target.textContent).toContain("secret global");
      expect(view.target.textContent).toContain("secret cache");
      expect(callsOf("search_global")).toHaveLength(1);
    } finally { view.unmount(); }
  });

  it.each(["я", "🌙"])("explains a one-character miss for %s after cache lookup", async (letter) => {
    vi.useFakeTimers();
    const cached = deferredInvoke<Dialog[]>("search_cached_dialogs");
    const view = mountList();
    try {
      search(view.target, letter);
      await vi.advanceTimersByTimeAsync(450);
      expect(callsOf("search_global")).toHaveLength(0);
      expect(callsOf("search_people")).toHaveLength(0);
      expect(view.target.textContent).not.toContain("ещё один символ");
      cached.resolve([]);
      await settle();
      expect(view.target.querySelector(".results [role=status]")?.textContent).toContain("ещё один символ");
    } finally { view.unmount(); }
  });

  it("matches folded local titles and keeps Saved Messages in the people filter", () => {
    const view = mountList({ dialogs: [
      makeDialog({ title: "Алёна    Чайкина" }), makeDialog({ id: 9, kind: "saved" }),
    ] });
    try {
      search(view.target, "алена ч");
      expect(view.target.querySelector('[data-dialog-id="7"]')).not.toBeNull();
      search(view.target, "избр");
      buttonNamed(view.target, "Люди").click();
      flushSync();
      expect(view.target.querySelector('[data-dialog-id="9"]')).not.toBeNull();
    } finally { view.unmount(); }
  });

  it("resets scrolled results when changing query or filter", () => {
    const view = mountList({ dialogs: Array.from({ length: 75 }, (_, i) =>
      makeDialog({ id: i + 1, title: "Needle " + i, kind: "channel" })) });
    search(view.target, "nee");
    const results = () => view.target.querySelector<HTMLElement>(".results")!;
    results().scrollTop = 640;
    search(view.target, "needle");
    expect(results().scrollTop).toBe(0);
    results().scrollTop = 640;
    buttonNamed(view.target, "Каналы").click();
    flushSync();
    expect(results().scrollTop).toBe(0);
    view.unmount();
  });

  it("keeps searching until the cached chats arrive", async () => {
    vi.useFakeTimers();
    const cached = deferredInvoke<Dialog[]>("search_cached_dialogs");
    const people = deferredInvoke<Dialog[]>("search_people");
    const messages = deferredInvoke<SearchGlobalPage>("search_global");
    const view = mountList();
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    people.resolve([]);
    messages.resolve(globalPage([]));
    await settle();
    expect(view.target.textContent).not.toContain("Ничего не найдено");
    cached.resolve([makeDialog({ title: "Needle cached" })]);
    await settle();
    expect(view.target.textContent).toContain("Needle cached");
    view.unmount();
  });

  it("waits for people before declaring the search empty", async () => {
    vi.useFakeTimers();
    const people = deferredInvoke<Dialog[]>("search_people");
    const messages = deferredInvoke<SearchGlobalPage>("search_global");
    const view = mountList();
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    messages.resolve(globalPage([]));
    await settle();
    expect(view.target.textContent).not.toContain("Ничего не найдено");
    people.resolve([makeDialog({ title: "Needle user" })]);
    await settle();
    expect(view.target.textContent).toContain("Needle user");
    view.unmount();
  });

  it("filters local, cached and remote chats, reuses name results and skips them for media", async () => {
    vi.useFakeTimers();
    const cached = deferredInvoke<Dialog[]>("search_cached_dialogs");
    const people = deferredInvoke<Dialog[]>("search_people");
    const messages = deferredInvoke<SearchGlobalPage>("search_global");
    const view = mountList({ dialogs: [
      makeDialog({ id: 1, title: "Needle local" }),
      makeDialog({ id: 2, title: "Needle channel", kind: "channel" }),
    ] });
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    cached.resolve([makeDialog({ id: 3, title: "Needle cached", kind: "group" })]);
    people.resolve([
      makeDialog({ id: 2, title: "Needle duplicate", kind: "channel" }),
      makeDialog({ id: 4, title: "Needle remote", kind: "channel" }),
      makeDialog({ id: 5, title: "Needle user" }),
    ]);
    messages.resolve(globalPage([]));
    await settle();
    expect(view.target.textContent).toContain("Needle cached");
    buttonNamed(view.target, "Каналы").click();
    await settle();
    const titles = () => [...view.target.querySelectorAll(".results .title")].map(el => el.textContent?.trim());
    expect(titles()).toEqual(["Needle channel", "Needle remote"]);
    const media = deferredInvoke<SearchGlobalPage>("search_global");
    buttonNamed(view.target, "Фото").click();
    await vi.advanceTimersByTimeAsync(450);
    media.resolve(globalPage([]));
    await settle();
    expect(titles()).toEqual([]);
    expect(callsOf("search_people")).toHaveLength(1);
    view.unmount();
  });

  it("shows an error with Retry instead of the empty-result message", async () => {
    vi.useFakeTimers();
    const failed = deferredInvoke<SearchGlobalPage>("search_global");
    const view = mountList();
    search(view.target, "missing");
    await vi.advanceTimersByTimeAsync(450);
    expect(callsOf("search_global")).toHaveLength(1);

    failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await settle();
    expect(view.target.textContent).toContain("Нет связи с Telegram");
    expect(view.target.textContent).not.toContain("Ничего не найдено");

    const retried = deferredInvoke<SearchGlobalPage>("search_global");
    buttonNamed(view.target, "Повторить").click();
    await vi.advanceTimersByTimeAsync(450);
    retried.resolve(globalPage([]));
    await settle();

    expect(callsOf("search_global")).toHaveLength(2);
    expect(view.target.textContent).toContain("Ничего не найдено");
    expect(view.target.textContent).not.toContain("Нет связи с Telegram");
    view.unmount();
  });

  it("renders global results after the loading state", async () => {
    vi.useFakeTimers();
    const pending = deferredInvoke<SearchGlobalPage>("search_global");
    const view = mountList();
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    await settle();
    expect(view.target.textContent).toContain("Поиск сообщений…");

    pending.resolve(globalPage([
      {
        message: makeMessage(11, { peerId: 7, text: "needle in a message" }),
        peer: makePeer({ title: "Alice" }),
      },
    ]));
    await settle();

    expect(view.target.textContent).toContain("needle in a message");
    view.target.querySelector<HTMLButtonElement>(".dialog.hit")!.click();
    expect(view.onopenmessage).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.objectContaining({ peerId: 7, id: 11 }),
    }));
    expect(view.target.textContent).not.toContain("Поиск сообщений…");
    expect(view.target.textContent).not.toContain("Ничего не найдено");
    view.unmount();
  });

  it("loads global pages by opaque cursor and deduplicates across peers", async () => {
    vi.useFakeTimers();
    const first = deferredInvoke<SearchGlobalPage>("search_global");
    const view = mountList();
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    first.resolve(globalPage([
      { message: makeMessage(11, { peerId: 7, text: "first peer" }), peer: makePeer({ title: "Seven" }) },
      { message: makeMessage(11, { peerId: 8, text: "second peer" }), peer: makePeer({ title: "Eight" }) },
    ], "s1", true));
    await settle();
    expect(view.target.querySelectorAll(".dialog.hit")).toHaveLength(2);
    const next = deferredInvoke<SearchGlobalPage>("search_global");
    view.target.querySelector<HTMLButtonElement>(".search-load-more")!.click();
    await settle();
    expect(callsOf("search_global")[1]?.args[0]).toMatchObject({ cursor: "s1" });
    next.resolve(globalPage([
      { message: makeMessage(11, { peerId: 8, text: "duplicate peer" }), peer: makePeer({ title: "Eight" }) },
      { message: makeMessage(12, { peerId: 8, text: "third message" }), peer: makePeer({ title: "Eight" }) },
    ]));
    await settle();
    expect(view.target.querySelectorAll(".dialog.hit")).toHaveLength(3);
    expect(view.target.textContent).toContain("third message");
    expect(view.target.textContent).not.toContain("duplicate peer");
    view.unmount();
  });

  it.each([0, 1, 29, 30])("shows %i global results without a load-more button when hasMore is false", async (count) => {
    vi.useFakeTimers();
    try {
      const pending = deferredInvoke<SearchGlobalPage>("search_global");
      const view = mountList();
      search(view.target, "needle");
      await vi.advanceTimersByTimeAsync(450);
      const messages = Array.from({ length: count }, (_, idx) => ({
        message: makeMessage(idx + 1, { peerId: 7, text: `hit ${idx + 1}` }),
        peer: makePeer({ title: "Seven" }),
      }));
      pending.resolve(globalPage(messages, null, false));
      await settle();
      expect(view.target.querySelectorAll(".dialog.hit")).toHaveLength(count);
      expect(view.target.querySelector(".search-load-more")).toBeNull();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads the 31st global result from a second serialized SearchGlobalPage object", async () => {
    vi.useFakeTimers();
    try {
      const first = deferredInvoke<SearchGlobalPage>("search_global");
      const view = mountList();
      search(view.target, "needle");
      await vi.advanceTimersByTimeAsync(450);
      const firstJson = JSON.stringify({
        messages: Array.from({ length: 30 }, (_, idx) => ({
          message: makeMessage(idx + 1, { peerId: 7, text: `hit ${idx + 1}` }),
          peer: makePeer({ title: "Seven" }),
        })),
        nextCursor: "s1",
        hasMore: true,
      } satisfies SearchGlobalPage);
      first.resolve(JSON.parse(firstJson) as SearchGlobalPage);
      await settle();
      expect(view.target.querySelectorAll(".dialog.hit")).toHaveLength(30);

      const second = deferredInvoke<SearchGlobalPage>("search_global");
      view.target.querySelector<HTMLButtonElement>(".search-load-more")!.click();
      await settle();
      expect(callsOf("search_global")[1]?.args[0]).toMatchObject({ cursor: "s1" });
      second.resolve(globalPage([
        { message: makeMessage(31, { peerId: 7, text: "hit 31" }), peer: makePeer({ title: "Seven" }) },
      ], null, false));
      await settle();
      expect(view.target.querySelectorAll(".dialog.hit")).toHaveLength(31);
      expect(view.target.querySelector(".search-load-more")).toBeNull();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops global pagination at 500 results and explains the limit", async () => {
    vi.useFakeTimers();
    try {
      const first = deferredInvoke<SearchGlobalPage>("search_global");
      const view = mountList();
      search(view.target, "needle");
      await vi.advanceTimersByTimeAsync(450);
      first.resolve(globalPage(Array.from({ length: 30 }, (_, idx) => ({
        message: makeMessage(idx + 1, { peerId: 7, text: `hit ${idx + 1}` }),
        peer: makePeer({ title: "Seven" }),
      })), "s1", true));
      await settle();

      for (let pageNumber = 1; pageNumber <= 16; pageNumber += 1) {
        const next = deferredInvoke<SearchGlobalPage>("search_global");
        view.target.querySelector<HTMLButtonElement>(".search-load-more")!.click();
        await settle();
        expect(callsOf("search_global")[pageNumber]?.args[0]).toMatchObject({ cursor: `s${pageNumber}` });
        next.resolve(globalPage(Array.from({ length: 30 }, (_, idx) => {
          const messageId = pageNumber * 30 + idx + 1;
          return {
            message: makeMessage(messageId, { peerId: 7, text: `hit ${messageId}` }),
            peer: makePeer({ title: "Seven" }),
          };
        }), `s${pageNumber + 1}`, true));
        await settle();
      }

      expect(view.target.querySelectorAll(".dialog.hit")).toHaveLength(500);
      expect(view.target.textContent).toContain("Поиск ограничен 500 результатами");
      expect(view.target.textContent).not.toContain("hit 510");
      expect(view.target.querySelector(".search-load-more")).toBeNull();
      expect(callsOf("search_global")).toHaveLength(17);
      expect(callsOf("release_search_cursor")[0]?.args[0]).toMatchObject({
        query: "needle", peerId: null, filter: "all", cursor: "s17",
      });
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("continues after an empty filtered global page when hasMore is true", async () => {
    vi.useFakeTimers();
    try {
      const first = deferredInvoke<SearchGlobalPage>("search_global");
      const view = mountList();
      search(view.target, "rare");
      await vi.advanceTimersByTimeAsync(450);
      first.resolve(globalPage([], "s1", true));
      await settle();
      expect(view.target.querySelectorAll(".dialog.hit")).toHaveLength(0);
      expect(view.target.textContent).not.toContain("Ничего не найдено");

      const second = deferredInvoke<SearchGlobalPage>("search_global");
      view.target.querySelector<HTMLButtonElement>(".search-load-more")!.click();
      await settle();
      expect(callsOf("search_global")[1]?.args[0]).toMatchObject({ cursor: "s1" });
      second.resolve(globalPage([
        { message: makeMessage(9, { peerId: 12, text: "rare hit" }), peer: makePeer({ title: "Rare" }) },
      ], null, false));
      await settle();
      expect(view.target.querySelectorAll(".dialog.hit")).toHaveLength(1);
      expect(view.target.textContent).toContain("rare hit");
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts an expired global search and releases the replacement cursor on close", async () => {
    vi.useFakeTimers();
    try {
      const first = deferredInvoke<SearchGlobalPage>("search_global");
      const view = mountList();
      search(view.target, "needle");
      await vi.advanceTimersByTimeAsync(450);
      first.resolve(globalPage([], "s1", true));
      await settle();
      const more = deferredInvoke<SearchGlobalPage>("search_global");
      view.target.querySelector<HTMLButtonElement>(".search-load-more")!.click();
      await settle();
      more.reject({ code: "SEARCH_CURSOR_INVALID", message: "expired", waitSeconds: null });
      await settle();
      const restart = view.target.querySelector<HTMLButtonElement>(".search-load-more-error button")!;
      expect(restart.textContent).toContain("Начать поиск заново");
      const fresh = deferredInvoke<SearchGlobalPage>("search_global");
      restart.click();
      await settle();
      await vi.advanceTimersByTimeAsync(450);
      expect(callsOf("search_global")[2]?.args[0]).toMatchObject({ query: "needle", cursor: null });
      fresh.resolve(globalPage([], "s2", true));
      await settle();
      view.unmount();
      expect(callsOf("release_search_cursor").at(-1)?.args[0]).toMatchObject({ cursor: "s2", query: "needle" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves displayed global hits on next-page error and retries the same cursor", async () => {
    vi.useFakeTimers();
    try {
      const first = deferredInvoke<SearchGlobalPage>("search_global");
      const view = mountList();
      search(view.target, "needle");
      await vi.advanceTimersByTimeAsync(450);
      first.resolve(globalPage([
        { message: makeMessage(1, { peerId: 7, text: "kept hit" }), peer: makePeer({ title: "Seven" }) },
      ], "s1", true));
      await settle();

      const failed = deferredInvoke<SearchGlobalPage>("search_global");
      view.target.querySelector<HTMLButtonElement>(".search-load-more")!.click();
      await settle();
      failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
      await settle();

      expect(view.target.textContent).toContain("kept hit");
      expect(view.target.textContent).toContain("Нет связи с Telegram");

      const retried = deferredInvoke<SearchGlobalPage>("search_global");
      view.target.querySelector<HTMLButtonElement>(".search-load-more-error button.retry")!.click();
      await settle();
      expect(callsOf("search_global")).toHaveLength(3);
      expect(callsOf("search_global")[2]?.args[0]).toMatchObject({ cursor: "s1" });
      retried.resolve(globalPage([
        { message: makeMessage(2, { peerId: 7, text: "retried hit" }), peer: makePeer({ title: "Seven" }) },
      ], null, false));
      await settle();
      expect(view.target.querySelectorAll(".dialog.hit")).toHaveLength(2);
      expect(view.target.textContent).toContain("retried hit");
      expect(view.target.textContent).not.toContain("Нет связи с Telegram");
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale global search responses across an A -> B -> A query race", async () => {
    vi.useFakeTimers();
    try {
      const firstA = deferredInvoke<SearchGlobalPage>("search_global");
      const view = mountList();
      search(view.target, "alpha");
      await vi.advanceTimersByTimeAsync(450);
      expect(callsOf("search_global")).toHaveLength(1);

      const beta = deferredInvoke<SearchGlobalPage>("search_global");
      search(view.target, "beta");
      await vi.advanceTimersByTimeAsync(450);
      expect(callsOf("search_global")).toHaveLength(2);

      const secondA = deferredInvoke<SearchGlobalPage>("search_global");
      search(view.target, "alpha");
      await vi.advanceTimersByTimeAsync(450);
      expect(callsOf("search_global")).toHaveLength(3);

      secondA.resolve(globalPage([
        { message: makeMessage(2, { peerId: 7, text: "fresh alpha" }), peer: makePeer({ title: "Seven" }) },
      ]));
      await settle();
      beta.resolve(globalPage([
        { message: makeMessage(3, { peerId: 7, text: "stale beta" }), peer: makePeer({ title: "Seven" }) },
      ], "beta-cursor", true));
      firstA.resolve(globalPage([
        { message: makeMessage(1, { peerId: 7, text: "stale alpha" }), peer: makePeer({ title: "Seven" }) },
      ], "stale-cursor", true));
      await settle();

      expect(view.target.textContent).toContain("fresh alpha");
      expect(view.target.textContent).not.toContain("stale beta");
      expect(view.target.textContent).not.toContain("stale alpha");
      expect(view.target.querySelector(".search-load-more")).toBeNull();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets global cursor when changing filter", async () => {
    vi.useFakeTimers();
    try {
      const first = deferredInvoke<SearchGlobalPage>("search_global");
      const view = mountList();
      search(view.target, "needle");
      await vi.advanceTimersByTimeAsync(450);
      first.resolve(globalPage([
        { message: makeMessage(1, { peerId: 7, text: "all hit" }), peer: makePeer({ title: "Seven" }) },
      ], "s1", true));
      await settle();
      expect(view.target.querySelector(".search-load-more")).toBeTruthy();

      const filtered = deferredInvoke<SearchGlobalPage>("search_global");
      const channelsTab = [...view.target.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (btn) => btn.textContent?.trim() === "Каналы",
      );
      expect(channelsTab).toBeTruthy();
      channelsTab!.click();
      await vi.advanceTimersByTimeAsync(450);
      expect(callsOf("search_global")[1]?.args[0]).toMatchObject({ filter: "channels", cursor: null });
      filtered.resolve(globalPage([
        { message: makeMessage(2, { peerId: 9, text: "channel hit" }), peer: makePeer({ kind: "channel", title: "Chan" }) },
      ], null, false));
      await settle();
      expect(view.target.textContent).toContain("channel hit");
      expect(view.target.textContent).not.toContain("all hit");
      expect(view.target.querySelector(".search-load-more")).toBeNull();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a search input from compact mode", async () => {
    const view = mountList({ compact: true });
    expect(view.target.querySelector("input.search")).toBeNull();

    const openSearch = view.target.querySelector<HTMLButtonElement>('button[aria-label="Поиск"]');
    expect(openSearch).not.toBeNull();
    openSearch!.click();
    flushSync();
    await tick();

    expect(view.target.querySelector("input.search")).not.toBeNull();
    view.unmount();
  });
});

describe("DialogList account folder preference", () => {
  it("uses only the current slot's stored folder", () => {
    localStorage.setItem("kyus.folder", "34");
    localStorage.setItem("123:folder", "12");
    localStorage.setItem("456:folder", "34");
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });

    expect(buttonNamed(view.target, "Folder 12").classList.contains("on")).toBe(true);
    expect(buttonNamed(view.target, "Folder 34").classList.contains("on")).toBe(false);
    view.unmount();
  });

  it("respects the archive when a saved folder would exclude archived rows", () => {
    localStorage.setItem("123:folder", "12");
    const view = mountList({
      slot: "123", showArchive: true,
      folders: [{ ...makeFolder(12), excludeArchived: true }],
      dialogs: [makeDialog({ id: 1, title: "Inbox" }), makeDialog({ id: 2, title: "Archived", archived: true })],
    });
    expect([...view.target.querySelectorAll(".dialog .title")].map((row) => row.textContent)).toEqual(["Archived"]);
    expect(localStorage.getItem("123:folder")).toBe("12");
    view.unmount();
  });

  it("starts with all chats when no slot identity is available", () => {
    localStorage.setItem("kyus.folder", "12");
    const view = mountList({ folders: [makeFolder(12)] });

    expect(buttonNamed(view.target, "Все чаты").classList.contains("on")).toBe(true);
    expect(buttonNamed(view.target, "Folder 12").classList.contains("on")).toBe(false);
    view.unmount();
  });

  it("writes a chosen folder under the slot key", () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12)] });
    buttonNamed(view.target, "Folder 12").click();
    flushSync();

    expect(localStorage.getItem("123:folder")).toBe("12");
    expect(localStorage.getItem("kyus.folder")).toBeNull();
    view.unmount();
  });

  it("keeps a clicked folder selected when slot is undefined", () => {
    const view = mountList({ folders: [makeFolder(12), makeFolder(34)] });
    tabNamed(view.target, "Folder 12").click();
    flushSync();

    expect(tabNamed(view.target, "Folder 12").classList.contains("on")).toBe(true);
    expect(tabNamed(view.target, "Все чаты").classList.contains("on")).toBe(false);
    view.unmount();
  });
});

describe("DialogList folder filtering", () => {
  it("shows only the chats of the selected folder, badge and rows agreeing", () => {
    const dialogs = [
      makeDialog({ id: 1, title: "Contact", unread: 2 }),
      makeDialog({ id: 2, title: "Stranger", contact: false }),
      makeDialog({ id: 3, title: "Group", kind: "group" }),
    ];
    const onlyContacts = {
      ...makeFolder(12),
      nonContacts: false,
      groups: false,
      channels: false,
      bots: false,
    };
    const view = mountList({ slot: "123", folders: [onlyContacts], dialogs });
    tabNamed(view.target, "Folder 12").click();
    flushSync();

    const rows = [...view.target.querySelectorAll(".dialog .title")].map((node) => node.textContent);
    expect(rows).toEqual(["Contact"]);
    // The badge counts through the same matcher, so it cannot disagree.
    expect(view.target.querySelector(".tab-badge")?.textContent).toBe("1");
    view.unmount();
  });
});

describe("DialogList tab strip overflow", () => {
  let prevPosition: typeof settings.folderPosition;
  beforeEach(() => {
    prevPosition = settings.folderPosition;
    settings.folderPosition = "top";
  });
  afterEach(() => {
    settings.folderPosition = prevPosition;
  });

  interface Strip {
    scrollLeft: number;
    scrollTop?: number;
    clientWidth: number;
    scrollWidth: number;
    clientHeight?: number;
    scrollHeight?: number;
  }
  /** happy-dom has no layout: the strip's scroll geometry is driven by hand.
   *  Returns a setter so a test can move the strip and re-fire the effects. */
  function stubStripGeometry(view: { target: HTMLElement }): {
    set: (partial: Partial<Strip>) => void;
    strip: HTMLElement;
  } {
    const strip = view.target.querySelector<HTMLElement>(".folders");
    if (!strip) throw new Error("folders strip is not rendered");
    const geometry: Strip = {
      scrollLeft: 0,
      scrollTop: 0,
      clientWidth: 200,
      scrollWidth: 200,
      clientHeight: 40,
      scrollHeight: 40,
    };
    Object.defineProperty(strip, "scrollLeft", {
      configurable: true,
      get: () => geometry.scrollLeft,
      set: (value: number) => (geometry.scrollLeft = value),
    });
    Object.defineProperty(strip, "scrollTop", {
      configurable: true,
      get: () => geometry.scrollTop,
      set: (value: number) => (geometry.scrollTop = value),
    });
    Object.defineProperty(strip, "clientWidth", {
      configurable: true,
      get: () => geometry.clientWidth,
    });
    Object.defineProperty(strip, "scrollWidth", {
      configurable: true,
      get: () => geometry.scrollWidth,
    });
    Object.defineProperty(strip, "clientHeight", {
      configurable: true,
      get: () => geometry.clientHeight,
    });
    Object.defineProperty(strip, "scrollHeight", {
      configurable: true,
      get: () => geometry.scrollHeight,
    });
    strip.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        right: geometry.clientWidth,
        bottom: geometry.clientHeight,
        width: geometry.clientWidth,
        height: geometry.clientHeight,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    // The attach reads geometry once on mount; re-reading after a stub change
    // needs the scroll event the listener is wired to.
    return {
      strip,
      set: (partial: Partial<Strip>) => {
        Object.assign(geometry, partial);
        strip.dispatchEvent(new Event("scroll"));
        flushSync();
      },
    };
  }

  function navButtons(target: HTMLElement): { left: HTMLElement | null; right: HTMLElement | null } {
    return {
      left: target.querySelector<HTMLElement>('button[aria-label="Прокрутить влево"]'),
      right: target.querySelector<HTMLElement>('button[aria-label="Прокрутить вправо"]'),
    };
  }

  it.each(["top", "side"] as const)("navigates %s folders with one tab stop", (position) => {
    settings.folderPosition = position;
    const view = mountList({ folders: [makeFolder(12), makeFolder(34)] });
    const all = tabNamed(view.target, "Все чаты");
    const last = tabNamed(view.target, "Folder 34");
    all.focus();
    const press = (key: string) => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      flushSync();
    };
    press(position === "side" ? "ArrowLeft" : "ArrowUp");
    expect(document.activeElement).toBe(all);
    press(position === "side" ? "ArrowUp" : "ArrowLeft");
    expect(document.activeElement).toBe(last);
    expect(last.getAttribute("aria-selected")).toBe("true");
    expect([...view.target.querySelectorAll('.tab[tabindex="0"]')]).toEqual([last]);
    press("Home");
    expect(document.activeElement).toBe(all);
    press("End");
    expect(document.activeElement).toBe(last);
    view.unmount();
  });

  it("retains the selected tab and switches keyboard axes when moving the strip", () => {
    const view = mountList({ folders: [makeFolder(12), makeFolder(34)] });
    try {
      tabNamed(view.target, "Folder 12").click();
      for (const position of ["side", "top"] as const) {
        settings.folderPosition = position;
        flushSync();
        const strip = view.target.querySelector<HTMLElement>(".folders")!;
        expect(strip.getAttribute("aria-orientation")).toBe(position === "side" ? "vertical" : "horizontal");
        expect(strip.querySelector(".folder-pill")!.classList.contains("side")).toBe(position === "side");
        const tab = tabNamed(view.target, position === "side" ? "Folder 12" : "Folder 34");
        expect(strip.querySelector('.tab[aria-selected="true"]')).toBe(tab);
        pressKey(tab, position === "side" ? "ArrowDown" : "ArrowLeft");
        expect(document.activeElement).toBe(tabNamed(view.target, position === "side" ? "Folder 34" : "Folder 12"));
      }
    } finally { view.unmount(); }
  });

  it("moves focus and selection together in the search filters", () => {
    const view = mountList();
    search(view.target, "test");
    const tabs = view.target.querySelectorAll<HTMLButtonElement>(".search-filter-tab");
    tabs[0].focus();
    tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    flushSync();
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[0].tabIndex).toBe(-1);
    view.unmount();
  });

  it("keeps the folder strip where the user left it when a message arrives", () => {
    const view = mountList({ folders: [makeFolder(12), makeFolder(34)] });
    const geometry = stubStripGeometry(view);
    geometry.set({ scrollLeft: 210, clientWidth: 200, scrollWidth: 500 });
    const all = tabNamed(view.target, "Все чаты");
    Object.defineProperty(all, "offsetWidth", { configurable: true, value: 72 });
    view.rows.current = [makeDialog({ id: 1, unread: 1 })];
    flushSync();
    expect(geometry.strip.scrollLeft).toBe(210);
    view.unmount();
  });

  it("a small list shows neither arrow", () => {
    const view = mountList({ folders: [makeFolder(12)] });
    const geometry = stubStripGeometry(view);
    geometry.set({ scrollLeft: 0, clientWidth: 200, scrollWidth: 200 });

    const { left, right } = navButtons(view.target);
    expect(left).toBeNull();
    expect(right).toBeNull();
    view.unmount();
  });

  it("arrows appear per scrollable side and a click scrolls via scrollBy", () => {
    const view = mountList({ folders: [makeFolder(12), makeFolder(34)] });
    const geometry = stubStripGeometry(view);
    geometry.set({ scrollLeft: 0, clientWidth: 200, scrollWidth: 500 });

    // Hidden tabs only to the right: the right arrow renders, left does not.
    const { left: before, right: rightArrow } = navButtons(view.target);
    expect(before).toBeNull();
    expect(rightArrow).not.toBeNull();

    // The arrow pages the strip by scrollBy; happy-dom cannot scroll, so the
    // handler's call IS the contract. The stubbed scrollLeft then flips the
    // left arrow on and the right one off.
    const by = vi.fn();
    const strip = view.target.querySelector<HTMLElement>(".folders")!;
    strip.scrollBy = by as unknown as typeof strip.scrollBy;
    rightArrow!.click();
    flushSync();
    expect(by).toHaveBeenCalledTimes(1);
    expect(by.mock.calls[0][0]).toMatchObject({ left: 200 * 0.8 });

    geometry.set({ scrollLeft: 300, clientWidth: 200, scrollWidth: 500 });
    const { left: after, right: rightAfter } = navButtons(view.target);
    expect(after).not.toBeNull();
    expect(rightAfter).toBeNull();
    view.unmount();
  });

  it("ignores container padding when tabs reach either edge so arrows do not stay stuck", () => {
    const view = mountList({ folders: [makeFolder(12), makeFolder(34)] });
    const geometry = stubStripGeometry(view);
    const tabs = [...view.target.querySelectorAll<HTMLElement>(".folders .tab")];
    Object.defineProperty(tabs[0], "offsetLeft", { configurable: true, get: () => 5 });
    Object.defineProperty(tabs[0], "offsetWidth", { configurable: true, get: () => 90 });
    Object.defineProperty(tabs[tabs.length - 1], "offsetLeft", { configurable: true, get: () => 185 });
    Object.defineProperty(tabs[tabs.length - 1], "offsetWidth", { configurable: true, get: () => 90 });

    // Strip has 5px horizontal padding on each side (total scrollWidth = 280), scrolled to start
    geometry.set({ scrollLeft: 5, clientWidth: 200, scrollWidth: 280 });
    let arrows = navButtons(view.target);
    expect(arrows.left).toBeNull();
    expect(arrows.right).not.toBeNull();

    // Scrolled so last tab's right edge (275) is visible even though 5px trailing padding extends to 280
    geometry.set({ scrollLeft: 75, clientWidth: 200, scrollWidth: 280 });
    arrows = navButtons(view.target);
    expect(arrows.left).not.toBeNull();
    expect(arrows.right).toBeNull();

    view.unmount();
  });

  it("choosing a folder adjusts only strip.scrollLeft without calling scrollIntoView", async () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    const { strip, set } = stubStripGeometry(view);
    set({ scrollLeft: 0, clientWidth: 200, scrollWidth: 400 });

    const intoView = vi.fn();
    const targetTab = tabNamed(view.target, "Folder 34");
    targetTab.scrollIntoView = intoView as unknown as typeof targetTab.scrollIntoView;
    targetTab.getBoundingClientRect = () =>
      ({ left: 260, right: 340, width: 80, top: 0, bottom: 36, height: 36, x: 260, y: 0, toJSON: () => ({}) }) as DOMRect;
    targetTab.click();
    await settle();

    expect(intoView).not.toHaveBeenCalled();
    expect(strip.scrollLeft).toBe(140);
    view.unmount();
  });

  it("selecting Все чаты after another folder reveals it via strip.scrollLeft without scrollIntoView", async () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    const { strip, set } = stubStripGeometry(view);
    set({ scrollLeft: 140, clientWidth: 200, scrollWidth: 400 });

    tabNamed(view.target, "Folder 34").click();
    await settle();

    const allTab = tabNamed(view.target, "Все чаты");
    const intoView = vi.fn();
    allTab.scrollIntoView = intoView as unknown as typeof allTab.scrollIntoView;
    // Viewport is scrolled to 140, so a tab at content x=10..90 sits at rect.left=-130..-50.
    allTab.getBoundingClientRect = () =>
      ({ left: -130, right: -50, width: 80, top: 0, bottom: 36, height: 36, x: -130, y: 0, toJSON: () => ({}) }) as DOMRect;
    allTab.click();
    await settle();

    expect(allTab.classList.contains("on")).toBe(true);
    expect(intoView).not.toHaveBeenCalled();
    expect(strip.scrollLeft).toBe(10);
    view.unmount();
  });

  it("a persisted folder id restores with strip.scrollLeft revealing its tab", async () => {
    localStorage.setItem("123:folder", "34");
    const intoView = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = intoView as unknown as typeof Element.prototype.scrollIntoView;
    let stripScrollLeft = 0;
    const origScrollLeftDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollLeft");
    Object.defineProperty(Element.prototype, "scrollLeft", {
      configurable: true,
      get(this: Element) {
        return this.classList?.contains("folders") ? stripScrollLeft : 0;
      },
      set(this: Element, v: number) {
        if (this.classList?.contains("folders")) stripScrollLeft = v;
      },
    });
    const widthSpy = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList?.contains("folders") ? 200 : 0;
    });
    const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.classList?.contains("folders")) {
        return { left: 0, right: 200, width: 200, top: 0, bottom: 40, height: 40, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      if ((this as HTMLElement).dataset?.folderId === "34") {
        return { left: 240, right: 320, width: 80, top: 0, bottom: 36, height: 36, x: 240, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      return { left: 0, right: 0, width: 0, top: 0, bottom: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    try {
      const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
      await settle();
      const strip = view.target.querySelector<HTMLElement>(".folders")!;
      expect(intoView).not.toHaveBeenCalled();
      expect(tabNamed(view.target, "Folder 34").classList.contains("on")).toBe(true);
      expect(strip.scrollLeft).toBe(120);
      view.unmount();
    } finally {
      if (origScrollLeftDesc) {
        Object.defineProperty(Element.prototype, "scrollLeft", origScrollLeftDesc);
      }
      widthSpy.mockRestore();
      rectSpy.mockRestore();
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("reveals active side tab using strip.scrollTop without calling scrollIntoView", async () => {
    settings.folderPosition = "side";
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    const { strip, set } = stubStripGeometry(view);
    set({ scrollTop: 0, clientHeight: 140, scrollHeight: 300, clientWidth: 76, scrollWidth: 76 });

    const intoView = vi.fn();
    const targetTab = tabNamed(view.target, "Folder 34");
    targetTab.scrollIntoView = intoView as unknown as typeof targetTab.scrollIntoView;
    targetTab.getBoundingClientRect = () =>
      ({ left: 0, right: 64, width: 64, top: 180, bottom: 236, height: 56, x: 0, y: 180, toJSON: () => ({}) }) as DOMRect;
    targetTab.click();
    await settle();

    expect(intoView).not.toHaveBeenCalled();
    expect(strip.scrollTop).toBe(96);
    view.unmount();
  });

  it("re-reads the arrows when folders change without any scroll event", async () => {
    // A folder created while the list is open swaps the folders prop; nothing
    // scrolls, and the new tab is invisible to the attach-phase observer —
    // the arrows must still catch up.
    localStorage.setItem("123:folder", "12");
    const { render } = await import("@testing-library/svelte");
    const rendered = render(DialogList, {
      props: {
        dialogs: [],
        activeId: null,
        now: 1_700_000_000,
        loading: false,
        error: "",
        online: true,
        onopen: vi.fn(),
        onend: vi.fn(),
        onmenu: vi.fn(),
        onmarkread: vi.fn(),
        oninfo: vi.fn(),
        onpin: vi.fn(),
        onunread: vi.fn(),
        onarchive: vi.fn(),
        onmute: vi.fn(),
        onopenmessage: vi.fn(),
        onclear: vi.fn(),
        ondelete: vi.fn(),
        compact: false,
        slot: "123",
        folders: [makeFolder(12)],
      },
    });
    const view = { target: rendered.container as HTMLElement, unmount: rendered.unmount };
    const strip = view.target.querySelector<HTMLElement>(".folders");
    if (!strip) throw new Error("folders strip is not rendered");
    const geometry: Strip = { scrollLeft: 0, clientWidth: 200, scrollWidth: 200 };
    Object.defineProperty(strip, "scrollLeft", {
      configurable: true,
      get: () => geometry.scrollLeft,
      set: (value: number) => (geometry.scrollLeft = value),
    });
    Object.defineProperty(strip, "clientWidth", { configurable: true, get: () => geometry.clientWidth });
    Object.defineProperty(strip, "scrollWidth", { configurable: true, get: () => geometry.scrollWidth });

    expect(navButtons(view.target).right).toBeNull();

    // A second folder arrives (prop swap) and its tab widens the strip past
    // its width. No scroll event is dispatched: the folder-change effect must
    // re-read the geometry once the new tab is in the DOM.
    geometry.scrollWidth = 500;
    localStorage.setItem(folderOrderKey("123"), "[34,12]");
    await rendered.rerender({ folders: [makeFolder(12), makeFolder(34)] });
    await settle();

    expect(tabNamed(view.target, "Folder 12").getAttribute("aria-selected")).toBe("true");
    expect(navButtons(view.target).right).not.toBeNull();
    expect([...strip.querySelectorAll<HTMLElement>(".tab[data-folder-id]")].map((tab) => tab.dataset.folderId)).toEqual(["0", "34", "12"]);
    localStorage.removeItem(folderOrderKey("123"));
    view.unmount();
  });
});

describe("DialogList folder tab strip drag", () => {
  /** Drives mouse pointer events on the strip; flushes Svelte between steps. */
  function pan(strip: HTMLElement, steps: { x: number; y: number }[]): void {
    strip.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
        clientX: steps[0].x, clientY: steps[0].y,
      }),
    );
    for (const step of steps.slice(1)) {
      strip.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
          clientX: step.x, clientY: step.y,
        }),
      );
    }
    strip.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
        clientX: steps[steps.length - 1].x, clientY: steps[steps.length - 1].y,
      }),
    );
    flushSync();
  }

  it("a pan that leaves and returns to the tab does not activate it, the next click does", async () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    const tab = tabNamed(view.target, "Folder 34");

    // Down on the tab, 40px away, back onto the tab, release: the replayed
    // click must be swallowed (a pan happened) — the folder does not change.
    pan(view.target.querySelector<HTMLElement>(".folders")!, [
      { x: 120, y: 10 },
      { x: 80, y: 10 },
      { x: 120, y: 10 },
    ]);
    tab.click();
    flushSync();
    expect(tab.classList.contains("on")).toBe(false);
    expect(localStorage.getItem("123:folder")).toBeNull();

    // After the release the swallow is one-shot: a real click still works.
    tab.click();
    flushSync();
    expect(tab.classList.contains("on")).toBe(true);
    expect(localStorage.getItem("123:folder")).toBe("34");
    view.unmount();
  });

  it("updates strip.scrollLeft on >4px drag and does not suppress <=4px wiggle click", () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    const strip = view.target.querySelector<HTMLElement>(".folders")!;
    let scrollLeft = 20;
    Object.defineProperty(strip, "scrollLeft", {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => {
        scrollLeft = value;
      },
    });
    const tab = tabNamed(view.target, "Folder 34");

    // >4px drag updates scrollLeft and suppresses the subsequent click.
    pan(strip, [
      { x: 100, y: 10 },
      { x: 70, y: 10 },
    ]);
    expect(strip.scrollLeft).toBe(50);
    tab.click();
    flushSync();
    expect(tab.classList.contains("on")).toBe(false);

    // <=4px wiggle does not suppress the click.
    pan(strip, [
      { x: 100, y: 10 },
      { x: 97, y: 10 },
    ]);
    expect(strip.scrollLeft).toBe(50);
    tab.click();
    flushSync();
    expect(tab.classList.contains("on")).toBe(true);
    view.unmount();
  });

  it("elastically stretches the Liquid Glass pill and switches folder when scrubbed across tabs", () => {
    const prevPosition = settings.folderPosition;
    settings.folderPosition = "top";
    try {
      const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
      const strip = view.target.querySelector<HTMLElement>(".folders")!;
      const pill = view.target.querySelector<HTMLElement>(".folder-pill")!;
      const wrap = view.target.querySelector<HTMLElement>(".folders-wrap")!;
      expect(wrap.classList.contains("glass-surface")).toBe(false);
      expect(pill.classList.contains("glass-surface")).toBe(false);

      const allTab = tabNamed(view.target, "Все чаты");
      const folder12Tab = tabNamed(view.target, "Folder 12");
      const folder34Tab = tabNamed(view.target, "Folder 34");

      Object.defineProperty(strip, "clientWidth", { configurable: true, get: () => 300 });
      Object.defineProperty(strip, "scrollWidth", { configurable: true, get: () => 260 });
      allTab.getBoundingClientRect = () =>
        ({ left: 6, right: 86, width: 80, top: 4, bottom: 36, height: 32, x: 6, y: 4, toJSON: () => ({}) }) as DOMRect;
      folder12Tab.getBoundingClientRect = () =>
        ({ left: 90, right: 170, width: 80, top: 4, bottom: 36, height: 32, x: 90, y: 4, toJSON: () => ({}) }) as DOMRect;
      folder34Tab.getBoundingClientRect = () =>
        ({ left: 174, right: 254, width: 80, top: 4, bottom: 36, height: 32, x: 174, y: 4, toJSON: () => ({}) }) as DOMRect;

      // Dragging within the active tab stretches & offsets the pill toward the pointer.
      allTab.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
          clientX: 30, clientY: 16,
        }),
      );
      strip.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
          clientX: 60, clientY: 16,
        }),
      );
      expect(pill.style.transform).toContain("scaleX(");

      // Continuing across Folder 12 magnetically switches the active folder.
      strip.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
          clientX: 120, clientY: 16,
        }),
      );
      flushSync();
      expect(folder12Tab.classList.contains("on")).toBe(true);

      strip.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
          clientX: 120, clientY: 16,
        }),
      );
      flushSync();
      view.unmount();
    } finally {
      settings.folderPosition = prevPosition;
    }
  });
});

describe("DialogList responsive rowHeight", () => {
  it("scales VirtualList rowHeight with settings.textScalePct", () => {
    const prevScale = settings.textScalePct;
    try {
      const dialogs = [makeDialog({ id: 1, title: "One" }), makeDialog({ id: 2, title: "Two" })];
      settings.textScalePct = 100;
      const view = mountList({ dialogs });
      expect(view.target.querySelector<HTMLElement>(".row")?.style.height).toBe("66px");

      settings.textScalePct = 130;
      flushSync();
      expect(view.target.querySelector<HTMLElement>(".row")?.style.height).toBe("86px");

      settings.textScalePct = 200;
      flushSync();
      expect(view.target.querySelector<HTMLElement>(".row")?.style.height).toBe("96px");
      view.unmount();
    } finally {
      settings.textScalePct = prevScale;
    }
  });

  it("changes VirtualList rowHeight from 66 to 54 when settings.listDensity is compact", () => {
    const prevScale = settings.textScalePct;
    const prevDensity = settings.listDensity;
    try {
      const dialogs = [makeDialog({ id: 1, title: "One" }), makeDialog({ id: 2, title: "Two" })];
      settings.textScalePct = 100;
      settings.listDensity = "comfortable";
      const view = mountList({ dialogs });
      expect(view.target.querySelector<HTMLElement>(".row")?.style.height).toBe("66px");
      expect(view.target.querySelector<HTMLElement>(".avatar")?.style.width).toBe("48px");

      settings.listDensity = "compact";
      flushSync();
      expect(view.target.querySelector<HTMLElement>(".row")?.style.height).toBe("54px");
      expect(view.target.querySelector<HTMLElement>(".avatar")?.style.width).toBe("40px");

      settings.textScalePct = 130;
      flushSync();
      expect(view.target.querySelector<HTMLElement>(".row")?.style.height).toBe("70px");
      view.unmount();
    } finally {
      settings.textScalePct = prevScale;
      settings.listDensity = prevDensity;
    }
  });

  it("supports custom settings.listDensityPct = 100 (76px rows & 52px avatars)", () => {
    const prevScale = settings.textScalePct;
    try {
      const dialogs = [makeDialog({ id: 1, title: "One" }), makeDialog({ id: 2, title: "Two" })];
      settings.textScalePct = 100;
      settings.listDensity = "comfortable";
      settings.listDensityPct = 100;
      const view = mountList({ dialogs });
      expect(view.target.querySelector<HTMLElement>(".row")?.style.height).toBe("76px");
      expect(view.target.querySelector<HTMLElement>(".avatar")?.style.width).toBe("52px");
      view.unmount();
    } finally {
      settings.textScalePct = prevScale;
      settings.listDensityPct = 50;
      settings.listDensity = "comfortable";
    }
  });
});

describe("DialogList press-and-hold drag-to-reorder", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens chat on quick click without reordering, and reorders + persists on press-and-hold drag", async () => {
    vi.useFakeTimers();
    const dialogs = [
      makeDialog({ id: 101, title: "Alpha" }),
      makeDialog({ id: 202, title: "Beta" }),
      makeDialog({ id: 303, title: "Gamma" }),
    ];
    const onopen = vi.fn();
    const target = document.createElement("div");
    document.body.append(target);

    const component = mount(DialogList, {
      target,
      props: {
        dialogs,
        activeId: null,
        now: 1_700_000_000,
        loading: false,
        error: "",
        online: true,
        onopen,
        onend: vi.fn(),
        onmenu: vi.fn(),
        onmarkread: vi.fn(),
        oninfo: vi.fn(),
        onpin: vi.fn(),
        onunread: vi.fn(),
        onarchive: vi.fn(),
        onmute: vi.fn(),
        onopenmessage: vi.fn(),
        onclear: vi.fn(),
        ondelete: vi.fn(),
        compact: false,
        slot: "acc1",
        folders: [],
      },
    });
    flushSync();

    const stage = target.querySelector<HTMLElement>(".list-stage")!;
    const viewport = target.querySelector<HTMLElement>(".viewport")!;
    stage.getBoundingClientRect = () =>
      ({ left: 0, right: 320, width: 320, top: 0, bottom: 400, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    viewport.getBoundingClientRect = () =>
      ({ left: 0, right: 320, width: 320, top: 0, bottom: 400, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    // Happy DOM cannot hit-test layout; emulate a pointer release over the list.
    vi.spyOn(document, "elementFromPoint").mockImplementation((x, y) =>
      x >= 0 && x < 320 && y >= 0 && y < 400 ? viewport : null,
    );

    const getTitles = () =>
      [...target.querySelectorAll<HTMLElement>(".dialog .title")].map((el) => el.textContent?.trim());
    expect(getTitles()).toEqual(["Alpha", "Beta", "Gamma"]);

    // 1. Quick pointerdown + pointerup + click (< 260ms) opens the chat normally.
    const firstBtn = target.querySelectorAll<HTMLButtonElement>(".dialog")[0];
    firstBtn.getBoundingClientRect = () =>
      ({ left: 6, right: 314, width: 308, top: 0, bottom: 66, height: 66, x: 6, y: 0, toJSON: () => ({}) }) as DOMRect;
    firstBtn.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
        clientX: 40, clientY: 20,
      }),
    );
    await vi.advanceTimersByTimeAsync(80);
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
        clientX: 40, clientY: 20,
      }),
    );
    firstBtn.click();
    flushSync();
    expect(onopen).toHaveBeenCalledTimes(1);
    expect(onopen.mock.calls[0][0].id).toBe(101);
    expect(localStorage.getItem(chatOrderKey("acc1", 0))).toBeNull();

    // 2. Press-and-hold (>= 260ms) activates drag, shifts rows, drops Alpha onto Beta's slot,
    // persists to localStorage, and suppresses the trailing click.
    firstBtn.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true, cancelable: true, pointerId: 2, pointerType: "mouse", button: 0,
        clientX: 40, clientY: 20,
      }),
    );
    await vi.advanceTimersByTimeAsync(270);
    flushSync();
    expect(target.querySelector(".drag-ghost")).not.toBeNull();
    expect(target.querySelector(".drag-drop-indicator")).not.toBeNull();
    expect(firstBtn.classList.contains("drag-origin")).toBe(true);

    // Drag down by 1 row height (66px): clientY 20 -> 86 places center in slot 1.
    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true, cancelable: true, pointerId: 2, pointerType: "mouse", button: 0,
        clientX: 40, clientY: 86,
      }),
    );
    flushSync();

    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true, cancelable: true, pointerId: 2, pointerType: "mouse", button: 0,
        clientX: 40, clientY: 86,
      }),
    );
    // Trailing browser pointer click must be swallowed (a programmatic click
    // has detail=0 and intentionally follows the keyboard activation path).
    firstBtn.dispatchEvent(new PointerEvent("click", {
      bubbles: true, cancelable: true, pointerId: 2, pointerType: "mouse", button: 0,
      clientX: 40, clientY: 86, detail: 1,
    }));
    flushSync();

    expect(onopen).toHaveBeenCalledTimes(1);
    expect(target.querySelector(".drag-ghost")).toBeNull();
    expect(getTitles()).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(JSON.parse(localStorage.getItem(chatOrderKey("acc1", 0)) ?? "[]")).toEqual([202, 101, 303]);

    // Flush the 0ms suppression reset timer so a subsequent real click opens normally.
    await vi.advanceTimersByTimeAsync(1);
    const reorderedFirst = target.querySelectorAll<HTMLButtonElement>(".dialog")[0];
    reorderedFirst.click();
    flushSync();
    expect(onopen).toHaveBeenCalledTimes(2);
    expect(onopen.mock.calls[1][0].id).toBe(202);

    unmount(component);
  });

  it("retains only terminal listeners after vertical cancellation and suppresses only that pointer click", () => {
    const view = mountList({
      slot: "acc1",
      dialogs: [makeDialog({ id: 101, title: "Alpha" }), makeDialog({ id: 202, title: "Beta" })],
    });
    const first = view.target.querySelectorAll<HTMLButtonElement>(".dialog")[0];
    const pointer = (type: string, pointerId: number, x: number, y: number) =>
      new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId, pointerType: "mouse", button: 0,
        clientX: x, clientY: y, detail: 1,
      });
    try {
      first.dispatchEvent(pointer("pointerdown", 71, 40, 20));
      window.dispatchEvent(pointer("pointermove", 71, 40, 28));
      // The cancelled recognizer retains pointerup, but removes pointermove.
      window.dispatchEvent(pointer("pointermove", 71, 40, 40));
      window.dispatchEvent(pointer("pointerup", 71, 40, 40));
      first.dispatchEvent(pointer("click", 71, 40, 40));
      expect(view.onopen).not.toHaveBeenCalled();

      first.dispatchEvent(pointer("pointerdown", 72, 40, 20));
      window.dispatchEvent(pointer("pointerup", 72, 40, 20));
      first.dispatchEvent(pointer("click", 72, 40, 20));
      expect(view.onopen).toHaveBeenCalledTimes(1);
      expect(view.onopen.mock.calls[0][0].id).toBe(101);
    } finally {
      view.unmount();
    }
  });

  it.each(["Escape", "blur"])("cancels active drag on %s without saving to localStorage", async (reason) => {
    vi.useFakeTimers();
    const dialogs = [
      makeDialog({ id: 101, title: "Alpha" }),
      makeDialog({ id: 202, title: "Beta" }),
    ];
    const view = mountList({ slot: "acc1", dialogs });
    const stage = view.target.querySelector<HTMLElement>(".list-stage")!;
    const viewport = view.target.querySelector<HTMLElement>(".viewport")!;
    stage.getBoundingClientRect = () =>
      ({ left: 0, right: 320, width: 320, top: 0, bottom: 400, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    viewport.getBoundingClientRect = () =>
      ({ left: 0, right: 320, width: 320, top: 0, bottom: 400, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    const firstBtn = view.target.querySelectorAll<HTMLButtonElement>(".dialog")[0];
    firstBtn.getBoundingClientRect = () =>
      ({ left: 6, right: 314, width: 308, top: 0, bottom: 66, height: 66, x: 6, y: 0, toJSON: () => ({}) }) as DOMRect;

    firstBtn.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true, cancelable: true, pointerId: 3, pointerType: "mouse", button: 0,
        clientX: 40, clientY: 20,
      }),
    );
    await vi.advanceTimersByTimeAsync(270);
    flushSync();
    expect(view.target.querySelector(".drag-ghost")).not.toBeNull();

    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true, cancelable: true, pointerId: 3, pointerType: "mouse", button: 0,
        clientX: 40, clientY: 86,
      }),
    );
    flushSync();

    window.dispatchEvent(reason === "blur" ? new Event("blur") : new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    flushSync();

    expect(view.target.querySelector(".drag-ghost")).toBeNull();
    expect(localStorage.getItem(chatOrderKey("acc1", 0))).toBeNull();
    expect(
      [...view.target.querySelectorAll<HTMLElement>(".dialog .title")].map((el) => el.textContent?.trim()),
    ).toEqual(["Alpha", "Beta"]);

    view.unmount();
  });
});

describe("DialogList folder gear button and 3s hold-to-reorder", () => {
  let prevPosition: typeof settings.folderPosition;
  beforeEach(() => {
    prevPosition = settings.folderPosition;
  });
  afterEach(() => {
    settings.folderPosition = prevPosition;
    vi.useRealTimers();
  });

  it("renders the app settings gear below the side folder rail and folder manage gear in top mode", () => {
    settings.folderPosition = "side";
    const onopensettings = vi.fn();
    const sideView = mountList({
      slot: "acc1",
      folders: [makeFolder(12)],
      onmanagefolders: vi.fn(),
      onopensettings,
    });
    expect(sideView.target.querySelector(".folders-wrap.side .folders-manage-btn")).toBeNull();
    const sideSettings = sideView.target.querySelector<HTMLButtonElement>('.side-rail > button.side-settings-btn[aria-label="Настройки"]');
    expect(sideSettings).not.toBeNull();
    sideSettings!.click();
    flushSync();
    expect(onopensettings).toHaveBeenCalledTimes(1);
    sideView.unmount();

    settings.folderPosition = "top";
    const onmanageTop = vi.fn();
    const topView = mountList({
      slot: "acc1",
      folders: [makeFolder(12)],
      onmanagefolders: onmanageTop,
    });
    const topGear = topView.target.querySelector<HTMLButtonElement>('button[aria-label="Настроить папки"]');
    expect(topGear).not.toBeNull();
    expect(topGear!.classList.contains("top")).toBe(true);
    topGear!.click();
    flushSync();
    expect(onmanageTop).toHaveBeenCalledTimes(1);
    topView.unmount();
  });

  it("reorders custom folders and persists after 3000ms hold, but not when released early", async () => {
    vi.useFakeTimers();
    settings.folderPosition = "side";
    const onreorderfolders = vi.fn();
    const view = mountList({
      slot: "acc1",
      folders: [makeFolder(12), makeFolder(34)],
      onreorderfolders,
    });

    const getFolderLabels = () =>
      [...view.target.querySelectorAll<HTMLElement>(".folders.side .tab .tab-label")].map((el) =>
        el.textContent?.trim(),
      );
    expect(getFolderLabels()).toEqual(["Все чаты", "Folder 12", "Folder 34"]);

    const tab12 = tabNamed(view.target, "Folder 12");
    const tab34 = tabNamed(view.target, "Folder 34");
    tab12.getBoundingClientRect = () =>
      ({ left: 6, right: 70, width: 64, top: 60, bottom: 112, height: 52, x: 6, y: 60, toJSON: () => ({}) }) as DOMRect;
    tab34.getBoundingClientRect = () =>
      ({ left: 6, right: 70, width: 64, top: 116, bottom: 168, height: 52, x: 6, y: 116, toJSON: () => ({}) }) as DOMRect;
    const hitTest = vi.spyOn(document, "elementFromPoint").mockImplementation((_x, y) =>
      y >= 116 && y < 168 ? tab34 : y >= 60 && y < 112 ? tab12 : null,
    );

    // 1. Releasing before 3000ms does NOT reorder.
    tab12.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 10,
        pointerType: "mouse",
        button: 0,
        clientX: 38,
        clientY: 86,
      }),
    );
    await vi.advanceTimersByTimeAsync(2500);
    flushSync();
    expect(tab12.classList.contains("folder-hold-charging")).toBe(true);
    expect(tab12.classList.contains("folder-dragging")).toBe(false);

    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        pointerId: 10,
        pointerType: "mouse",
        button: 0,
        clientX: 38,
        clientY: 142,
      }),
    );
    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        pointerId: 10,
        pointerType: "mouse",
        button: 0,
        clientX: 38,
        clientY: 142,
      }),
    );
    flushSync();
    expect(onreorderfolders).not.toHaveBeenCalled();
    expect(localStorage.getItem(folderOrderKey("acc1"))).toBeNull();
    expect(getFolderLabels()).toEqual(["Все чаты", "Folder 12", "Folder 34"]);

    // 2. Holding for 3000ms activates reorder, drags onto Folder 34, commits & persists.
    tab12.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 11,
        pointerType: "mouse",
        button: 0,
        clientX: 38,
        clientY: 86,
      }),
    );
    await vi.advanceTimersByTimeAsync(3000);
    flushSync();
    expect(tab12.classList.contains("folder-dragging")).toBe(true);

    window.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        pointerId: 11,
        pointerType: "mouse",
        button: 0,
        clientX: 38,
        clientY: 142,
      }),
    );
    flushSync();
    expect(tab34.classList.contains("folder-drop-after")).toBe(true);

    window.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        pointerId: 11,
        pointerType: "mouse",
        button: 0,
        clientX: 38,
        clientY: 142,
      }),
    );
    tab12.click();
    flushSync();

    expect(onreorderfolders).toHaveBeenCalledTimes(1);
    expect(onreorderfolders).toHaveBeenCalledWith([34, 12]);
    expect(JSON.parse(localStorage.getItem(folderOrderKey("acc1")) ?? "[]")).toEqual([34, 12]);
    expect(getFolderLabels()).toEqual(["Все чаты", "Folder 34", "Folder 12"]);

    // 3. A drag that leaves the folder strip after hovering a target is canceled.
    tab34.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 12, pointerType: "mouse", button: 0, clientX: 38, clientY: 142 }));
    await vi.advanceTimersByTimeAsync(3000);
    window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerId: 12, pointerType: "mouse", button: 0, clientX: 38, clientY: 86 }));
    window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerId: 12, pointerType: "mouse", button: 0, clientX: 400, clientY: 400 }));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 12, pointerType: "mouse", button: 0, clientX: 400, clientY: 400 }));
    flushSync();
    expect(onreorderfolders).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(folderOrderKey("acc1")) ?? "[]")).toEqual([34, 12]);

    hitTest.mockRestore();
    await vi.advanceTimersByTimeAsync(1);
    view.unmount();
  });

  it("ignores middle-click on folder tabs and lets long-touch reorder instead of opening context menu (#28)", async () => {
    vi.useFakeTimers();
    const folders: Folder[] = [
      { id: 12, title: "Folder 12", emoticon: null, contacts: true, nonContacts: false, groups: false, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: false, include: [], pinnedPeers: [], exclude: [] },
      { id: 34, title: "Folder 34", emoticon: null, contacts: false, nonContacts: false, groups: true, channels: false, bots: false, excludeMuted: false, excludeRead: false, excludeArchived: false, include: [], pinnedPeers: [], exclude: [] },
    ];
    const oneditfolder = vi.fn();
    const onreorderfolders = vi.fn();
    const view = mountList({
      folders,
      slot: "acc1",
      oneditfolder,
      onreorderfolders,
    });
    const tab12 = view.target.querySelector<HTMLButtonElement>('.tab[data-folder-id="12"]')!;
    expect(tab12).not.toBeNull();

    // 1. Middle-click must NOT show hold/charge indicator or start reorder drag.
    tab12.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 21, pointerType: "mouse", button: 1, clientX: 20, clientY: 20 }));
    await vi.advanceTimersByTimeAsync(600);
    flushSync();
    expect(tab12.classList.contains("folder-hold-charging")).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    flushSync();
    expect(tab12.classList.contains("folder-dragging")).toBe(false);
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 21, button: 1 }));

    // 2. Long-touch synthetic contextmenu must NOT cancel reorder or call oneditfolder.
    tab12.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 22, pointerType: "touch", button: 0, clientX: 20, clientY: 20 }));
    await vi.advanceTimersByTimeAsync(500);
    const touchCtx = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    tab12.dispatchEvent(touchCtx);
    expect(touchCtx.defaultPrevented).toBe(true);
    expect(oneditfolder).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2600);
    flushSync();
    expect(tab12.classList.contains("folder-dragging")).toBe(true);
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 22, button: 0 }));

    // 3. Mouse right-click contextmenu still opens the folder editor normally.
    tab12.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    expect(oneditfolder).toHaveBeenCalledWith(12);

    await vi.advanceTimersByTimeAsync(1);
    view.unmount();
  });

  it("uses folder pinnedPeers order even with unlimitedPins and manualOrder, ignoring global pins (#015, #016)", () => {
    const dialogs: Dialog[] = [
      makeDialog({ id: 1, title: "GlobalPin", pinned: true, localPinOrder: 99, lastDate: 500 }),
      makeDialog({ id: 2, title: "FolderPinSecond", pinned: false, localPinOrder: 10, lastDate: 400 }),
      makeDialog({ id: 3, title: "FolderPinFirst", pinned: false, localPinOrder: 1, lastDate: 300 }),
      makeDialog({ id: 4, title: "Regular", pinned: false, localPinOrder: 0, lastDate: 200 }),
    ];
    const workFolder: Folder = {
      ...makeFolder(12),
      include: [1, 4],
      pinnedPeers: [3, 2],
    };
    localStorage.setItem("project_alpha.chatOrder:acc1:12", JSON.stringify([4, 1, 2, 3]));
    let visible: Dialog[] = [];
    const view = mountList({
      slot: "acc1",
      dialogs,
      folders: [workFolder],
      unlimitedPins: true,
      onvisiblechange: (rows: Dialog[]) => {
        visible = rows;
      },
    });
    tabNamed(view.target, "Folder 12").click();
    flushSync();
    // Folder pins [3, 2] MUST come first in exact folder.pinnedPeers order (NOT localPinOrder),
    // and manualOrder applies only to the non-folder-pinned remainder [4, 1] (global pin 1 does NOT outrank!).
    expect(visible.map((d) => d.id)).toEqual([3, 2, 4, 1]);
    view.unmount();
  });

  it("reuses story expiry and folder rules while live rows and archive flags change", () => {
    const expires = vi.fn(() => 1_700_000_100);
    const included = vi.fn(() => [7]);
    const peer = makeDialog({ id: 7, archived: false, unread: 1, photoId: "fresh" });
    const stories: PeerStoryGroup[] = [{
      peerId: 7, title: "Peer", username: null, archived: false, maxReadId: 0, unreadCount: 0, photoId: "old",
      items: [{ id: 1, peerId: 7, date: 1_699_999_900, get expireDate() { return expires(); },
        caption: "", kind: "photo", duration: 0, pinned: false, closeFriends: false, noforwards: false,
        out: false, viewsCount: null }],
    }];
    const resolve = prepareStories(stories, 1_700_000_000);
    const live = resolve([peer]);
    expect(live[0].photoId).toBe("fresh");
    expect(resolve([{ ...peer, unread: 2 }])).toBe(live);
    expect(resolve([])[0].photoId).toBe("old");
    expect(prepareStories(stories, 1_700_000_100)([peer])).toEqual([]);
    const view = mountList({
      dialogs: [peer],
      folders: [{ ...makeFolder(1), get include() { return included(); } }],
      stories,
      onopenstory: vi.fn(),
    });
    expect(view.target.querySelector(".story-pill.unread")).not.toBeNull();
    expect(expires).toHaveBeenCalled();
    expect(included).toHaveBeenCalled();
    expires.mockClear();
    included.mockClear();
    view.rows.current = [{ ...peer, lastText: "New message" }];
    flushSync();
    view.rows.current = [{ ...peer, archived: true, unread: 0 }];
    flushSync();
    expect(view.target.querySelector(".story-pill")).toBeNull();
    expect(view.target.querySelector(".archive-row.has-unread-stories")).not.toBeNull();
    expect(expires).not.toHaveBeenCalled();
    expect(included).not.toHaveBeenCalled();
    view.unmount();
  });

  it("hides archived stories from main strip, renders real Avatar in story rings, and outlines Archive only for unmuted archived stories", () => {
    const nowSec = 10_000;
    const dialogs: Dialog[] = [
      makeDialog({ id: 101, title: "MainUser", photoId: "p101", archived: false, muted: false }),
      makeDialog({ id: 102, title: "ArchivedUnmuted", photoId: "p102", archived: true, muted: false }),
      makeDialog({ id: 103, title: "ArchivedMuted", photoId: "p103", archived: true, muted: true }),
    ];
    const mkStory = (peerId: number, title: string, unreadCount: number, photoId: string | null) => ({
      peerId,
      title,
      username: null,
      photoId,
      archived: peerId !== 101,
      muted: peerId === 103,
      storiesHidden: false,
      maxReadId: unreadCount > 0 ? 0 : 1,
      unreadCount,
      items: [
        {
          id: 1,
          peerId,
          date: nowSec - 60,
          expireDate: nowSec + 3600,
          caption: "",
          kind: "photo" as const,
          duration: 0,
          pinned: false,
          closeFriends: false,
          noforwards: false,
          out: false,
          viewsCount: null,
        },
      ],
    });

    const onopenstory = vi.fn();
    const view = mountList({
      slot: "acc1",
      dialogs,
      now: nowSec,
      stories: [
        mkStory(101, "MainUser", 1, "p101"),
        mkStory(102, "ArchivedUnmuted", 1, "p102"),
        mkStory(103, "ArchivedMuted", 1, "p103"),
        { ...mkStory(104, "UnknownArchivePeer", 1, "p104"), archived: null },
      ],
      onopenstory,
    });

    // Main strip must show ONLY known non-archived story (MainUser) with an Avatar inside .story-ring.
    const mainPills = [...view.target.querySelectorAll<HTMLButtonElement>(".stories-strip .story-pill")];
    expect(mainPills.map((b) => b.title)).toEqual(["MainUser"]);
    expect(mainPills[0].querySelector(".story-ring .avatar")).not.toBeNull();

    // Archive chip must be outlined because ArchivedUnmuted has active unmuted story.
    const archiveBtn = view.target.querySelector<HTMLButtonElement>(".archive-row");
    expect(archiveBtn).not.toBeNull();
    expect(archiveBtn!.classList.contains("has-stories")).toBe(true);
    expect(archiveBtn!.classList.contains("has-unread-stories")).toBe(true);

    // Clicking the main story passes scope "main".
    mainPills[0].click();
    expect(onopenstory).toHaveBeenCalledWith(101, "main");
    view.unmount();

    // When all archived stories are muted, Archive chip must NOT have .has-stories.
    const mutedOnlyView = mountList({
      slot: "acc1",
      dialogs,
      now: nowSec,
      stories: [mkStory(101, "MainUser", 0, "p101"), mkStory(103, "ArchivedMuted", 1, "p103")],
      onopenstory,
    });
    const mutedArchiveBtn = mutedOnlyView.target.querySelector<HTMLButtonElement>(".archive-row");
    expect(mutedArchiveBtn).not.toBeNull();
    expect(mutedArchiveBtn!.classList.contains("has-stories")).toBe(false);
    mutedOnlyView.unmount();

    // Inside Archive view, archived stories appear and pass scope "archive".
    const archiveView = mountList({
      slot: "acc1",
      dialogs,
      now: nowSec,
      showArchive: true,
      stories: [mkStory(101, "MainUser", 1, "p101"), mkStory(102, "ArchivedUnmuted", 1, "p102")],
      onopenstory,
    });
    const archPills = [...archiveView.target.querySelectorAll<HTMLButtonElement>(".stories-strip .story-pill")];
    expect(archPills.map((b) => b.title)).toEqual(["ArchivedUnmuted"]);
    archPills[0].click();
    expect(onopenstory).toHaveBeenCalledWith(102, "archive");
    archiveView.unmount();
  });

  it("never lets an unverified placeholder live dialog override authoritative archived/muted story metadata", () => {
    const nowSec = 10_000;
    // Placeholder live dialogs carry default archived=false, muted=false.
    const dialogs: Dialog[] = [
      makeDialog({ id: 201, title: "PlaceholderArchivedMuted", photoId: null, archived: false, muted: false }),
      makeDialog({ id: 202, title: "PlaceholderUnknown", photoId: null, archived: false, muted: false }),
    ];
    const mkItem = (peerId: number, expireDate: number) => ({
      id: 1,
      peerId,
      date: nowSec - 60,
      expireDate,
      caption: "",
      kind: "photo" as const,
      duration: 0,
      pinned: false,
      closeFriends: false,
      noforwards: false,
      out: false,
      viewsCount: null,
    });

    const view = mountList({
      slot: "acc1",
      dialogs,
      now: nowSec,
      stories: [
        {
          peerId: 201,
          title: "PlaceholderArchivedMuted",
          username: null,
          photoId: "stale-photo",
          archived: true,
          muted: true,
          storiesHidden: false,
          maxReadId: 0,
          unreadCount: 1,
          items: [mkItem(201, nowSec + 3600)],
        },
        {
          peerId: 202,
          title: "PlaceholderUnknown",
          username: null,
          photoId: null,
          archived: null,
          muted: false,
          storiesHidden: false,
          maxReadId: 0,
          unreadCount: 1,
          items: [mkItem(202, nowSec + 3600)],
        },
      ],
    });

    // Neither peer may leak into the main strip.
    expect(view.target.querySelectorAll(".stories-strip .story-pill").length).toBe(0);
    // Archive chip still appears (because archiveHasAnyStories is true even when archivedCount === 0),
    // and must NOT acquire .has-stories because authoritative remote metadata says muted: true.
    const archiveBtn = view.target.querySelector<HTMLButtonElement>(".archive-row");
    expect(archiveBtn).not.toBeNull();
    expect(archiveBtn!.classList.contains("has-stories")).toBe(false);
    view.unmount();

    // Once authoritatively unmuted, Archive chip acquires .has-stories.
    const unmutedView = mountList({
      slot: "acc1",
      dialogs,
      now: nowSec,
      stories: [
        {
          peerId: 201,
          title: "PlaceholderArchivedMuted",
          username: null,
          photoId: null,
          archived: true,
          muted: false,
          storiesHidden: false,
          maxReadId: 0,
          unreadCount: 1,
          items: [mkItem(201, nowSec + 3600)],
        },
      ],
    });
    const unmutedArchiveBtn = unmutedView.target.querySelector<HTMLButtonElement>(".archive-row");
    expect(unmutedArchiveBtn).not.toBeNull();
    expect(unmutedArchiveBtn!.classList.contains("has-stories")).toBe(true);
    unmutedView.unmount();
  });
});

describe("W05 dialog row hierarchy, pinned divider, folders, and scroll anchor", () => {
  it("renders a single pinned divider only after the last contiguous pinned row", () => {
    const dialogs = [
      makeDialog({ id: 1, title: "Pin 1", pinned: true }),
      makeDialog({ id: 2, title: "Pin 2", pinned: true }),
      makeDialog({ id: 3, title: "Regular 1", pinned: false }),
      makeDialog({ id: 4, title: "Regular 2", pinned: false }),
    ];
    const view = mountList({ slot: "w05-pins", dialogs });
    const dividers = [...view.target.querySelectorAll<HTMLElement>(".dialog.pinned-last")];
    expect(dividers).toHaveLength(1);
    expect(dividers[0].dataset.dialogId).toBe("2");
    view.unmount();

    // No divider when all rows are pinned (no unpinned rows follow).
    const allPinned = mountList({
      slot: "w05-all-pins",
      dialogs: [makeDialog({ id: 1, title: "Pin 1", pinned: true })],
    });
    expect(allPinned.target.querySelectorAll(".dialog.pinned-last")).toHaveLength(0);
    allPinned.unmount();

    // Folder scope uses folder pinnedPeers, not global pinned.
    const folder: Folder = {
      ...makeFolder(50),
      title: "Work",
      pinnedPeers: [3],
    };
    const folderView = mountList({ slot: "w05-fpins", folders: [folder], dialogs });
    tabNamed(folderView.target, "Work").click();
    flushSync();
    const folderDividers = [...folderView.target.querySelectorAll<HTMLElement>(".dialog.pinned-last")];
    expect(folderDividers).toHaveLength(1);
    expect(folderDividers[0].dataset.dialogId).toBe("3");
    folderView.unmount();
  });

  it("separates row metadata zones, distinguishes draft/muted/pinned/999+, and caps large folder badges", () => {
    const dialogs = [
      makeDialog({
        id: 10,
        title: "Очень длинное название группы с одинаковым именем",
        kind: "group",
        lastOutgoing: true,
        lastId: 5,
        readOutbox: 5,
        unread: 1500,
        unreadReactions: 2,
        muted: true,
        pinned: true,
      }),
      makeDialog({
        id: 11,
        title: "Очень длинное название группы с одинаковым именем",
        kind: "user",
        lastText: "Привет",
      }),
      makeDialog({
        id: 12,
        kind: "group",
        lastOutgoing: true,
        lastId: 6,
        readOutbox: 5,
      }),
    ];
    const view = mountList({
      slot: "w05-meta",
      dialogs,
      drafts: { 11: "Черновой ответ" },
    });

    const row10 = view.target.querySelector<HTMLElement>('.dialog[data-dialog-id="10"]')!;
    expect(row10.querySelector(".meta-top .date")).not.toBeNull();
    expect(row10.querySelector('.meta-top .ticks[role="img"][aria-label="Прочитано"]')).not.toBeNull();
    const row12 = view.target.querySelector<HTMLElement>('.dialog[data-dialog-id="12"]')!;
    expect(row12.querySelector('.meta-top .ticks[role="img"][aria-label="Отправлено"]')).not.toBeNull();
    expect(row10.querySelector(".meta-bottom .unread")?.textContent?.trim()).toBe("999+");
    expect(row10.querySelector(".meta-bottom .reaction-badge")).not.toBeNull();
    expect(row10.querySelector(".meta-bottom .pin")).not.toBeNull();
    expect(row10.querySelector(".title-group .muted-icon")).not.toBeNull();

    const row11 = view.target.querySelector<HTMLElement>('.dialog[data-dialog-id="11"]')!;
    expect(row11.querySelector(".preview .draft")?.textContent).toContain("Черновик:");
    expect(row11.querySelector(".preview")?.textContent).toContain("Черновой ответ");
    expect(row11.querySelector(".meta-top .ticks")).toBeNull();
    view.unmount();

    // Channels show the date above a muted time with seconds without changing virtual row geometry.
    const previousDensity = settings.listDensity;
    const previousScale = settings.textScalePct;
    const timestamp = 1_750_000_020;
    try {
      settings.listDensity = "compact";
      settings.textScalePct = 100;
      setShowSeconds(true);
      const channelView = mountList({
        slot: "w05-channel-meta",
        dialogs: [makeDialog({ id: 12, kind: "channel", lastDate: timestamp })],
      });
      const channelRow = channelView.target.querySelector<HTMLElement>('.dialog[data-dialog-id="12"]')!;
      const channelDate = channelRow.querySelector<HTMLElement>(".meta-top.channel-meta .date");
      const channelTime = channelRow.querySelector<HTMLElement>(".meta-top.channel-meta .channel-time");
      expect(channelDate?.textContent?.trim()).toBe(formatShortDate(timestamp));
      expect(channelTime?.textContent?.trim()).toBe(formatTime(timestamp));
      expect(channelTime?.textContent?.trim()).toMatch(/^\d{2}:\d{2}:\d{2}$/);
      expect(channelRow.querySelector(".meta-top .ticks")).toBeNull();
      expect(channelRow.closest(".row")?.getAttribute("style")).toContain("height: 54px");
      setShowSeconds(false);
      flushSync();
      expect(channelTime?.textContent?.trim()).toMatch(/^\d{2}:\d{2}$/);
      expect(channelRow.closest(".row")?.getAttribute("style")).toContain("height: 54px");
      channelView.unmount();
    } finally {
      setShowSeconds(false);
      settings.listDensity = previousDensity;
      settings.textScalePct = previousScale;
    }

    // Folder tab exposes full title & unread count in aria-label and caps >999 as 999+.
    const manyUnread = Array.from({ length: 1005 }, (_, i) =>
      makeDialog({ id: 1000 + i, title: `Chat ${i}`, unread: 1 }),
    );
    const longFolder: Folder = { ...makeFolder(77), title: "Нейросети и инструменты" };
    const prevPos = settings.folderPosition;
    settings.folderPosition = "side";
    try {
      const fView = mountList({ slot: "w05-fbadge", folders: [longFolder], dialogs: manyUnread });
      const tab = fView.target.querySelector<HTMLButtonElement>('.tab[data-folder-id="77"]')!;
      expect(tab.title).toBe("Нейросети и инструменты");
      expect(tab.getAttribute("aria-label")).toBe("Нейросети и инструменты, непрочитанных: 999+");
      expect(tab.querySelector(".tab-badge")?.textContent?.trim()).toBe("999+");
      fView.unmount();
    } finally {
      settings.folderPosition = prevPos;
    }
  });

  it("preserves the top visible dialog anchor when rowHeight changes", async () => {
    const prevScale = settings.textScalePct;
    const prevDensity = settings.listDensity;
    try {
      settings.textScalePct = 100;
      settings.listDensity = "comfortable";
      const dialogs = Array.from({ length: 60 }, (_, i) =>
        makeDialog({ id: 1 + i, title: `Dialog ${i + 1}` }),
      );
      const view = mountList({ slot: "w05-anchor", dialogs });
      const viewport = view.target.querySelector<HTMLElement>(".list-stage .viewport")!;
      Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 60 * 66 });
      viewport.scrollTop = 10 * 66; // anchored at row index 10

      settings.listDensity = "compact"; // 66 -> 54px
      flushSync();
      Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 60 * 54 });
      await settle();
      expect(viewport.scrollTop).toBe(10 * 54);
      view.unmount();
    } finally {
      settings.textScalePct = prevScale;
      settings.listDensity = prevDensity;
    }
  });
});

describe("W04 Ghost Mode header button wiring", () => {
  const mountGhost = (
    privacy: ReturnType<typeof makeSettings> | null,
    slot: string,
    onheaderHoldUnlock?: () => void,
  ) => {
    const target = document.createElement("div");
    document.body.append(target);
    const onquickToggleGhost = vi.fn();
    const component = mount(DialogList, {
      target,
      props: {
        dialogs: [],
        privacy,
        slot,
        activeId: null,
        now: 1_700_000_000,
        loading: false,
        error: "",
        online: true,
        onopen: vi.fn(),
        onend: vi.fn(),
        onmenu: vi.fn(),
        onmarkread: vi.fn(),
        oninfo: vi.fn(),
        onpin: vi.fn(),
        onunread: vi.fn(),
        onarchive: vi.fn(),
        onmute: vi.fn(),
        onopenmessage: vi.fn(),
        onclear: vi.fn(),
        ondelete: vi.fn(),
        onquickToggleGhost,
        onheaderHoldUnlock,
      },
    });
    flushSync();
    return {
      btn: target.querySelector<HTMLButtonElement>(".ghost-header-btn")!,
      onquickToggleGhost,
      unmount: () => unmount(component),
    };
  };

  it("disables toggle while loading or invalid slot, supports mixed partial state, and respects explicit false override", () => {
    // Loading state: disabled, "Проверяем…".
    const loading = mountGhost(null, "42");
    expect(loading.btn.getAttribute("aria-disabled")).toBe("true");
    expect(loading.btn.getAttribute("aria-pressed")).toBe("false");
    expect(loading.btn.title).toContain("Проверяем…");
    loading.btn.click();
    expect(loading.onquickToggleGhost).not.toHaveBeenCalled();
    loading.unmount();

    // Invalid slot: fails closed, never falls back to global.
    const invalid = mountGhost(makeSettings({ ghostRead: true, ghostTyping: true, ghostOnline: true }), "../bad");
    expect(invalid.btn.getAttribute("aria-disabled")).toBe("true");
    expect(invalid.btn.getAttribute("aria-pressed")).toBe("false");
    invalid.btn.click();
    expect(invalid.onquickToggleGhost).not.toHaveBeenCalled();
    invalid.unmount();

    // Partial (2 of 3): aria-pressed="mixed" + detail text.
    const partial = mountGhost(makeSettings({ ghostRead: false, ghostTyping: true, ghostOnline: true }), "42");
    expect(partial.btn.getAttribute("aria-pressed")).toBe("mixed");
    expect(partial.btn.classList.contains("partial")).toBe(true);
    expect(partial.btn.title).toContain("Частично · 2 из 3");
    expect(partial.btn.title).toContain("клик создаст локальные настройки");
    expect(partial.btn.getAttribute("aria-label")).toContain("сейчас действует значение по умолчанию");
    partial.btn.click();
    expect(partial.onquickToggleGhost).toHaveBeenCalledTimes(1);
    partial.unmount();

    // Explicit false account override wins over global true.
    const overridden = mountGhost(
      makeSettings({
        ghostRead: true,
        ghostTyping: true,
        ghostOnline: true,
        accountPrivacy: {
          "42": {
            ghostRead: false,
            ghostTyping: false,
            ghostOnline: false,
            markReadAfterSend: false,
            saveDeleted: true,
            saveTtl: false,
            cacheRemovedChats: false,
            spoilerChatIds: [],
          },
        },
      }),
      "42",
    );
    expect(overridden.btn.getAttribute("aria-pressed")).toBe("false");
    expect(overridden.btn.classList.contains("active")).toBe(false);
    expect(overridden.btn.classList.contains("partial")).toBe(false);
    expect(overridden.btn.title).toContain("Настройки этого аккаунта");
    expect(overridden.btn.getAttribute("aria-label")).toContain("Настройки этого аккаунта");
    overridden.unmount();
  });

  it("suppresses the drag release click and accepts the next independent pointer click once", () => {
    vi.useFakeTimers();
    const onheaderHoldUnlock = vi.fn();
    const view = mountGhost(makeSettings(), "42", onheaderHoldUnlock);
    const { btn, onquickToggleGhost } = view;
    const pointer = (type: string, pointerId: number, clientX: number) => {
      btn.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId, pointerType: "mouse", button: 0,
        clientX, clientY: 20,
      }));
    };
    try {
      pointer("pointerdown", 44, 20);
      pointer("pointermove", 44, 34);
      vi.advanceTimersByTime(3000);
      expect(onheaderHoldUnlock).not.toHaveBeenCalled();
      pointer("pointerup", 44, 34);
      // happy-dom does not synthesize the browser click after pointerup.
      btn.click();
      expect(onquickToggleGhost).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);

      pointer("pointerdown", 45, 34);
      pointer("pointerup", 45, 34);
      expect(onquickToggleGhost).not.toHaveBeenCalled();
      btn.click();
      expect(onquickToggleGhost).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(3000);
      expect(onheaderHoldUnlock).not.toHaveBeenCalled();
      expect(onquickToggleGhost).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("keeps the Ghost Mode quick toggle available while busy and discloses its account scope", () => {
    const target = document.createElement("div");
    document.body.append(target);
    const onquickToggleGhost = vi.fn();
    const component = mount(DialogList, {
      target,
      props: {
        dialogs: [],
        privacy: makeSettings({ ghostRead: false, ghostTyping: false, ghostOnline: false }),
        slot: "42",
        activeId: null,
        now: 1_700_000_000,
        loading: false,
        error: "",
        online: true,
        ghostQuickBusy: true,
        onopen: vi.fn(),
        onend: vi.fn(),
        onmenu: vi.fn(),
        onmarkread: vi.fn(),
        oninfo: vi.fn(),
        onpin: vi.fn(),
        onunread: vi.fn(),
        onarchive: vi.fn(),
        onmute: vi.fn(),
        onopenmessage: vi.fn(),
        onclear: vi.fn(),
        ondelete: vi.fn(),
        onquickToggleGhost,
      },
    });
    flushSync();
    const btn = target.querySelector<HTMLButtonElement>(".ghost-header-btn")!;
    expect(btn.getAttribute("aria-busy")).toBe("true");
    expect(btn.getAttribute("aria-disabled")).toBeNull();
    expect(btn.disabled).toBe(false);
    expect(btn.title).toContain("обновляем…");
    expect(btn.title).toContain("клик создаст локальные настройки");
    expect(btn.getAttribute("aria-label")).toContain("сейчас действует значение по умолчанию");
    btn.click();
    expect(onquickToggleGhost).toHaveBeenCalledTimes(1);
    btn.click();
    expect(onquickToggleGhost).toHaveBeenCalledTimes(2);
    unmount(component);
  });
});

describe("Wave 2 A3/C3/D1: archive swipe, action tray, drop guards, and masking", () => {
  const makePtr = (type: string, x: number, y: number, pointerId = 7) => {
    const evt = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(evt, "clientX", { value: x });
    Object.defineProperty(evt, "clientY", { value: y });
    Object.defineProperty(evt, "pointerId", { value: pointerId });
    Object.defineProperty(evt, "button", { value: 0 });
    Object.defineProperty(evt, "isPrimary", { value: true });
    return evt;
  };

  async function flush() {
    flushSync();
    await tick();
    flushSync();
  }

  function mountWave2(overrides: Record<string, unknown> = {}) {
    const target = document.createElement("div");
    document.body.append(target);
    const onarchive = vi.fn().mockResolvedValue(true);
    const onpin = vi.fn();
    const onmute = vi.fn();
    const onopen = vi.fn();
    const onaddtofolder = vi.fn();
    const onmovetofolder = vi.fn();
    const onarchivechange = vi.fn();
    const component = mount(DialogList, {
      target,
      props: {
        dialogs: [
          makeDialog({ id: 1, title: "Alpha Chat", unread: 1200, presence: { kind: "online", at: 1_700_000_060 }, lastDate: 1_700_000_000 }),
          makeDialog({ id: 2, title: "Beta Chat", presence: { kind: "online", at: 1_700_000_060 }, lastDate: 1_700_000_000 }),
          makeDialog({ id: 3, title: "Gamma Chat", presence: { kind: "online", at: 1_700_000_060 }, lastDate: 1_700_000_000 }),
          makeDialog({ id: 4, title: "Delta Chat", presence: { kind: "online", at: 1_700_000_060 }, lastDate: 1_700_000_000 }),
        ],
        slot: "42",
        activeId: null,
        now: 1_700_000_000,
        loading: false,
        error: "",
        online: true,
        showArchive: false,
        onopen,
        onend: vi.fn(),
        onmenu: vi.fn(),
        onmarkread: vi.fn(),
        oninfo: vi.fn(),
        onpin,
        onunread: vi.fn(),
        onarchive,
        onmute,
        onopenmessage: vi.fn(),
        onclear: vi.fn(),
        ondelete: vi.fn(),
        onaddtofolder,
        onmovetofolder,
        onarchivechange,
        ...overrides,
      },
    });
    flushSync();
    return {
      target,
      component,
      onarchive,
      onpin,
      onmute,
      onopen,
      onaddtofolder,
      onmovetofolder,
      onarchivechange,
      cleanup: () => {
        unmount(component);
        target.remove();
      },
    };
  }

  function pinRowRect(row: HTMLElement, width = 360) {
    row.getBoundingClientRect = () => ({
      left: 0, top: 0, right: width, bottom: 66, width, height: 66, x: 0, y: 0, toJSON: () => {},
    });
  }

  it("archives on right swipe >= threshold (80px @ 360px), ignores 10/63px & pull-back, and unarchives in archive mode", async () => {
    const view = mountWave2();
    try {
      const row = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
      pinRowRect(row, 360);

      for (const dx of [10, 63]) {
        row.dispatchEvent(makePtr("pointerdown", 100, 20));
        window.dispatchEvent(makePtr("pointermove", 100 + dx, 20));
        window.dispatchEvent(makePtr("pointerup", 100 + dx, 20));
        await flush();
      }
      expect(view.onarchive).not.toHaveBeenCalled();

      // Pull-back from 110 -> 63 px stays below hysteresis and does NOT archive.
      row.dispatchEvent(makePtr("pointerdown", 100, 20));
      window.dispatchEvent(makePtr("pointermove", 210, 20));
      window.dispatchEvent(makePtr("pointermove", 163, 20));
      window.dispatchEvent(makePtr("pointerup", 163, 20));
      await flush();
      expect(view.onarchive).not.toHaveBeenCalled();

      // 80 px commits archive.
      row.dispatchEvent(makePtr("pointerdown", 100, 20));
      window.dispatchEvent(makePtr("pointermove", 180, 20));
      window.dispatchEvent(makePtr("pointerup", 180, 20));
      await flush();
      expect(view.onarchive).toHaveBeenCalledTimes(1);
      expect(view.onarchive.mock.calls[0][1]).toBe(true);
    } finally {
      view.cleanup();
    }

    // Archive mode: sole archived chat can be returned with identical right-swipe threshold.
    const archView = mountWave2({
      showArchive: true,
      dialogs: [makeDialog({ id: 9, title: "Sole Archived", archived: true })],
    });
    try {
      const row = archView.target.querySelector<HTMLButtonElement>('[data-dialog-id="9"]')!;
      pinRowRect(row, 360);
      row.dispatchEvent(makePtr("pointerdown", 100, 20));
      window.dispatchEvent(makePtr("pointermove", 180, 20));
      window.dispatchEvent(makePtr("pointerup", 180, 20));
      await flush();
      expect(archView.onarchive).toHaveBeenCalledTimes(1);
      expect(archView.onarchive.mock.calls[0][1]).toBe(false);
    } finally {
      archView.cleanup();
    }
  });

  it("shows accessible retry banner on archive failure and retries cleanly", async () => {
    let fail!: (result: boolean) => void;
    const onarchive = vi.fn().mockResolvedValueOnce(false)
      .mockReturnValueOnce(new Promise<boolean>(resolve => { fail = resolve; })).mockResolvedValueOnce(true);
    const view = mountWave2({ onarchive });
    try {
      const row = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
      pinRowRect(row, 360);
      row.dispatchEvent(makePtr("pointerdown", 100, 20));
      window.dispatchEvent(makePtr("pointermove", 190, 20));
      window.dispatchEvent(makePtr("pointerup", 190, 20));
      await flush();
      await new Promise((r) => setTimeout(r, 0));
      await flush();

      const alert = view.target.querySelector<HTMLElement>(".archive-failure-banner[role='alert']");
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Не удалось архивировать");

      const retryBtn = [...alert!.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent?.trim() === "Повторить",
      )!;
      retryBtn.focus();
      retryBtn.click();
      await flush();
      expect(retryBtn.getAttribute("aria-busy")).toBe("true");
      retryBtn.click();
      fail(false);
      await settle();
      expect(document.activeElement).toBe(retryBtn);
      expect(retryBtn.textContent).toContain("Повторить");
      retryBtn.click();
      await flush();
      await new Promise((r) => setTimeout(r, 0));
      await flush();
      expect(onarchive).toHaveBeenCalledTimes(3);
      expect(view.target.querySelector(".archive-failure-banner")).toBeNull();
    } finally {
      view.cleanup();
    }
  });

  it("keeps archive failure visible after the failed chat leaves the loaded page", async () => {
    const onarchive = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { render } = await import("@testing-library/svelte");
    const rendered = render(DialogList, { props: {
      dialogs: [makeDialog({ id: 1, title: "Alpha Chat" }), makeDialog({ id: 2, title: "Beta Chat" })],
      slot: "42", activeId: null, now: 1_700_000_000, loading: false, error: "", online: true,
      onopen: vi.fn(), onend: vi.fn(), onmenu: vi.fn(), onmarkread: vi.fn(), oninfo: vi.fn(), onpin: vi.fn(),
      onunread: vi.fn(), onarchive, onmute: vi.fn(), onopenmessage: vi.fn(), onclear: vi.fn(), ondelete: vi.fn(),
    }});
    try {
      const target = rendered.container as HTMLElement;
      const row = target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
      pinRowRect(row, 360);
      row.dispatchEvent(makePtr("pointerdown", 100, 20));
      window.dispatchEvent(makePtr("pointermove", 190, 20));
      window.dispatchEvent(makePtr("pointerup", 190, 20));
      await settle();
      await rendered.rerender({ dialogs: [makeDialog({ id: 2, title: "Beta Chat" })] });
      expect(target.querySelector(".archive-failure-banner[role='alert']")?.textContent).toContain("Не удалось архивировать");
      await rendered.rerender({ dialogs: [] });
      const banner = target.querySelector<HTMLElement>(".archive-failure-banner[role='alert']")!;
      expect(banner.textContent).toContain("Alpha Chat");
      expect(target.textContent).toContain("Чатов нет");
      banner.querySelector<HTMLButtonElement>("button")!.click();
      await settle();
      expect(onarchive).toHaveBeenCalledTimes(2);
      expect(onarchive).toHaveBeenLastCalledWith(expect.objectContaining({ id: 1, title: "Alpha Chat" }), true);
      expect(target.querySelector(".archive-failure-banner")).toBeNull();
    } finally {
      rendered.unmount();
    }
  });

  it("opens inline action tray on 40% left swipe with zero writes, and cancels on Escape and lostpointercapture", async () => {
    const view = mountWave2();
    try {
      const row = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
      pinRowRect(row, 360);

      // Left swipe -150px (>= 144px = 40% of 360px) opens action tray with ZERO writes.
      row.dispatchEvent(makePtr("pointerdown", 200, 20));
      window.dispatchEvent(makePtr("pointermove", 50, 20));
      window.dispatchEvent(makePtr("pointerup", 50, 20));
      await flush();
      expect(view.onarchive).not.toHaveBeenCalled();
      expect(view.onpin).not.toHaveBeenCalled();
      expect(view.onmute).not.toHaveBeenCalled();
      const tray = view.target.querySelector<HTMLElement>(".row-action-tray");
      expect(tray).not.toBeNull();

      // Escape closes tray BEFORE clearing selection or closing archive.
      const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      const handled = view.component.handleEscape(esc);
      expect(handled).toBe(true);
      await flush();
      expect(view.target.querySelector(".row-action-tray")).toBeNull();
      expect(view.onarchivechange).not.toHaveBeenCalled();

      // Re-open tray and click Pin.
      row.dispatchEvent(makePtr("pointerdown", 200, 20));
      window.dispatchEvent(makePtr("pointermove", 50, 20));
      window.dispatchEvent(makePtr("pointerup", 50, 20));
      await flush();
      const pinBtn = [...view.target.querySelectorAll<HTMLButtonElement>(".row-action-tray button")].find(
        (b) => b.textContent?.trim() === "Закрепить",
      )!;
      pinBtn.click();
      await flush();
      expect(view.onpin).toHaveBeenCalledTimes(1);

      // lostpointercapture cancels an active swipe without writing.
      const stage = view.target.querySelector<HTMLElement>(".list-stage")!;
      row.dispatchEvent(makePtr("pointerdown", 100, 20, 11));
      window.dispatchEvent(makePtr("pointermove", 190, 20, 11));
      stage.dispatchEvent(makePtr("lostpointercapture", 190, 20, 11));
      window.dispatchEvent(makePtr("pointerup", 190, 20, 11));
      await flush();
      expect(view.onarchive).not.toHaveBeenCalled();

      // Native pointer cancellation and window blur both retire the same gesture.
      row.dispatchEvent(makePtr("pointerdown", 100, 20, 12));
      window.dispatchEvent(makePtr("pointermove", 190, 20, 12));
      window.dispatchEvent(makePtr("pointercancel", 190, 20, 12));
      window.dispatchEvent(makePtr("pointerup", 190, 20, 12));
      await flush();
      expect(view.onarchive).not.toHaveBeenCalled();

      row.dispatchEvent(makePtr("pointerdown", 100, 20, 13));
      window.dispatchEvent(makePtr("pointermove", 190, 20, 13));
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(makePtr("pointerup", 190, 20, 13));
      await flush();
      expect(view.onarchive).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });

  it("masks Streamer Mode drag preview to count only and renders stacked avatars for normal multi-drag", async () => {
    const prevStreamer = settings.streamerMode;
    try {
      vi.useFakeTimers();
      settings.streamerMode = true;
      const maskedView = mountWave2();
      try {
        const row = maskedView.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
        pinRowRect(row, 360);
        row.dispatchEvent(makePtr("pointerdown", 100, 20));
        vi.advanceTimersByTime(300);
        await flush();
        const ghost = maskedView.target.querySelector<HTMLElement>(".drag-ghost");
        expect(ghost).not.toBeNull();
        expect(ghost?.textContent?.trim()).toBe("Чатов: 1");
        expect(ghost?.querySelector(".online")).toBeNull();
        expect(ghost?.querySelector(".date")).toBeNull();
        expect(ghost?.textContent).not.toContain("Alpha Chat");
      } finally {
        maskedView.cleanup();
      }

      settings.streamerMode = false;
      const multiView = mountWave2();
      try {
        const r1 = multiView.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
        const r2 = multiView.target.querySelector<HTMLButtonElement>('[data-dialog-id="2"]')!;
        const r3 = multiView.target.querySelector<HTMLButtonElement>('[data-dialog-id="3"]')!;
        const r4 = multiView.target.querySelector<HTMLButtonElement>('[data-dialog-id="4"]')!;
        for (const r of [r1, r2, r3, r4]) {
          pinRowRect(r, 360);
          r.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
        }
        await flush();
        r1.dispatchEvent(makePtr("pointerdown", 100, 20));
        window.dispatchEvent(makePtr("pointermove", 120, 20));
        await flush();
        const ghost = multiView.target.querySelector<HTMLElement>(".drag-ghost");
        expect(ghost).not.toBeNull();
        expect(ghost?.querySelectorAll(".drag-avatar-item")).toHaveLength(3);
        expect(ghost?.textContent).toContain("Чатов: 4");

        // Escape clears drag first, then next Escape clears selection (not closing archive).
        expect(multiView.component.handleEscape(new KeyboardEvent("keydown", { key: "Escape" }))).toBe(true);
        await flush();
        expect(multiView.target.querySelector(".drag-ghost")).toBeNull();
        expect(multiView.target.querySelector(".selection-toolbar")).not.toBeNull();
        expect(multiView.component.handleEscape(new KeyboardEvent("keydown", { key: "Escape" }))).toBe(true);
        await flush();
        expect(multiView.target.querySelector(".selection-toolbar")).toBeNull();
      } finally {
        multiView.cleanup();
      }
    } finally {
      settings.streamerMode = prevStreamer;
      vi.useRealTimers();
    }
  });

  it("caps unread badge at 999+ and renders empty folder state cleanly", () => {
    const view = mountWave2();
    try {
      const unread = view.target.querySelector<HTMLElement>('[data-dialog-id="1"] .unread');
      expect(unread?.textContent?.trim()).toBe("999+");
    } finally {
      view.cleanup();
    }

    const emptyView = mountWave2({ dialogs: [], folders: [makeFolder(5)] });
    try {
      expect(emptyView.target.textContent).toContain("Чатов нет");
    } finally {
      emptyView.cleanup();
    }
  });

  it("performs zero saveChatOrder or folder writes when dropped in void or foreign panel", async () => {
    vi.useFakeTimers();
    const prevElementFromPoint = document.elementFromPoint;
    const foreign = document.createElement("div");
    foreign.className = "foreign-panel";
    document.body.append(foreign);
    document.elementFromPoint = () => foreign;
    const view = mountWave2({ folders: [makeFolder(10)] });
    try {
      const row = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
      pinRowRect(row, 360);
      row.dispatchEvent(makePtr("pointerdown", 100, 20));
      vi.advanceTimersByTime(300);
      await flush();
      window.dispatchEvent(makePtr("pointermove", 900, 900));
      window.dispatchEvent(makePtr("pointerup", 900, 900));
      await flush();
      expect(localStorage.getItem(chatOrderKey("42", 0))).toBeNull();
      expect(view.onaddtofolder).not.toHaveBeenCalled();
      expect(view.onmovetofolder).not.toHaveBeenCalled();
    } finally {
      document.elementFromPoint = prevElementFromPoint;
      foreign.remove();
      view.cleanup();
      vi.useRealTimers();
    }
  });

  it("ignores a drop below the last row inside a taller viewport", async () => {
    vi.useFakeTimers();
    localStorage.removeItem(chatOrderKey("42", 0));
    const view = mountWave2();
    const viewport = view.target.querySelector<HTMLElement>(".viewport")!;
    const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(viewport);
    try {
      viewport.getBoundingClientRect = () => new DOMRect(0, 0, 360, 500);
      const row = view.target.querySelector<HTMLElement>('[data-dialog-id="1"]')!;
      pinRowRect(row);
      row.dispatchEvent(makePtr("pointerdown", 100, 20));
      vi.advanceTimersByTime(300);
      await flush();
      expect(view.target.querySelector(".drag-ghost")).not.toBeNull();
      window.dispatchEvent(makePtr("pointermove", 100, 86));
      await flush();
      expect(view.target.querySelector(".drag-drop-indicator")).not.toBeNull();
      const rows = [...view.target.querySelectorAll<HTMLElement>(".row")];
      expect(rows.some(r => r.style.transform)).toBe(true);
      window.dispatchEvent(makePtr("pointermove", 100, 420));
      await flush();
      expect(view.target.querySelector(".drag-drop-indicator")).toBeNull();
      expect(rows.every(r => !r.style.transform)).toBe(true);
      window.dispatchEvent(makePtr("pointerup", 100, 420));
      await flush();
      expect(localStorage.getItem(chatOrderKey("42", 0))).toBeNull();
      expect(view.onaddtofolder).not.toHaveBeenCalled();
    } finally {
      hit.mockRestore();
      view.cleanup();
      vi.useRealTimers();
    }
  });

  it("pulls the dragged chat into its folder before committing the folder drop", async () => {
    vi.useFakeTimers();
    const view = mountWave2({ folders: [makeFolder(10)] });
    const previousElementFromPoint = document.elementFromPoint;
    const folderTab = view.target.querySelector<HTMLButtonElement>('.tab[data-folder-id="10"]')!;
    document.elementFromPoint = () => folderTab;
    try {
      const row = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
      pinRowRect(row, 360);
      row.dispatchEvent(makePtr("pointerdown", 20, 20));
      await vi.advanceTimersByTimeAsync(270);
      await flush();
      expect(view.target.querySelector(".drag-ghost")).not.toBeNull();

      window.dispatchEvent(makePtr("pointerup", 20, 20));
      await flush();

      expect(view.target.querySelector(".drag-ghost.folder-eject-ghost")).not.toBeNull();
      expect(folderTab.classList.contains("folder-drop-confirmed")).toBe(true);
      expect(view.onaddtofolder).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(190);
      await flush();
      expect(view.onaddtofolder).toHaveBeenCalledWith(10, [1]);
      expect(view.target.querySelector(".drag-ghost")).toBeNull();
    } finally {
      document.elementFromPoint = previousElementFromPoint;
      view.cleanup();
      vi.useRealTimers();
    }
  });

  it("blocks right-swipe archive during multi-select and search mode", async () => {
    const view = mountWave2();
    try {
      const r1 = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
      const r2 = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="2"]')!;
      pinRowRect(r1, 360);
      pinRowRect(r2, 360);

      // Multi-select active -> right swipe must NOT archive.
      r1.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
      await flush();
      r1.dispatchEvent(makePtr("pointerdown", 100, 20));
      window.dispatchEvent(makePtr("pointermove", 200, 20));
      window.dispatchEvent(makePtr("pointerup", 200, 20));
      await flush();
      expect(view.onarchive).not.toHaveBeenCalled();

      // Clear selection, enter search mode -> right swipe must NOT archive.
      view.component.handleEscape(new KeyboardEvent("keydown", { key: "Escape" }));
      await flush();
      const input = view.target.querySelector<HTMLInputElement>("input.search")!;
      input.value = "Alpha";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
      const searchedRow = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]');
      if (searchedRow) {
        pinRowRect(searchedRow, 360);
        searchedRow.dispatchEvent(makePtr("pointerdown", 100, 20));
        window.dispatchEvent(makePtr("pointermove", 200, 20));
        window.dispatchEvent(makePtr("pointerup", 200, 20));
        await flush();
      }
      expect(view.onarchive).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });

  it("masks Ghost Mode drag preview (count only, no date/online/title) even when Streamer Mode is off", async () => {
    const prevStreamer = settings.streamerMode;
    try {
      vi.useFakeTimers();
      settings.streamerMode = false;
      const view = mountWave2({
        privacy: makeSettings({ ghostRead: true, ghostTyping: false, ghostOnline: false }),
      });
      try {
        const row = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
        pinRowRect(row, 360);
        row.dispatchEvent(makePtr("pointerdown", 100, 20));
        vi.advanceTimersByTime(300);
        await flush();
        const ghost = view.target.querySelector<HTMLElement>(".drag-ghost");
        expect(ghost).not.toBeNull();
        expect(ghost?.textContent?.trim()).toBe("Чатов: 1");
        expect(ghost?.querySelector(".online")).toBeNull();
        expect(ghost?.querySelector(".date")).toBeNull();
        expect(ghost?.textContent).not.toContain("Alpha Chat");
      } finally {
        view.cleanup();
      }
    } finally {
      settings.streamerMode = prevStreamer;
      vi.useRealTimers();
    }
  });

  it("provides keyboard-only route (Shift+F10 / ContextMenu and selection toolbar) for archive and folders", async () => {
    const view = mountWave2({
      folders: [makeFolder(10)],
      onaddtofolder: vi.fn(),
      onmovetofolder: vi.fn(),
    });
    try {
      const row = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
      pinRowRect(row, 360);
      row.focus();
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
      await flush();
      expect(contextMenu.items.length).toBeGreaterThan(0);
      expect(contextMenu.items.some((item) => /архив/i.test(item.label))).toBe(true);
      closeMenu();
      await flush();

      // ContextMenu key works too and exposes folder submenu.
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true, cancelable: true }));
      await flush();
      expect(contextMenu.items.length).toBeGreaterThan(0);
      expect(contextMenu.items.some((item) => /папк/i.test(item.label))).toBe(true);
      closeMenu();
      await flush();
    } finally {
      closeMenu();
      view.cleanup();
    }

    // Selection toolbar still shows "В папку…" when only onmovetofolder is provided.
    const moveOnlyView = mountWave2({
      folders: [makeFolder(10)],
      onaddtofolder: undefined,
      onmovetofolder: vi.fn(),
    });
    try {
      const row = moveOnlyView.target.querySelector<HTMLButtonElement>('[data-dialog-id="1"]')!;
      pinRowRect(row, 360);
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
      await flush();
      const folderBtn = [...moveOnlyView.target.querySelectorAll<HTMLButtonElement>(".selection-toolbar button")].find(
        (b) => b.textContent?.trim() === "В папку…",
      );
      expect(folderBtn).not.toBeUndefined();
    } finally {
      closeMenu();
      moveOnlyView.cleanup();
    }
  });
});
