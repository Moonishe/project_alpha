import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFloodWaitSec, runAutoArchiveSweep, type AutoArchiveSettings } from "../autoArchiver";
import ChannelFeedModal from "../ChannelFeedModal.svelte";
import type { Dialog, Message } from "../ipc";
import { MirrorDedupStore } from "../mirrorDedup";
import MirrorModal from "../MirrorModal.svelte";
import { clearSlotWebData } from "../slotWipe";

const hoisted = vi.hoisted(() => ({
  api: {
    historyPage: vi.fn(),
    forwardMessages: vi.fn(),
    channelFeed: vi.fn(),
    listLocalChannels: vi.fn(),
    markRead: vi.fn(),
    markLocalChannelRead: vi.fn(),
    refreshLocalChannels: vi.fn(),
  },
}));

vi.mock("../ipc", async () => {
  const actual = await vi.importActual<typeof import("../ipc")>("../ipc");
  return {
    ...actual,
    api: {
      ...actual.api,
      historyPage: hoisted.api.historyPage,
      forwardMessages: hoisted.api.forwardMessages,
      channelFeed: hoisted.api.channelFeed,
      listLocalChannels: hoisted.api.listLocalChannels,
      markRead: hoisted.api.markRead,
      markLocalChannelRead: hoisted.api.markLocalChannelRead,
      refreshLocalChannels: hoisted.api.refreshLocalChannels,
    },
  };
});

function makeDialog(overrides: Partial<Dialog> = {}): Dialog {
  return {
    id: 1,
    kind: "user",
    title: "Chat",
    photoId: null,
    lastText: "hi",
    lastDate: 1000,
    lastOutgoing: false,
    lastId: 10,
    readOutbox: 10,
    unread: 0,
    unreadReactions: 0,
    pinned: false,
    localPinOrder: 0,
    archived: false,
    muted: true,
    bot: false,
    contact: true,
    presence: null,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 1,
    peerId: 10,
    senderId: 10,
    senderName: "Alice",
    date: 1_700_000_000,
    text: "hello",
    kind: "text",
    outgoing: false,
    edited: false,
    imageW: 0,
    imageH: 0,
    fileName: "",
    fileSize: 0,
    playable: false,
    groupedId: null,
    reactions: [],
    replyToId: null,
    entities: [],
    web: null,
    duration: 0,
    ephemeral: false,
    deleted: false,
    deletedAt: null,
    mediaPath: null,
    stripped: null,
    fwdName: undefined,
    fwdDate: undefined,
    poll: null,
    comments: false,
    repliesCount: 0,
    invertMedia: false,
    forwards: 0,
    inlineKeyboard: null,
    richContent: null,
    exportProtected: false,
    topicId: null,
    ...overrides,
  };
}

const BASE_ARCHIVE_CFG: AutoArchiveSettings = {
  autoArchiveEnabled: true,
  autoArchiveMuted: true,
  autoArchiveNonContacts: false,
  autoArchiveBots: false,
  autoArchiveInactive: false,
  autoArchiveInactiveHours: 24,
  autoArchiveSkipPinned: true,
  autoArchiveSkipUnread: true,
  autoArchiveOnlyPrivate: false,
};

