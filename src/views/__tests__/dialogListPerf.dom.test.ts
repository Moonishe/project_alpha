import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import type { Folder } from "../../lib/ipc";
import { saveChatOrder } from "../../lib/chatOrder";
import { settings } from "../../lib/settings.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import DialogList from "../DialogList.svelte";

function makeFolder(id: number, overrides: Partial<Folder> = {}): Folder {
  return {
    id,
    title: `Folder ${id}`,
    emoticon: "",
    contacts: true,
    nonContacts: true,
    groups: true,
    channels: true,
    bots: true,
    excludeMuted: false,
    excludeRead: false,
    excludeArchived: true,
    include: [],
    exclude: [],
    pinnedPeers: [],
    ...overrides,
  };
}

function mountDialogList(overrides: Record<string, unknown> = {}) {
  return render(DialogList, {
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
      slot: "111",
      ...overrides,
    },
  });
}

describe("DialogList Direction 2 optimizations", () => {
  let prevCountMuted: boolean;

  beforeEach(() => {
    localStorage.clear();
    prevCountMuted = settings.countMutedInFolders;
  });

  afterEach(() => {
    settings.countMutedInFolders = prevCountMuted;
    cleanup();
    vi.restoreAllMocks();
  });

  it("uses a single shared ResizeObserver for the folder strip and disconnects on unmount", () => {
    const instances: Array<{ observe: ReturnType<typeof vi.fn>; unobserve: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
    const OriginalRO = globalThis.ResizeObserver;
    const ResizeObserverSpy = vi.fn(function (this: unknown) {
      const inst = {
        observe: vi.fn(),
        unobserve: vi.fn(),
        disconnect: vi.fn(),
      };
      instances.push(inst);
      return inst;
    }) as unknown as typeof ResizeObserver;
    globalThis.ResizeObserver = ResizeObserverSpy;

    try {
      const view = mountDialogList({
        folders: [makeFolder(10), makeFolder(20)],
        dialogs: [makeDialog({ id: 1, title: "Alice", unread: 1 })],
      });
      flushSync();

      // One ResizeObserver for the folder strip (plus at most one for the list viewport if any,
      // but never two for the folder strip itself).
      const stripObservers = instances.filter((inst) =>
        inst.observe.mock.calls.some(
          (args) => (args[0] as HTMLElement)?.classList?.contains("folders"),
        ),
      );
      expect(stripObservers).toHaveLength(1);

      view.unmount();
      expect(stripObservers[0].disconnect).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.ResizeObserver = OriginalRO;
    }
  });

  it("preserves folder unread badge counts across muted/unreadMark/archived rules", () => {
    settings.countMutedInFolders = false;
    const dialogs = [
      makeDialog({ id: 1, title: "Unread Contact", unread: 3, contact: true }),
      makeDialog({ id: 2, title: "Muted Unread", unread: 2, muted: true, contact: true }),
      makeDialog({ id: 3, title: "Marked Unread", unread: 0, unreadMark: true, contact: true }),
      makeDialog({ id: 4, title: "Archived Unread", unread: 4, archived: true, contact: true }),
      makeDialog({ id: 5, title: "Group Chat", unread: 5, kind: "group" }),
    ];
    const folders = [
      makeFolder(10, {
        title: "Contacts",
        nonContacts: false,
        groups: false,
        channels: false,
        bots: false,
      }),
      makeFolder(20, {
        title: "Groups",
        contacts: false,
        nonContacts: false,
        channels: false,
        bots: false,
      }),
    ];

    const view = mountDialogList({ folders, dialogs });
    flushSync();

    const badges = [...view.container.querySelectorAll(".tab")].map((tab) => ({
      text: tab.querySelector(".tab-label")?.textContent?.trim(),
      badge: tab.querySelector(".tab-badge")?.textContent?.trim() ?? null,
    }));

    expect(badges).toEqual([
      { text: "Все чаты", badge: null },
      { text: "Contacts", badge: "2" }, // id 1 (unread) + id 3 (unreadMark), excludes muted id 2 and archived id 4
      { text: "Groups", badge: "1" }, // id 5
    ]);
    view.unmount();
  });

  it("preserves pinned and manual order in All Chats and folder pinnedPeers without global pins outranking", () => {
    const slot = "222";
    // Save manual order for All Chats (folderId = 0) and Folder 30.
    saveChatOrder(slot, 0, [3, 1, 2]);
    saveChatOrder(slot, 30, [4, 2, 1]);

    const dialogs = [
      makeDialog({ id: 1, title: "One", pinned: false }),
      makeDialog({ id: 2, title: "Two (global pin)", pinned: true }),
      makeDialog({ id: 3, title: "Three" }),
      makeDialog({ id: 4, title: "Four (fresh)" }),
    ];
    const folders = [
      makeFolder(30, {
        title: "Work",
        pinnedPeers: [1], // Folder pin is id=1, NOT id=2
      }),
    ];

    const view = mountDialogList({ slot, folders, dialogs });
    flushSync();

    // In All Chats: global pinned (id=2) comes first, then untracked (id=4), then manualOrder [3, 1].
    const allTitles = [...view.container.querySelectorAll(".dialog .title")].map((n) => n.textContent);
    expect(allTitles).toEqual(["Two (global pin)", "Four (fresh)", "Three", "One"]);

    // Switch to Folder 30: folder pinnedPeers [1] comes first, then untracked (id=3), then manualOrder [4, 2].
    const workTab = [...view.container.querySelectorAll<HTMLButtonElement>(".tab")].find(
      (b) => b.textContent?.includes("Work"),
    );
    expect(workTab).toBeTruthy();
    workTab!.click();
    flushSync();

    const folderTitles = [...view.container.querySelectorAll(".dialog .title")].map((n) => n.textContent);
    expect(folderTitles).toEqual(["One", "Three", "Four (fresh)", "Two (global pin)"]);
    view.unmount();
  });
});
