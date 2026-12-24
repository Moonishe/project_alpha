import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applySettingsPreset,
  buildSavedMessagesBackupPayload,
  deleteSettingsPreset,
  formatBackupDate,
  listSettingsPresets,
  parseSavedMessagesBackupPayload,
  previewSettingsChanges,
  SAVED_PRESET_TAG,
  saveSettingsPreset,
  selectLatestBackupCandidate,
} from "../settingsPresets";
import { exportSettingsJson, importSettingsJson, settings } from "../settings.svelte";

describe("settingsPresets & Saved Messages backup", () => {
  beforeEach(() => {
    localStorage.clear();
    settings.chatWallpaperPattern = "none";
    settings.chatWallpaperOpacity = 0.16;
    settings.chatWallpaperCustom = "";
    settings.groqApiKey = "gsk_super_secret_12345";
    settings.atmosphere = "aurora";
    settings.stickerSizePx = 168;
    settings.pluginBlockedHashes = [];
    settings.quickChatsBarPeersBySlot = {};
    settings.photoPickerCustomFolders = [];
    settings.doubleTapIncoming = "reply";
  });

  it("localizes malformed JSON and rejects array payloads", () => {
    expect(() => importSettingsJson("{")).toThrow("Некорректный JSON настроек");
    expect(() => parseSavedMessagesBackupPayload("{oops")).toThrow("Некорректный JSON пресета");
    expect(() => parseSavedMessagesBackupPayload('{"schemaVersion":1,"settings":[]}')).toThrow(/формат/);
  });

  it("never puts another account's quick chats into a preset or applies a foreign list", () => {
    settings.quickChatsBarPeersBySlot = { A: [7], B: [9] };
    const saved = saveSettingsPreset("A only", "light", "A");
    expect(JSON.parse(saved.json).settings.quickChatsBarPeersBySlot).toEqual({ A: [7] });
    settings.quickChatsBarPeersBySlot = { A: [10], B: [12] };
    applySettingsPreset(saved.id, undefined, "A");
    expect(settings.quickChatsBarPeersBySlot).toEqual({ A: [7], B: [12] });
  });

  it("omits device paths from Saved Messages while retaining them locally during restore", () => {
    settings.quickChatsBarPeersBySlot = { A: [7], B: [9] };
    settings.photoPickerCustomFolders = ["C:/Photos"];
    const msg = buildSavedMessagesBackupPayload("Demo", false, undefined, "A");
    const { json } = parseSavedMessagesBackupPayload(msg);
    expect(msg).not.toContain("C:/Photos");
    expect(JSON.parse(json).settings.quickChatsBarPeersBySlot).toEqual({ A: [7] });
    settings.quickChatsBarPeersBySlot = { A: [10], B: [12] };
    settings.photoPickerCustomFolders = ["D:/Personal"];
    importSettingsJson(json, { slot: "A" });
    expect(settings.photoPickerCustomFolders).toEqual(["D:/Personal"]);
    expect(settings.quickChatsBarPeersBySlot).toEqual({ A: [7], B: [12] });
  });

  it("keeps custom wallpaper bytes out of local presets and Saved Messages while preserving the active IndexedDB asset", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1EAAAAASUVORK5CYII=";
    const wallpaper = "data:image/png;base64," + btoa(atob(png.slice(png.indexOf(",") + 1)) + "x".repeat(120 * 1024));
    settings.chatWallpaperPattern = "custom";
    settings.chatWallpaperCustom = wallpaper;

    const saved = saveSettingsPreset("Custom tile", "dark", "A");
    const stored = localStorage.getItem("project_alpha.settings.presets:A") ?? "";
    expect(JSON.parse(saved.json).settings).not.toHaveProperty("chatWallpaperCustom");
    expect(stored.length).toBeLessThan(100 * 1024);
    expect(stored).not.toContain(wallpaper);

    const message = buildSavedMessagesBackupPayload("Custom tile", true, "dark", "A");
    expect(message).not.toContain(wallpaper);

    settings.chatWallpaperPattern = "doodles";
    settings.chatWallpaperCustom = wallpaper;
    applySettingsPreset(saved.id, undefined, "A");
    expect(settings.chatWallpaperPattern).toBe("custom");
    expect(settings.chatWallpaperCustom).toBe(wallpaper);
  });

  it("migrates legacy presets that embedded wallpaper bytes out of localStorage", () => {
    const wallpaper = "data:image/png;base64," + "A".repeat(120 * 1024);
    const json = JSON.stringify({ schemaVersion: 1, settings: { chatWallpaperPattern: "custom", chatWallpaperCustom: wallpaper } });
    localStorage.setItem("project_alpha.settings.presets:A", JSON.stringify([{ id: "old", name: "Old", createdAt: 1, json }]));

    const [preset] = listSettingsPresets("A");
    const stored = localStorage.getItem("project_alpha.settings.presets:A") ?? "";
    expect(JSON.parse(preset.json).settings).not.toHaveProperty("chatWallpaperCustom");
    expect(stored.length).toBeLessThan(100 * 1024);
    expect(stored).not.toContain(wallpaper);
  });

  it("restores an empty legacy delta from a tagged Saved Messages preset", () => {
    const { json } = parseSavedMessagesBackupPayload(SAVED_PRESET_TAG + ' Test\n{"schemaVersion":1,"name":"Test","settings":{}}');
    settings.stickerSizePx = 300;
    expect(() => importSettingsJson(json)).not.toThrow();
    expect(settings.stickerSizePx).not.toBe(300);
  });

  it("rejects a casual note that mentions the backup tag around valid JSON", () => {
    const note = `Please see ${SAVED_PRESET_TAG} in this example\n{"schemaVersion":1,"name":"Note","settings":{"stickerSizePx":999}}`;
    expect(() => parseSavedMessagesBackupPayload(note)).toThrow(/нет данных пресета/i);
  });

  it("accepts only a named modern or legacy header", () => {
    expect(() => parseSavedMessagesBackupPayload(`${SAVED_PRESET_TAG}\n{"schemaVersion":1,"settings":{}}`)).toThrow();
    expect(() => parseSavedMessagesBackupPayload(`${SAVED_PRESET_TAG} Demo\n{"schemaVersion":1,"settings":{}}`)).not.toThrow();
  });

  it("preserves all 20 named presets on overflow and permits updating an existing name", () => {
    for (let i = 0; i < 20; i++) saveSettingsPreset("Preset " + i, "dark", "A");
    const previous = listSettingsPresets("A");
    expect(() => saveSettingsPreset("Extra", "light", "A")).toThrow(/20/);
    expect(listSettingsPresets("A")).toEqual(previous);
    saveSettingsPreset("Preset 0", "light", "A");
    expect(listSettingsPresets("A")).toHaveLength(20);
    expect(listSettingsPresets("A")[0].id).toBe(previous[19].id);
  });

  it("reports failed preset writes and leaves the previous list intact", () => {
    const first = saveSettingsPreset("First", "dark", "A");
    const storage = localStorage;
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem() { throw new Error("quota"); },
    });
    try {
      expect(() => saveSettingsPreset("Second", "light", "A")).toThrow(/сохранить/i);
      expect(() => deleteSettingsPreset(first.id, "A")).toThrow(/сохранить/i);
      expect(listSettingsPresets("A")).toEqual([first]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not overwrite existing presets after a transient read failure", () => {
    const first = saveSettingsPreset("First", "dark", "A");
    const storage = localStorage;
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(storage.getItem.bind(storage)).mockImplementationOnce(() => { throw new Error("blocked"); }),
      setItem: storage.setItem.bind(storage),
    });
    try {
      expect(() => saveSettingsPreset("Second", "light", "A")).toThrow(/прочитать/i);
      expect(listSettingsPresets("A")).toEqual([first]);
    } finally {
      vi.unstubAllGlobals();
    }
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

  it("restores explicit wallpaper defaults from a Saved Messages backup with appearance", () => {
    settings.chatWallpaperPattern = "none";
    settings.chatWallpaperOpacity = 0.16;
    const message = buildSavedMessagesBackupPayload("Без обоев", true, "dark", "A");
    const parsed = parseSavedMessagesBackupPayload(message);
    expect(JSON.parse(message.slice(message.indexOf("\n") + 1)).settings).toMatchObject({
      chatWallpaperPattern: "none",
      chatWallpaperOpacity: 0.16,
    });

    settings.chatWallpaperPattern = "doodles";
    settings.chatWallpaperOpacity = 0.24;
    importSettingsJson(parsed.json);
    expect(settings.chatWallpaperPattern).toBe("none");
    expect(settings.chatWallpaperOpacity).toBe(0.16);
  });

  it("keeps the recipient's wallpaper when a backup excludes appearance", () => {
    settings.chatWallpaperPattern = "none";
    settings.chatWallpaperOpacity = 0.28;
    const parsed = parseSavedMessagesBackupPayload(buildSavedMessagesBackupPayload("Без оформления", false, undefined, "A"));
    expect(JSON.parse(parsed.json).settings).not.toHaveProperty("chatWallpaperPattern");
    expect(JSON.parse(parsed.json).settings).not.toHaveProperty("chatWallpaperOpacity");
    settings.chatWallpaperPattern = "doodles";
    settings.chatWallpaperOpacity = 0.24;
    importSettingsJson(parsed.json);
    expect(settings.chatWallpaperPattern).toBe("doodles");
    expect(settings.chatWallpaperOpacity).toBe(0.24);
  });

  it("omits oversized device wallpaper before checking compact preset limits", () => {
    const wallpaper = `data:image/png;base64,${"A".repeat(600 * 1024)}`;
    settings.chatWallpaperPattern = "custom";
    settings.chatWallpaperCustom = wallpaper;
    expect(() => saveSettingsPreset("Large wallpaper", "dark", "A")).not.toThrow();
    const message = buildSavedMessagesBackupPayload("Large wallpaper", true, "dark", "A");
    expect(message.length).toBeLessThanOrEqual(4096);
    expect(message).not.toContain(wallpaper);
    expect(listSettingsPresets("A")[0].json).not.toContain(wallpaper);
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

  it("compares message IDs before running validation so 5000 older records cause only 2 validations (#39)", () => {
    const validPayload = `${SAVED_PRESET_TAG} Good\n{"schemaVersion":1,"name":"Good","settings":{"textScalePct":125}}`;
    const invalidPayload = `${SAVED_PRESET_TAG} Broken\n{"schemaVersion":1,"name":"Broken","settings":{"textScalePct":125}}`;
    const messages = [
      { id: 5000, date: 1700005000, text: invalidPayload },
      { id: 4999, date: 1700004999, text: validPayload },
      ...Array.from({ length: 4998 }, (_, i) => ({
        id: 4998 - i,
        date: 1700000000 + (4998 - i),
        text: validPayload,
      })),
    ];
    let validations = 0;
    const validate = (json: string) => {
      validations += 1;
      if (messages[0].text.includes("Broken") && validations === 1) {
        throw new Error("corrupt newest");
      }
      expect(JSON.parse(json).schemaVersion).toBe(1);
    };

    const best = selectLatestBackupCandidate(messages, null, validate);
    expect(best?.id).toBe(4999);
    expect(best?.date).toBe(1700004999);
    expect(validations).toBe(2);

    // Next older page: must run 0 additional validations.
    const olderPage = Array.from({ length: 50 }, (_, i) => ({
      id: 4000 - i,
      date: 1699990000 - i,
      text: validPayload,
    }));
    const stillBest = selectLatestBackupCandidate(olderPage, best, validate);
    expect(stillBest).toBe(best);
    expect(validations).toBe(2);
  });


  it("previews omitted defaults and normalization, preserving theme opt-out, account bindings and secrets", () => {
    importSettingsJson('{"schemaVersion":1,"delta":true,"settings":{}}');
    settings.textScalePct = 170;
    settings.textSize = "large";
    settings.quickChatsBarPeersBySlot = { A:[12], B:[34] };
    const before = JSON.stringify(settings);
    const raw = JSON.stringify({schemaVersion:1,delta:true,settings:{}});
    const diff = previewSettingsChanges(raw, {slot:"A"});
    expect(diff.changes).toContainEqual({key:"textScalePct",from:170,to:100});
    expect(diff.changes.some(change => change.key === "groqApiKey" || change.key === "quickChatsBarPeersBySlot")).toBe(false);
    expect(JSON.stringify(settings)).toBe(before);
    const withoutTheme = previewSettingsChanges(JSON.stringify({schemaVersion:1,delta:true,themeIncluded:false,settings:{}}),{slot:"A"});
    expect(withoutTheme.changes.some(change => change.key === "textScalePct")).toBe(false);
    const clamped = JSON.stringify({schemaVersion:1,settings:{textScalePct:10000,quickChatsBarPeersBySlot:{A:[],B:[77]},groqApiKey:"foreign"}});
    expect(previewSettingsChanges(clamped,{slot:"A"}).changes).toContainEqual({key:"quickChatsBarPeersBySlot",from:[12],to:[]});
    const scale = previewSettingsChanges(clamped,{slot:"A"}).changes.find(change => change.key === "textScalePct");
    importSettingsJson(clamped,{slot:"A"});
    expect(scale?.to).toBe(settings.textScalePct);
    expect(settings.quickChatsBarPeersBySlot).toEqual({B:[34]});
    expect(settings.groqApiKey).toBe("gsk_super_secret_12345");
  });

  it("formats backup dates and produces a read-only diff preview without mutating settings (#18)", () => {
    expect(formatBackupDate(0)).toBe("");
    expect(formatBackupDate(1735000000).length).toBeGreaterThan(0);

    importSettingsJson('{"schemaVersion":1,"delta":true,"settings":{}}', {includeSecurity: true});
    settings.atmosphere = "aurora";
    settings.stickerSizePx = 168;
    const preview = previewSettingsChanges(
      JSON.stringify({
        schemaVersion: 1,
        themeIncluded: true,
        theme: "dark",
        settings: { atmosphere: "amber", stickerSizePx: 168, groqApiKey: "ignore" },
      }),
      { theme: "light", slot: "A" },
    );
    expect(preview.themeChange).toEqual({ from: "light", to: "dark" });
    expect(preview.changes).toEqual([{ key: "atmosphere", from: "aurora", to: "amber" }]);
    expect(settings.atmosphere).toBe("aurora");
  });

  it("skips preserved security keys and excluded appearance keys in restore diff preview", () => {
    const originalSecurity = {
      pluginProtectionLevel: settings.pluginProtectionLevel,
      pluginBlockedHashes: [...settings.pluginBlockedHashes],
      adBlockEnabled: settings.adBlockEnabled,
      hideBotsInBlacklist: settings.hideBotsInBlacklist,
      linkGuardMode: settings.linkGuardMode,
      linkGuardAllowlist: [...settings.linkGuardAllowlist],
      scamRegistryEnabled: settings.scamRegistryEnabled,
      hidePhoneMode: settings.hidePhoneMode,
      streamerMode: settings.streamerMode,
      zalgoFilter: settings.zalgoFilter,
    };
    try {
      importSettingsJson('{"schemaVersion":1,"delta":true,"settings":{}}', {includeSecurity: true});
      settings.atmosphere = "aurora";
      settings.stickerSizePx = 168;
      settings.doubleTapIncoming = "reply";
      settings.pluginProtectionLevel = "maximum";
      settings.pluginBlockedHashes = [];
      settings.adBlockEnabled = true;
      settings.hideBotsInBlacklist = false;
      settings.linkGuardMode = "warn";
      settings.linkGuardAllowlist = [];
      settings.scamRegistryEnabled = false;
      settings.hidePhoneMode = "off";
      settings.streamerMode = false;
      settings.zalgoFilter = true;

      const securityPatch = {
        pluginProtectionLevel: "standard",
        pluginBlockedHashes: ["a".repeat(64)],
        adBlockEnabled: false,
        hideBotsInBlacklist: true,
        linkGuardMode: "off",
        linkGuardAllowlist: ["example.com"],
        scamRegistryEnabled: true,
        hidePhoneMode: "hidden",
        streamerMode: true,
        zalgoFilter: false,
      };
      const appearanceWithThemeExcluded = JSON.stringify({
        schemaVersion: 1,
        themeIncluded: false,
        theme: "dark",
        settings: {
          ...securityPatch,
          atmosphere: "amber",
          stickerSizePx: 240,
          textScalePct: 125,
          chatWallpaperPattern: "doodles",
          doubleTapIncoming: "copy",
        },
      });

      const defaultPreview = previewSettingsChanges(appearanceWithThemeExcluded, {
        theme: "light",
        slot: "A",
      });
      expect(defaultPreview.themeChange).toBeNull();
      expect(defaultPreview.changes).toEqual([
        { key: "doubleTapIncoming", from: "reply", to: "copy" },
      ]);

      // Verify parity with every appearance key omitted by exportSettingsJson(false).
      const fullKeys = Object.keys(JSON.parse(exportSettingsJson(true, "dark", "A")).settings);
      const noThemeKeys = new Set(Object.keys(JSON.parse(exportSettingsJson(false, "dark", "A")).settings));
      const exportedAppearanceKeys = fullKeys.filter((k) => !noThemeKeys.has(k));
      expect(exportedAppearanceKeys.length).toBeGreaterThan(20);
      const allAppearancePayload: Record<string, unknown> = {};
      for (const key of exportedAppearanceKeys) allAppearancePayload[key] = "__changed__";
      const allAppearancePreview = previewSettingsChanges(
        JSON.stringify({
          schemaVersion: 1,
          themeIncluded: false,
          settings: allAppearancePayload,
        }),
        { theme: "light", slot: "A" },
      );
      expect(allAppearancePreview.changes).toEqual([]);

      // Opting into security import reveals the security diffs while still excluding appearance when themeIncluded is false.
      const withSecurity = previewSettingsChanges(appearanceWithThemeExcluded, {
        theme: "light",
        slot: "A",
        includeSecurity: true,
      });
      expect(withSecurity.changes.map((c) => c.key).sort()).toEqual([
        "adBlockEnabled",
        "doubleTapIncoming",
        "hideBotsInBlacklist",
        "hidePhoneMode",
        "linkGuardAllowlist",
        "linkGuardMode",
        "pluginBlockedHashes",
        "pluginProtectionLevel",
        "scamRegistryEnabled",
        "streamerMode",
        "zalgoFilter",
      ]);

      // When themeIncluded is true, appearance keys are shown while security keys remain skipped by default.
      const withThemeIncluded = previewSettingsChanges(
        JSON.stringify({
          schemaVersion: 1,
          themeIncluded: true,
          theme: "dark",
          settings: {
            ...securityPatch,
            atmosphere: "amber",
            doubleTapIncoming: "copy",
          },
        }),
        { theme: "light", slot: "A" },
      );
      expect(withThemeIncluded.themeChange).toEqual({ from: "light", to: "dark" });
      expect(withThemeIncluded.changes.map((c) => c.key).sort()).toEqual([
        "atmosphere",
        "doubleTapIncoming",
      ]);
    } finally {
      Object.assign(settings, originalSecurity);
    }
  });
});
