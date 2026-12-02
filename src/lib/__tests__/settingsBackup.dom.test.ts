import { beforeEach, describe, expect, it } from "vitest";
import { exportSettingsJson, importSettingsJson, settings } from "../settings.svelte";

describe("settings JSON export and import", () => {
  beforeEach(() => {
    localStorage.clear();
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
