import { fromStore, writable } from "svelte/store";
import { flushSync, mount, tick, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import type { Dialog, Folder, FoundMessage, PeerStoryGroup } from "../lib/ipc";
import { chatOrderKey } from "../lib/chatOrder";
import { prepareStories } from "../lib/dialogStories";
import { folderOrderKey } from "../lib/folderOrder";
import { settings } from "../lib/settings.svelte";
import { closeMenu, contextMenu } from "../lib/menu.svelte";
import { acceptBlockedPeers } from "../lib/moderation.svelte";
import { makeDialog, makeMessage, makePeer, makeSettings } from "../lib/test-setup/fixtures";
import { callsOf, deferredInvoke } from "../lib/test-setup/tauri";
import DialogList from "./DialogList.svelte";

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
    onreorderfolders?: (order: number[]) => void;
    onvisiblechange?: (rows: Dialog[]) => void;
    unlimitedPins?: boolean;
    now?: number;
    showArchive?: boolean;
    stories?: PeerStoryGroup[];
    onopenstory?: (peerId: number, scope?: "main" | "archive") => void;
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
    const messages = deferredInvoke<FoundMessage[]>("search_global");
    const hit = { message: makeMessage(80), peer: makePeer() };
    const view = mountList();
    try {
      search(view.target, "test");
      await vi.advanceTimersByTimeAsync(450);
      messages.resolve([hit]);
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
    const messages = deferredInvoke<FoundMessage[]>("search_global");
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
      messages.resolve([1, 3, 4, 5, 6].map(peerId => ({
        message: makeMessage(1, { peerId }), peer: makePeer({ title: "From " + peerId }),
      })));
      await settle();
      const titles = [...view.target.querySelectorAll(".results .title")].map(el => el.textContent?.trim());
      expect(titles).toEqual(["Needle local", "Needle cached", "From 3", "From 4"]);
      expect(callsOf("search_people")).toHaveLength(0);
      const media = deferredInvoke<FoundMessage[]>("search_global");
      buttonNamed(view.target, "Фото").click();
      await vi.advanceTimersByTimeAsync(450);
      media.resolve([{ message: makeMessage(2, { peerId: 1 }), peer: makePeer() }]);
      await settle();
      expect(view.target.querySelector(".dialog.hit")).toBeNull();
      expect(view.target.textContent).toContain("Ничего не найдено");
    } finally { view.unmount(); }
  });

  it("masks blocked cached previews and filters blocked message hits as the account list changes", async () => {
    vi.useFakeTimers();
    const cached = deferredInvoke<Dialog[]>("search_cached_dialogs");
    const messages = deferredInvoke<FoundMessage[]>("search_global");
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
      messages.resolve([
        { message: makeMessage(1, { text: "secret global" }), peer: makePeer() },
        { message: makeMessage(2, { replyToId: 1, senderId: 99, text: "secret quote" }), peer: makePeer() },
        { message: makeMessage(3, { outgoing: true, text: "my outgoing" }), peer: makePeer() },
        { message: makeMessage(4, { peerId: -4, senderId: 99, text: "safe text" }), peer: makePeer() },
      ]);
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
    const messages = deferredInvoke<FoundMessage[]>("search_global");
    const view = mountList();
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    people.resolve([]);
    messages.resolve([]);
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
    const messages = deferredInvoke<FoundMessage[]>("search_global");
    const view = mountList();
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    messages.resolve([]);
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
    const messages = deferredInvoke<FoundMessage[]>("search_global");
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
    messages.resolve([]);
    await settle();
    expect(view.target.textContent).toContain("Needle cached");
    buttonNamed(view.target, "Каналы").click();
    await settle();
    const titles = () => [...view.target.querySelectorAll(".results .title")].map(el => el.textContent?.trim());
    expect(titles()).toEqual(["Needle channel", "Needle remote"]);
    const media = deferredInvoke<FoundMessage[]>("search_global");
    buttonNamed(view.target, "Фото").click();
    await vi.advanceTimersByTimeAsync(450);
    media.resolve([]);
    await settle();
    expect(titles()).toEqual([]);
    expect(callsOf("search_people")).toHaveLength(1);
    view.unmount();
  });

  it("shows an error with Retry instead of the empty-result message", async () => {
    vi.useFakeTimers();
    const failed = deferredInvoke<FoundMessage[]>("search_global");
    const view = mountList();
    search(view.target, "missing");
    await vi.advanceTimersByTimeAsync(450);
    expect(callsOf("search_global")).toHaveLength(1);

    failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await settle();
    expect(view.target.textContent).toContain("Нет связи с Telegram");
    expect(view.target.textContent).not.toContain("Ничего не найдено");

    const retried = deferredInvoke<FoundMessage[]>("search_global");
    buttonNamed(view.target, "Повторить").click();
    await vi.advanceTimersByTimeAsync(450);
    retried.resolve([]);
    await settle();

    expect(callsOf("search_global")).toHaveLength(2);
    expect(view.target.textContent).toContain("Ничего не найдено");
    expect(view.target.textContent).not.toContain("Нет связи с Telegram");
    view.unmount();
  });

  it("renders global results after the loading state", async () => {
    vi.useFakeTimers();
    const pending = deferredInvoke<FoundMessage[]>("search_global");
    const view = mountList();
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    await settle();
    expect(view.target.textContent).toContain("Поиск сообщений…");

    pending.resolve([
      {
        message: makeMessage(11, { peerId: 7, text: "needle in a message" }),
        peer: makePeer({ title: "Alice" }),
      },
    ]);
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
    // Trailing browser click must be swallowed.
    firstBtn.click();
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

  it("invokes onmanagefolders when clicking the gear button in side and top modes", () => {
    settings.folderPosition = "side";
    const onmanageSide = vi.fn();
    const sideView = mountList({
      slot: "acc1",
      folders: [makeFolder(12)],
      onmanagefolders: onmanageSide,
    });
    const sideGear = sideView.target.querySelector<HTMLButtonElement>('button[aria-label="Настроить папки"]');
    expect(sideGear).not.toBeNull();
    expect(sideGear!.classList.contains("side")).toBe(true);
    sideGear!.click();
    flushSync();
    expect(onmanageSide).toHaveBeenCalledTimes(1);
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
