import { beforeEach, describe, expect, it } from "vitest";
import {
  applySettingsPreset,
  buildSavedMessagesBackupPayload,
  deleteSettingsPreset,
  listSettingsPresets,
  parseSavedMessagesBackupPayload,
  SAVED_PRESET_TAG,
  saveSettingsPreset,
} from "../settingsPresets";
import { importSettingsJson, settings } from "../settings.svelte";

describe("settingsPresets & Saved Messages backup", () => {
  beforeEach(() => {
    localStorage.clear();
    settings.groqApiKey = "gsk_super_secret_12345";
    settings.atmosphere = "aurora";
    settings.stickerSizePx = 168;
  });

  it("saves, applies, and deletes named presets while redacting secret keys", () => {
    settings.atmosphere = "emerald";
    settings.stickerSizePx = 220;
    const saved = saveSettingsPreset("Рабочий профиль");
    expect(saved.json).not.toContain("gsk_super_secret_12345");
    expect(listSettingsPresets()).toHaveLength(1);

    settings.atmosphere = "classic";
    settings.stickerSizePx = 140;
    applySettingsPreset(saved.id);
    expect(settings.atmosphere).toBe("emerald");
    expect(settings.stickerSizePx).toBe(220);
    // Secret key on device must remain untouched when applying preset.
    expect(settings.groqApiKey).toBe("gsk_super_secret_12345");

    const remaining = deleteSettingsPreset(saved.id);
    expect(remaining).toHaveLength(0);
  });

  it("builds and parses compact Saved Messages backup payload without secrets, even with { in name", () => {
    settings.atmosphere = "amber";
    const msg = buildSavedMessagesBackupPayload("Домашний {2026}");
    expect(msg.startsWith(SAVED_PRESET_TAG)).toBe(true);
    expect(msg.length).toBeLessThanOrEqual(4096);
    expect(msg).not.toContain("gsk_super_secret_12345");

    const parsed = parseSavedMessagesBackupPayload(msg);
    expect(parsed.name).toBe("Домашний {2026}");
    expect(parsed.json).toContain('"atmosphere":"amber"');
  });

  it("keeps the local appearance when restoring a Saved Messages backup without it", () => {
    settings.atmosphere = "amber";
    settings.doubleTapIncoming = "copy";
    const message = buildSavedMessagesBackupPayload("Без оформления", false);
    const restored = parseSavedMessagesBackupPayload(message);
    expect(restored.json).not.toContain("atmosphere");

    settings.atmosphere = "aurora";
    settings.doubleTapIncoming = "reply";
    importSettingsJson(restored.json);

    expect(settings.atmosphere).toBe("aurora");
    expect(settings.doubleTapIncoming).toBe("copy");
  });

  it("rejects oversized Saved Messages backup instead of silently dropping pluginBlockedHashes", () => {
    settings.pluginBlockedHashes = Array.from({ length: 100 }, (_, i) => `${"a".repeat(56)}${String(i).padStart(8, "0")}`);
    expect(() => buildSavedMessagesBackupPayload("Overflow")).toThrow(/4096/);
  });

  it("migrates legacy presets once and removes the shared key so other slots do not inherit them", () => {
    const legacy = [{ id: "old-1", name: "Старый", createdAt: 1, json: "{}" }];
    localStorage.setItem("kyus.settings.presets", JSON.stringify(legacy));
    expect(listSettingsPresets("slot-a").map((p) => p.name)).toEqual(["Старый"]);
    expect(localStorage.getItem("kyus.settings.presets")).toBeNull();
    expect(listSettingsPresets("slot-b")).toEqual([]);
  });
});
