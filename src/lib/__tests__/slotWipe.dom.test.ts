import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSlotWebData } from "../slotWipe";
import { saveSettingsPreset, listSettingsPresets } from "../settingsPresets";
import { saveChatOrder, loadChatOrder } from "../chatOrder";
import { saveFolderOrder, loadFolderOrder } from "../folderOrder";
import { recordRecentChat, loadRecentChatIds } from "../recentChats";
import { beginMessageCacheEviction, messageCacheState } from "../messageMediaCache.svelte";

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
