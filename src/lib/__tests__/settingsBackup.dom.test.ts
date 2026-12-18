import { beforeEach, describe, expect, it } from "vitest";
import { exportSettingsJson, importSettingsJson, settings } from "../settings.svelte";

describe("settings JSON export and import", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("preserves streamer privacy unless an import explicitly includes security settings", () => {
    const raw = JSON.stringify({ streamerMode: false });
    settings.streamerMode = true;
    try {
      importSettingsJson(raw);
      expect(settings.streamerMode).toBe(true);
      importSettingsJson(raw, { includeSecurity: true });
      expect(settings.streamerMode).toBe(false);
    } finally {
      settings.streamerMode = false;
    }
  });

  it("exports settings with groqApiKey redacted and restores validated fields on import", () => {
    settings.groqApiKey = "gsk_secret_12345";
    settings.avatarRadiusPct = 22;
    settings.hideBubbleTails = true;
    settings.doubleTapIncoming = "react";
    settings.doubleTapOutgoing = "edit";
    settings.zalgoFilter = true;

    const raw = exportSettingsJson();
    const parsed = JSON.parse(raw) as { schemaVersion: number; settings: Record<string, unknown> };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.settings.groqApiKey).toBe("");
    expect(parsed.settings.avatarRadiusPct).toBe(22);

    // Mutate settings and re-import backup; existing API key is preserved.
    settings.avatarRadiusPct = 50;
    settings.hideBubbleTails = false;
    settings.doubleTapIncoming = "reply";
    importSettingsJson(raw);

    expect(settings.avatarRadiusPct).toBe(22);
    expect(settings.hideBubbleTails).toBe(true);
    expect(settings.doubleTapIncoming).toBe("react");
    expect(settings.doubleTapOutgoing).toBe("edit");
    expect(settings.zalgoFilter).toBe(true);
    expect(settings.groqApiKey).toBe("gsk_secret_12345");
  });

  it("keeps the destination's Windows accent and typing animation when appearance is excluded", () => {
    settings.systemAccentSync = true;
    settings.touchRippleFx = true;
    settings.neuralTyping.enabled = true;
    const raw = exportSettingsJson(false, "dark");
    const { settings: copy } = JSON.parse(raw);
    expect(copy).not.toHaveProperty("systemAccentSync");
    expect(copy).not.toHaveProperty("neuralTyping");
    expect(copy).not.toHaveProperty("touchRippleFx");
    settings.systemAccentSync = false;
    settings.neuralTyping.enabled = false;
    settings.touchRippleFx = false;
    importSettingsJson(raw);
    expect(settings.systemAccentSync).toBe(false);
    expect(settings.neuralTyping.enabled).toBe(false);
    expect(settings.touchRippleFx).toBe(false);
  });

  it("restores only quick chats from the destination slot, including older multi-account copies", () => {
    settings.quickChatsBarPeersBySlot = { A: [1, 2], B: [3] };
    const raw = exportSettingsJson(true, "light", "A");
    expect(JSON.parse(raw).settings.quickChatsBarPeersBySlot).toEqual({ A: [1, 2] });
    expect(JSON.parse(exportSettingsJson()).settings).not.toHaveProperty("quickChatsBarPeersBySlot");
    settings.quickChatsBarPeersBySlot = { A: [5], B: [9] };
    importSettingsJson(raw, { slot: "B" });
    expect(settings.quickChatsBarPeersBySlot).toEqual({ A: [5], B: [9] });
    importSettingsJson(JSON.stringify({ quickChatsBarPeersBySlot: { A: [1, 2], B: [3] } }), { slot: "A" });
    expect(settings.quickChatsBarPeersBySlot).toEqual({ A: [1, 2], B: [9] });
    importSettingsJson(JSON.stringify({ quickChatsBarPeersBySlot: { A: [] } }), { slot: "A" });
    expect(settings.quickChatsBarPeersBySlot).toEqual({ B: [9] });
    importSettingsJson(JSON.stringify({ quickChatsBarPeersBySlot: { B: [3] } }));
    expect(settings.quickChatsBarPeersBySlot).toEqual({ B: [9] });
  });

  it("rejects unknown and empty wrapped payloads without clearing the current preferences", () => {
    settings.avatarRadiusPct = 17;
    for (const data of [{}, { unrelatedKey: true }]) {
      expect(() => importSettingsJson(JSON.stringify({ schemaVersion: 1, settings: data }))).toThrow(/известных/);
      expect(settings.avatarRadiusPct).toBe(17);
    }
  });

  it("applies the same byte limit to a pasted backup and a file", () => {
    settings.avatarRadiusPct = 16;
    const raw = JSON.stringify({ avatarRadiusPct: 25, extra: "я".repeat(270000) });
    expect(() => importSettingsJson(raw)).toThrow(/512/);
    expect(settings.avatarRadiusPct).toBe(16);
  });

  it("rejects malformed JSON backup payloads", () => {
    expect(() => importSettingsJson("")).toThrow();
    expect(() => importSettingsJson("[1,2,3]")).toThrow();
  });

  it("omits appearance and preserves the destination theme when restoring", () => {
    settings.avatarRadiusPct = 16;
    settings.atmosphere = "amber";
    settings.doubleTapIncoming = "copy";

    const raw = exportSettingsJson(false, "light");
    const { settings: payload, theme } = JSON.parse(raw);
    expect(theme).toBeUndefined();
    expect(payload).not.toHaveProperty("avatarRadiusPct");
    expect(payload).not.toHaveProperty("atmosphere");

    settings.avatarRadiusPct = 32;
    settings.atmosphere = "aurora";
    settings.doubleTapIncoming = "reply";
    expect(importSettingsJson(raw)).toBeUndefined();

    expect(settings.avatarRadiusPct).toBe(32);
    expect(settings.atmosphere).toBe("aurora");
    expect(settings.doubleTapIncoming).toBe("copy");
  });

  it("returns the selected light or dark mode from an appearance backup", () => {
    const raw = exportSettingsJson(true, "light");
    expect(importSettingsJson(raw)).toBe("light");
  });

  it("rejects unknown schemaVersion and unrecognized JSON payloads without resetting settings", () => {
    settings.avatarRadiusPct = 24;
    settings.hideBubbleTails = true;

    expect(() =>
      importSettingsJson(JSON.stringify({ schemaVersion: 2, settings: { avatarRadiusPct: 80 } })),
    ).toThrow(/версия/i);
    expect(() =>
      importSettingsJson(JSON.stringify({ schemaVersion: 1, settings: "bad" })),
    ).toThrow();
    expect(() =>
      importSettingsJson(JSON.stringify({ unrelatedKey: true })),
    ).toThrow();

    expect(settings.avatarRadiusPct).toBe(24);
    expect(settings.hideBubbleTails).toBe(true);
  });
});
