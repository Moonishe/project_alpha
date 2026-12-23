import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSlotWebData } from "../slotWipe";
import { saveSettingsPreset, listSettingsPresets } from "../settingsPresets";
import { saveChatOrder, loadChatOrder } from "../chatOrder";
import { saveFolderOrder, loadFolderOrder } from "../folderOrder";
import { recordRecentChat, loadRecentChatIds } from "../recentChats";
import { beginMessageCacheEviction, messageCacheState } from "../messageMediaCache.svelte";
import { inlineBotSuggestions, rememberInlineBot } from "../inlineBotQuery";
import { acquirePanelPlayerPool } from "../panelPlayerPool.svelte";
import { clearOwedState, loadOwedState, markLocallyViewedPeer } from "../owedTracker";
import { saveSettingsOnly, settings } from "../settings.svelte";
import { acceptBlockedPeers, blockedPeersFor, blockedPeersReady } from "../moderation.svelte";

describe("clearSlotWebData", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("clears P2P keys, settings presets, drafts, and ordering only for the wiped slot", () => {
    localStorage.setItem(
      "project_alpha.drafts",
      JSON.stringify({ "slot-a:10": "secret", "slot-b:10": "keep" }),
    );
    localStorage.setItem(
      "project_alpha:p2p:v1",
      JSON.stringify({
        "slot-a:10": { peerPubKey: "abc", ownPrivJwk: { kty: "EC" } },
        "slot-b:10": { peerPubKey: "xyz", ownPrivJwk: { kty: "EC" } },
      }),
    );
    localStorage.setItem("project_alpha.recentForwards.v1:slot-a", JSON.stringify([1, 2]));
    localStorage.setItem("project_alpha.recentForwards.v1:slot-b", JSON.stringify([3]));
    saveSettingsPreset("Secret Preset", "dark", "slot-a");
    saveSettingsPreset("Keep Preset", "dark", "slot-b");
    saveChatOrder("slot-a", 0, [11, 12]);
    saveChatOrder("slot-b", 0, [21, 22]);
    saveFolderOrder("slot-a", [1, 2]);
    saveFolderOrder("slot-b", [3, 4]);

    expect(clearSlotWebData("slot-a")).toBe(true);

    expect(JSON.parse(localStorage.getItem("project_alpha.drafts")!)).toEqual({ "slot-b:10": "keep" });
    expect(Object.keys(JSON.parse(localStorage.getItem("project_alpha:p2p:v1")!))).toEqual(["slot-b:10"]);
    expect(localStorage.getItem("project_alpha.recentForwards.v1:slot-a")).toBeNull();
    expect(localStorage.getItem("project_alpha.recentForwards.v1:slot-b")).not.toBeNull();
    expect(listSettingsPresets("slot-a")).toEqual([]);
    expect(listSettingsPresets("slot-b")).toHaveLength(1);
    expect(loadChatOrder("slot-a", 0)).toEqual([]);
    expect(loadChatOrder("slot-b", 0)).toEqual([21, 22]);
    expect(loadFolderOrder("slot-a")).toEqual([]);
    expect(loadFolderOrder("slot-b")).toEqual([3, 4]);
  });

  it("prevents prefix collisions between slot-1 and slot-10 across all stores", () => {
    localStorage.setItem(
      "project_alpha.drafts",
      JSON.stringify({ "slot-1:10": "wipe-me", "slot-10:10": "keep-me" }),
    );
    localStorage.setItem(
      "project_alpha:p2p:v1",
      JSON.stringify({
        "slot-1:10": { peerPubKey: "a", ownPrivJwk: { kty: "EC" } },
        "slot-10:10": { peerPubKey: "b", ownPrivJwk: { kty: "EC" } },
      }),
    );
    localStorage.setItem("project_alpha.recentForwards.v1:slot-1", JSON.stringify([1]));
    localStorage.setItem("project_alpha.recentForwards.v1:slot-10", JSON.stringify([2]));
    localStorage.setItem("project_alpha:mirror:slot-1:1->2", '{"v":2,"ranges":[[1,2]]}');
    localStorage.setItem("project_alpha:mirror:slot-10:1->2", '{"v":2,"ranges":[[1,2]]}');
    saveSettingsPreset("S1", "dark", "slot-1");
    saveSettingsPreset("S10", "dark", "slot-10");
    saveChatOrder("slot-1", 0, [11]);
    saveChatOrder("slot-10", 0, [22]);
    saveFolderOrder("slot-1", [1]);
    saveFolderOrder("slot-10", [2]);
    recordRecentChat("slot-1", 101);
    recordRecentChat("slot-10", 202);
    beginMessageCacheEviction("slot-1", 7, [1])!([1]);
    beginMessageCacheEviction("slot-10", 7, [1])!([1]);

    expect(clearSlotWebData("slot-1")).toBe(true);

    expect(JSON.parse(localStorage.getItem("project_alpha.drafts")!)).toEqual({ "slot-10:10": "keep-me" });
    expect(Object.keys(JSON.parse(localStorage.getItem("project_alpha:p2p:v1")!))).toEqual(["slot-10:10"]);
    expect(localStorage.getItem("project_alpha.recentForwards.v1:slot-1")).toBeNull();
    expect(localStorage.getItem("project_alpha.recentForwards.v1:slot-10")).toBe("[2]");
    expect(localStorage.getItem("project_alpha:mirror:slot-1:1->2")).toBeNull();
    expect(localStorage.getItem("project_alpha:mirror:slot-10:1->2")).not.toBeNull();
    expect(listSettingsPresets("slot-1")).toEqual([]);
    expect(listSettingsPresets("slot-10")).toHaveLength(1);
    expect(loadChatOrder("slot-1", 0)).toEqual([]);
    expect(loadChatOrder("slot-10", 0)).toEqual([22]);
    expect(loadFolderOrder("slot-1")).toEqual([]);
    expect(loadFolderOrder("slot-10")).toEqual([2]);
    expect(loadRecentChatIds("slot-1")).toEqual([]);
    expect(loadRecentChatIds("slot-10")).toEqual([202]);
    expect(messageCacheState("slot-1", 7, 1)).toBeNull();
    expect(messageCacheState("slot-10", 7, 1)).toBe("evicted");
  });

  it("immediately clears inline-bot history and decoded sticker frames only for the wiped slot", () => {
    rememberInlineBot("slot-a", "oldbot");
    rememberInlineBot("slot-b", "keepbot");
    const slotABitmap = { width: 64, height: 64, close: vi.fn() } as unknown as ImageBitmap;
    const slotBBitmap = { width: 64, height: 64, close: vi.fn() } as unknown as ImageBitmap;
    const slotAPool = acquirePanelPlayerPool("slot-a");
    const slotBPool = acquirePanelPlayerPool("slot-b");
    slotAPool.frames.setBitmap("sticker", slotABitmap);
    slotBPool.frames.setBitmap("sticker", slotBBitmap);

    expect(inlineBotSuggestions("slot-a", "old")).toEqual(["oldbot"]);
    expect(clearSlotWebData("slot-a")).toBe(true);

    expect(inlineBotSuggestions("slot-a", "old")).toEqual([]);
    expect(inlineBotSuggestions("slot-b", "keep")).toEqual(["keepbot"]);
    expect(slotABitmap.close).toHaveBeenCalledOnce();
    expect(slotBBitmap.close).not.toHaveBeenCalled();
    expect(acquirePanelPlayerPool("slot-a")).not.toBe(slotAPool);
    expect(acquirePanelPlayerPool("slot-b")).toBe(slotBPool);

    clearSlotWebData("slot-a");
    clearSlotWebData("slot-b");
  });

  it("clears owed tracking and quick-chat peers only for the wiped slot", () => {
    markLocallyViewedPeer("slot-a", 1001, 17);
    markLocallyViewedPeer("slot-b", 2002, 29);
    settings.quickChatsBarPeersBySlot = { "slot-a": [1001], "slot-b": [2002] };
    saveSettingsOnly();

    expect(clearSlotWebData("slot-a")).toBe(true);

    expect(loadOwedState("slot-a")).toEqual({ dismissed: {}, snoozedUntil: {}, ignored: [], locallyViewed: {} });
    expect(loadOwedState("slot-b").locallyViewed).toEqual({ "2002": 29 });
    expect(settings.quickChatsBarPeersBySlot).toEqual({ "slot-b": [2002] });
    expect(JSON.parse(localStorage.getItem("project_alpha.settings") ?? "{}").quickChatsBarPeersBySlot).toEqual({ "slot-b": [2002] });
    expect(clearOwedState("slot-b")).toBe(true);
    settings.quickChatsBarPeersBySlot = {};
    saveSettingsOnly();
  });

  it("clears cached blocked peers only for the wiped slot", () => {
    acceptBlockedPeers("slot-a", { ready: true, peers: [17], revision: 1 });
    acceptBlockedPeers("slot-b", { ready: true, peers: [29], revision: 1 });

    expect(clearSlotWebData("slot-a")).toBe(true);

    expect(blockedPeersReady("slot-a")).toBe(false);
    expect(blockedPeersFor("slot-a").size).toBe(0);
    expect(blockedPeersReady("slot-b")).toBe(true);
    expect(blockedPeersFor("slot-b")).toEqual(new Set([29]));
  });

  it.each(["project_alpha.recentChatVisits:slot-a", "project_alpha.settings.presets:slot-a"])("reports failed cleanup of %s", (failedKey) => {
    localStorage.setItem(failedKey, "[]");
    const remove = localStorage.removeItem.bind(localStorage);
    const rmSpy = vi.spyOn(localStorage, "removeItem").mockImplementation((key) => {
      if (key === failedKey) throw new Error("storage locked");
      remove(key);
    });
    try {
      expect(clearSlotWebData("slot-a")).toBe(false);
      expect(localStorage.getItem(failedKey)).toBe("[]");
    } finally {
      rmSpy.mockRestore();
    }
  });

  it("preserves other slots' drafts on QuotaExceededError, returns false, and still runs remaining cleanups", () => {
    localStorage.setItem(
      "project_alpha.drafts",
      JSON.stringify({ "slot-a:1": "wipe", "slot-b:1": "keep" }),
    );
    localStorage.setItem("project_alpha.recentForwards.v1:slot-a", JSON.stringify([9]));
    beginMessageCacheEviction("slot-a", 7, [11])!([11]);

    const setSpy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });
    try {
      expect(clearSlotWebData("slot-a")).toBe(false);
      // Shared drafts key was NOT deleted on quota failure.
      expect(localStorage.getItem("project_alpha.drafts")).toContain("slot-b:1");
      // Later cleanup steps still executed.
      expect(localStorage.getItem("project_alpha.recentForwards.v1:slot-a")).toBeNull();
      expect(messageCacheState("slot-a", 7, 11)).toBeNull();
    } finally {
      setSpy.mockRestore();
    }
  });

  it("removes corrupt project_alpha.drafts JSON, returns false, and continues remaining cleanup", () => {
    localStorage.setItem("project_alpha.drafts", "{broken-json");
    localStorage.setItem("project_alpha.recentForwards.v1:slot-a", JSON.stringify([7]));
    beginMessageCacheEviction("slot-a", 7, [12])!([12]);

    expect(clearSlotWebData("slot-a")).toBe(false);
    expect(localStorage.getItem("project_alpha.drafts")).toBeNull();
    expect(localStorage.getItem("project_alpha.recentForwards.v1:slot-a")).toBeNull();
    expect(messageCacheState("slot-a", 7, 12)).toBeNull();
  });

  it("still runs in-memory cleanup helpers even when localStorage.removeItem throws", () => {
    beginMessageCacheEviction("slot-a", 7, [13])!([13]);
    const rmSpy = vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
      throw new Error("storage locked");
    });
    try {
      expect(clearSlotWebData("slot-a")).toBe(false);
      expect(messageCacheState("slot-a", 7, 13)).toBeNull();
    } finally {
      rmSpy.mockRestore();
    }
  });
});
