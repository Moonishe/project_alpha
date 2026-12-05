import { beforeEach, describe, expect, it } from "vitest";
import { clearSlotWebData } from "../slotWipe";
import { saveSettingsPreset, listSettingsPresets } from "../settingsPresets";
import { saveChatOrder, loadChatOrder } from "../chatOrder";
import { saveFolderOrder, loadFolderOrder } from "../folderOrder";

describe("clearSlotWebData", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("clears P2P keys, settings presets, drafts, and ordering only for the wiped slot", () => {
    localStorage.setItem(
      "kyus.drafts",
      JSON.stringify({ "slot-a:10": "secret", "slot-b:10": "keep" }),
    );
    localStorage.setItem(
      "kyus:p2p:v1",
      JSON.stringify({
        "slot-a:10": { peerPubKey: "abc", ownPrivJwk: { kty: "EC" } },
        "slot-b:10": { peerPubKey: "xyz", ownPrivJwk: { kty: "EC" } },
      }),
    );
    localStorage.setItem("kyus.recentForwards.v1:slot-a", JSON.stringify([1, 2]));
    localStorage.setItem("kyus.recentForwards.v1:slot-b", JSON.stringify([3]));
    saveSettingsPreset("Secret Preset", "dark", "slot-a");
    saveSettingsPreset("Keep Preset", "dark", "slot-b");
    saveChatOrder("slot-a", 0, [11, 12]);
    saveChatOrder("slot-b", 0, [21, 22]);
    saveFolderOrder("slot-a", [1, 2]);
    saveFolderOrder("slot-b", [3, 4]);

    expect(clearSlotWebData("slot-a")).toBe(true);

    expect(JSON.parse(localStorage.getItem("kyus.drafts")!)).toEqual({ "slot-b:10": "keep" });
    expect(Object.keys(JSON.parse(localStorage.getItem("kyus:p2p:v1")!))).toEqual(["slot-b:10"]);
    expect(localStorage.getItem("kyus.recentForwards.v1:slot-a")).toBeNull();
    expect(localStorage.getItem("kyus.recentForwards.v1:slot-b")).not.toBeNull();
    expect(listSettingsPresets("slot-a")).toEqual([]);
    expect(listSettingsPresets("slot-b")).toHaveLength(1);
    expect(loadChatOrder("slot-a", 0)).toEqual([]);
    expect(loadChatOrder("slot-b", 0)).toEqual([21, 22]);
    expect(loadFolderOrder("slot-a")).toEqual([]);
    expect(loadFolderOrder("slot-b")).toEqual([3, 4]);
  });
});