describe("Wave 6 audit regression fixes (#019, #020, #031, #032, #033, #048, #077, #094)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("#019: parses structured UiError FLOOD_WAIT and halts auto-archive before second RPC", async () => {
    expect(parseFloodWaitSec({ code: "FLOOD_WAIT", message: "Too many requests", waitSeconds: 42 })).toBe(42);
    expect(parseFloodWaitSec({ code: "SLOWMODE_WAIT", message: "slow", waitSeconds: 15 })).toBe(15);

    const dialogs = [makeDialog({ id: 1 }), makeDialog({ id: 2 })];
    const archiveFn = vi.fn().mockRejectedValueOnce({
      code: "FLOOD_WAIT",
      message: "Please wait",
      waitSeconds: 37,
    });

    const res = await runAutoArchiveSweep(dialogs, BASE_ARCHIVE_CFG, archiveFn, { staggerMs: 0 });
    expect(res.floodWaitSec).toBe(37);
    expect(res.archivedIds).toEqual([]);
    expect(archiveFn).toHaveBeenCalledTimes(1);
  });

  it("#020: re-reads live dialog state right before each archive RPC", async () => {
    const dialogs = [makeDialog({ id: 1, unread: 0 }), makeDialog({ id: 2, unread: 0 })];
    const archiveFn = vi.fn(async (id: number) => {
      if (id === 1) {
        // Second dialog becomes unread mid-sweep.
        dialogs[1].unread = 3;
      }
    });

    const res = await runAutoArchiveSweep(dialogs, BASE_ARCHIVE_CFG, archiveFn, { staggerMs: 0 });
    expect(res.archivedIds).toEqual([1]);
    expect(archiveFn).toHaveBeenCalledTimes(1);
    expect(archiveFn).toHaveBeenCalledWith(1);
  });

  it("#048: aborts stagger sleep immediately on AbortSignal", async () => {
    const dialogs = [makeDialog({ id: 1 }), makeDialog({ id: 2 })];
    const controller = new AbortController();
    const archiveFn = vi.fn(async () => {
      setTimeout(() => controller.abort(), 15);
    });

    const t0 = Date.now();
    const res = await runAutoArchiveSweep(dialogs, BASE_ARCHIVE_CFG, archiveFn, {
      staggerMs: 30_000,
      signal: controller.signal,
    });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(res.archivedIds).toEqual([1]);
    expect(archiveFn).toHaveBeenCalledTimes(1);
  });

  it("#032: MirrorDedupStore keeps >5000 IDs without evicting oldest and migrates legacy arrays", () => {
    const legacy = MirrorDedupStore.parse(JSON.stringify([1, 2, 3, 5, 6]));
    expect(legacy.size).toBe(5);
    expect(legacy.getRanges()).toEqual([
      [1, 3],
      [5, 6],
    ]);

    const store = new MirrorDedupStore();
    const ids: number[] = [];
    for (let i = 1; i <= 5500; i += 1) ids.push(i);
    store.addMany(ids);

    const roundTrip = MirrorDedupStore.parse(store.serialize());
    expect(roundTrip.size).toBe(5500);
    expect(roundTrip.has(1)).toBe(true);
    expect(roundTrip.has(5500)).toBe(true);
    expect(roundTrip.getRanges()).toEqual([[1, 5500]]);
  });

  it("#033: clearSlotWebData removes project_alpha:mirror:<slot>:* entries without touching other slots", () => {
    localStorage.setItem("project_alpha:mirror:slotA:10->20", '{"v":2,"ranges":[[1,10]]}');
    localStorage.setItem("project_alpha:mirror:slotB:10->20", '{"v":2,"ranges":[[1,10]]}');

    clearSlotWebData("slotA");

    expect(localStorage.getItem("project_alpha:mirror:slotA:10->20")).toBeNull();
    expect(localStorage.getItem("project_alpha:mirror:slotB:10->20")).toBe('{"v":2,"ranges":[[1,10]]}');
  });

  it("#031: MirrorModal records only confirmed forwardedSourceIds and reports skipped messages", async () => {
    const dialogs = [makeDialog({ id: 10, title: "Src" }), makeDialog({ id: 20, title: "Dst" })];
    hoisted.api.historyPage.mockResolvedValueOnce({
      messages: [
        makeMessage({ id: 102, peerId: 10, text: "ok" }),
        makeMessage({ id: 101, peerId: 10, text: "skipped poll" }),
      ],
      serverHeadId: 102,
      nextBeforeId: null,
    });
    hoisted.api.forwardMessages.mockResolvedValueOnce({
      rows: [makeMessage({ id: 900, peerId: 20, text: "ok" })],
      skipped: 1,
      forwardedSourceIds: [102],
    });

    const { getByText } = render(MirrorModal, {
      props: { dialogs, accountSlot: "s1", onclose: vi.fn() },
    });

    const selects = document.querySelectorAll<HTMLSelectElement>("select");
    for (const [sel, val] of [[selects[0], "10"], [selects[1], "20"]] as const) {
      sel.selectedIndex = Array.from(sel.options).findIndex((o) => o.value === val);
      const orig = sel.querySelector.bind(sel);
      const spy = vi.spyOn(sel, "querySelector").mockImplementation((s: string) =>
        s === ":checked" ? sel.options[sel.selectedIndex] : orig(s));
      await fireEvent.change(sel);
      spy.mockRestore();
    }

    await fireEvent.click(getByText("Подготовить"));
    await waitFor(() => {
      expect(getByText(/Копировать 2 сообщ\. в «Dst»/)).toBeTruthy();
    });
    await fireEvent.click(getByText(/Копировать 2 сообщ\. в «Dst»/));
    await waitFor(() => {
      expect(getByText(/скопировано 1 сообщ\. \(пропущено 1\)/i)).toBeTruthy();
    });

    expect(hoisted.api.historyPage).toHaveBeenCalledWith(10, null, 100, "s1");
    const saved = MirrorDedupStore.parse(localStorage.getItem("project_alpha:mirror:s1:10->20"));
    expect(saved.has(102)).toBe(true);
    expect(saved.has(101)).toBe(false);
  });

  it("#077 & #094: ChannelFeedModal deduplicates joined channels from local unread and guards stale slot onmarkread", async () => {
    let resolveMarkRead!: () => void;
    hoisted.api.channelFeed.mockResolvedValue([]);
    hoisted.api.listLocalChannels.mockResolvedValue([
      {
        peerId: -10010,
        accessHash: 1,
        username: "joined",
        title: "Joined Chan",
        photoId: null,
        lastMsgId: 5,
        unreadCount: 4,
        lastText: "hi",
        lastDate: 100,
        addedAt: 1,
        subscriptionId: "joined",
        readThroughId: 5,
      },
    ]);
    hoisted.api.markRead.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveMarkRead = resolve;
        }),
    );

    const onmarkread = vi.fn();
    const joinedChannel = makeDialog({ id: -10010, kind: "channel", title: "Joined Chan", unread: 2 });

    const view = render(ChannelFeedModal, {
      props: {
        accountSlot: "slot1",
        dialogs: [joinedChannel],
        onmarkread,
        onopenpost: vi.fn(),
        onclose: vi.fn(),
      },
    });

    // Joined channel has unread=2; duplicate local entry with unreadCount=4 must NOT be added (total=2, not 6).
    await waitFor(() => {
      const pill = document.querySelector(".feed-unread-pill");
      expect(pill?.textContent?.trim()).toBe("2");
    });

    await fireEvent.click(view.getByText("Прочитать все"));
    await waitFor(() => expect(hoisted.api.markRead).toHaveBeenCalledWith(-10010, "slot1"));

    // Switch account slot BEFORE markRead resolves: stale callback must NOT invoke onmarkread.
    await view.rerender({
      accountSlot: "slot2",
      dialogs: [],
      onmarkread,
      onopenpost: vi.fn(),
      onclose: vi.fn(),
    });
    resolveMarkRead();
    await new Promise((r) => setTimeout(r, 20));
    expect(onmarkread).not.toHaveBeenCalled();
  });
});
