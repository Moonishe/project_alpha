import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeWallpaperCustom } from "./wallpaperUpload";
import { wallpaperIndexedDbMock } from "./test-setup/wallpaper";

const KEY = "project_alpha.settings";

afterEach(() => {
  localStorage.removeItem(KEY);
  const ds = document.documentElement.dataset;
  delete ds.hq;
  delete ds.glass;
  delete ds.touchGlow;
  delete ds.atmosphere;
  delete ds.folders;
  delete ds.accent;
  delete ds.density;
  delete ds.glassTransparency;
  delete ds.iconGradientBacking;
  delete ds.theme;
  document.documentElement.style.removeProperty("--accent");
  document.documentElement.style.removeProperty("--bubble-inner-radius");
  document.documentElement.style.removeProperty("--glass-transparency");
  document.documentElement.style.removeProperty("--scale");
  document.documentElement.style.removeProperty("--text-scale");
  document.documentElement.style.removeProperty("--ui-scale");
  document.documentElement.style.removeProperty("--bubble-radius");
  document.documentElement.style.removeProperty("--list-row-height");
  document.documentElement.style.removeProperty("--list-avatar-size");
  document.documentElement.style.removeProperty("--list-row-pad-x");
  document.documentElement.style.removeProperty("--list-row-gap");
  document.documentElement.style.removeProperty("--list-row-radius");
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("settings storage sanitization", () => {
  it("keeps custom wallpaper bytes in IndexedDB instead of the settings localStorage entry", async () => {
    vi.stubGlobal("indexedDB", wallpaperIndexedDbMock().indexedDB);
    const mod = await import("./settings.svelte");
    const asset = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle cx='10' cy='10' r='4'/></svg>")}`);
    expect(await mod.storeCustomWallpaperAsset(asset)).toBe(asset);
    mod.settings.chatWallpaperCustom = asset;
    mod.saveSettingsOnly();
    expect(JSON.parse(localStorage.getItem(KEY) ?? "{}")).not.toHaveProperty("chatWallpaperCustom");
  });

  it("migrates a legacy inline wallpaper, then hydrates it again after a module reload", async () => {
    vi.stubGlobal("indexedDB", wallpaperIndexedDbMock().indexedDB);
    const legacy = `data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle cx='10' cy='10' r='4'/></svg>")}`;
    const asset = normalizeWallpaperCustom(legacy);
    localStorage.setItem(KEY, JSON.stringify({ chatWallpaperPattern: "custom", chatWallpaperCustom: legacy }));
    let mod = await import("./settings.svelte");
    await vi.waitFor(() => expect(mod.settings.chatWallpaperCustom).toBe(asset));
    await vi.waitFor(() => expect(JSON.parse(localStorage.getItem(KEY) ?? "{}")).not.toHaveProperty("chatWallpaperCustom"));

    vi.resetModules();
    mod = await import("./settings.svelte");
    await vi.waitFor(() => expect(mod.settings.chatWallpaperCustom).toBe(asset));
    expect(mod.settings.chatWallpaperPattern).toBe("custom");
  });

  it("keeps an IndexedDB wallpaper when an older backup is imported during startup hydration", async () => {
    const storage = wallpaperIndexedDbMock();
    const asset = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle cx='10' cy='10' r='6'/></svg>")}`);
    storage.values.set("custom", asset);
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    storage.beforeRead = () => readGate;
    vi.stubGlobal("indexedDB", storage.indexedDB);
    localStorage.setItem(KEY, JSON.stringify({ chatWallpaperPattern: "custom" }));
    vi.resetModules();

    const mod = await import("./settings.svelte");
    await vi.waitFor(() => expect(storage.reads).toEqual(["custom"]));
    expect(mod.settings.chatWallpaperPattern).toBe("custom");
    expect(mod.settings.chatWallpaperCustom).toBe("");

    mod.importSettingsJson(JSON.stringify({ schemaVersion: 1, settings: { renderLatex: false } }));
    expect(mod.settings.renderLatex).toBe(false);
    expect(mod.settings.chatWallpaperPattern).toBe("custom");
    expect(storage.values.get("custom")).toBe(asset);

    releaseRead();
    await vi.waitFor(() => expect(mod.settings.chatWallpaperCustom).toBe(asset));
    expect(mod.settings.chatWallpaperPattern).toBe("custom");
    expect(JSON.parse(localStorage.getItem(KEY) ?? "{}")).not.toHaveProperty("chatWallpaperCustom");
  });

  it("keeps imported wallpaper data out of localStorage and ignores a stale same-pattern import", async () => {
    vi.stubGlobal("indexedDB", wallpaperIndexedDbMock().indexedDB);
    const mod = await import("./settings.svelte");
    const first = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle cx='10' cy='10' r='3'/></svg>")}`);
    const second = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle cx='10' cy='10' r='5'/></svg>")}`);
    const settingsJson = (asset: string) => JSON.stringify({ schemaVersion: 1, settings: { chatWallpaperPattern: "custom", chatWallpaperCustom: asset } });

    mod.importSettingsJson(settingsJson(first));
    mod.importSettingsJson(settingsJson(second));
    expect(JSON.parse(localStorage.getItem(KEY) ?? "{}")).not.toHaveProperty("chatWallpaperCustom");
    await vi.waitFor(() => expect(mod.settings.chatWallpaperCustom).toBe(second));
    expect(JSON.parse(localStorage.getItem(KEY) ?? "{}")).not.toHaveProperty("chatWallpaperCustom");
  });

  it("rolls back a wallpaper import when IndexedDB fails without persisting its base64 payload", async () => {
    vi.stubGlobal("indexedDB", {
      open() {
        const request: Record<string, unknown> = { error: new Error("database unavailable") };
        queueMicrotask(() => (request.onerror as (() => void) | undefined)?.());
        return request;
      },
    });
    const mod = await import("./settings.svelte");
    mod.settings.chatWallpaperPattern = "waves";
    const asset = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle cx='10' cy='10' r='4'/></svg>")}`);
    mod.importSettingsJson(JSON.stringify({ schemaVersion: 1, settings: { chatWallpaperPattern: "custom", chatWallpaperCustom: asset } }));
    await vi.waitFor(() => expect(mod.settings.chatWallpaperPattern).toBe("waves"));
    expect(mod.settings.chatWallpaperCustom).toBe("");
    expect(JSON.parse(localStorage.getItem(KEY) ?? "{}").chatWallpaperCustom).not.toBe(asset);
  });

  it("keeps the legacy wallpaper visible and durable when its IndexedDB migration fails", async () => {
    const storage = wallpaperIndexedDbMock();
    storage.beforeWrite = async () => { throw new Error("quota"); };
    vi.stubGlobal("indexedDB", storage.indexedDB);
    const legacy = `data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle r='3'/></svg>")}`;
    const asset = normalizeWallpaperCustom(legacy);
    localStorage.setItem(KEY, JSON.stringify({ chatWallpaperPattern: "custom", chatWallpaperCustom: legacy }));
    vi.resetModules();
    const mod = await import("./settings.svelte");
    await vi.waitFor(() => expect(storage.writes).toHaveLength(1));
    expect(mod.settings.chatWallpaperCustom).toBe(asset);
    mod.settings.stickerSizePx = 160;
    mod.saveSettingsOnly();
    expect(JSON.parse(localStorage.getItem(KEY)!).chatWallpaperCustom).toBe(legacy);
  });

  it("restores the durable wallpaper when a manual pattern selection cancels an in-flight import", async () => {
    const storage = wallpaperIndexedDbMock();
    vi.stubGlobal("indexedDB", storage.indexedDB);
    const mod = await import("./settings.svelte");
    const previous = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle r='2'/></svg>")}`);
    mod.settings.chatWallpaperCustom = await mod.storeCustomWallpaperAsset(previous);
    mod.settings.chatWallpaperPattern = "custom";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    storage.beforeWrite = () => gate;
    const imported = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle r='5'/></svg>")}`);
    mod.importSettingsJson(JSON.stringify({ schemaVersion: 1, settings: { chatWallpaperPattern: "custom", chatWallpaperCustom: imported } }));
    await vi.waitFor(() => expect(storage.writes).toHaveLength(2));
    mod.cancelPendingWallpaperPersistence();
    mod.settings.chatWallpaperPattern = "stars";
    mod.saveSettingsOnly();
    release();
    await vi.waitFor(() => expect(storage.writes).toHaveLength(3));
    await vi.waitFor(() => expect(storage.values.get("custom")).toBe(previous));
    expect(mod.settings.chatWallpaperCustom).toBe(previous);
    expect(mod.settings.chatWallpaperPattern).toBe("stars");
    expect(JSON.parse(localStorage.getItem(KEY)!)).not.toHaveProperty("chatWallpaperCustom");
  });

  it("serializes overlapping wallpaper imports and hydrates only the latest durable tile", async () => {
    const storage = wallpaperIndexedDbMock();
    vi.stubGlobal("indexedDB", storage.indexedDB);
    let mod = await import("./settings.svelte");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    storage.beforeWrite = () => gate;
    const first = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle r='3'/></svg>")}`);
    const second = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle r='5'/></svg>")}`);
    const backup = (asset: string) => JSON.stringify({ schemaVersion: 1, settings: { chatWallpaperPattern: "custom", chatWallpaperCustom: asset } });
    mod.importSettingsJson(backup(first));
    await vi.waitFor(() => expect(storage.writes).toHaveLength(1));
    mod.importSettingsJson(backup(second));
    release();
    await vi.waitFor(() => expect(mod.settings.chatWallpaperCustom).toBe(second));
    expect(storage.values.get("custom")).toBe(second);
    vi.resetModules();
    mod = await import("./settings.svelte");
    await vi.waitFor(() => expect(mod.settings.chatWallpaperCustom).toBe(second));
    expect(mod.settings.chatWallpaperPattern).toBe("custom");
  });

  it("preserves custom wallpaper for old backups and honors an explicit removal", async () => {
    const storage = wallpaperIndexedDbMock();
    vi.stubGlobal("indexedDB", storage.indexedDB);
    const mod = await import("./settings.svelte");
    const previous = normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent("<svg viewBox='0 0 20 20'><circle r='2'/></svg>")}`);
    mod.settings.chatWallpaperCustom = await mod.storeCustomWallpaperAsset(previous);
    mod.settings.chatWallpaperPattern = "custom";
    mod.settings.chatWallpaperOpacity = 0.21;
    mod.importSettingsJson(JSON.stringify({ schemaVersion: 1, settings: { renderLatex: false } }));
    expect(mod.settings.chatWallpaperCustom).toBe(previous);
    expect(mod.settings.chatWallpaperPattern).toBe("custom");
    expect(mod.settings.chatWallpaperOpacity).toBe(0.21);
    expect(storage.values.get("custom")).toBe(previous);
    mod.importSettingsJson(JSON.stringify({ schemaVersion: 1, settings: { chatWallpaperCustom: "" } }));
    await vi.waitFor(() => expect(mod.settings.chatWallpaperCustom).toBe(""));
    expect(mod.settings.chatWallpaperPattern).toBe("doodles");
    expect(storage.values.has("custom")).toBe(false);
  });

  it("retries the latest slider value after a failed flush of a debounced write", async () => {
    const { settings, saveSettingsDebounced, flushSettings } = await import("./settings.svelte");
    const write = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
    try {
      settings.stickerSizePx = 140;
      saveSettingsDebounced();
      settings.stickerSizePx = 165;
      saveSettingsDebounced();
      flushSettings();
      expect(write).toHaveBeenCalledTimes(1);
      flushSettings();
      flushSettings();
      expect(write).toHaveBeenCalledTimes(2);
      expect(JSON.parse(localStorage.getItem(KEY)!).stickerSizePx).toBe(165);
    } finally {
      write.mockRestore();
      vi.useRealTimers();
    }
  });

  it("falls back to defaults for a foreign textSize and a non-boolean switch", async () => {
    // A build with a fourth size or a legacy string boolean must not leak
    // into CSS: an unknown textSize used to produce `--scale: undefined`.
    localStorage.setItem(KEY, JSON.stringify({ textSize: "huge", autoloadImages: "yes" }));
    vi.resetModules();

    const { settings, applyTextSize } = await import("./settings.svelte");

    expect(settings.textSize).toBe("normal");
    expect(settings.autoloadImages).toBe(true);

    applyTextSize();
    const scale = document.documentElement.style.getPropertyValue("--scale");
    expect(scale).toBe("1");
    expect(scale).not.toBe("undefined");
  });

  it("sanitizes visual texture, layout, anti-spam, and Groq fields and applies root data attributes", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        highQuality: "nope",
        glassTier: "diamond",
        touchGlow: true,
        atmosphere: "neon",
        folderPosition: "bottom",
        antiSpamCollapse: "yes",
        avatarInDm: false,
        hideDmHeaderAvatar: true,
        showBirthdaysPill: false,
        groqApiKey: "  gsk_test_123  ",
        groqModel: "",
        groqLanguage: 42,
      }),
    );
    vi.resetModules();

    const { settings, applyVisualSettings, saveSettings } = await import("./settings.svelte");

    expect(settings.highQuality).toBe(true);
    expect(settings.glassTier).toBe("realistic");
    expect(settings.atmosphere).toBe("aurora");
    expect(settings.folderPosition).toBe("side");
    expect(settings.antiSpamCollapse).toBe(true);
    expect(settings.avatarInDm).toBe(false);
    expect(settings.hideDmHeaderAvatar).toBe(true);
    expect(settings.showBirthdaysPill).toBe(false);
    expect(settings.groqApiKey).toBe("gsk_test_123");
    expect(settings.groqModel).toBe("whisper-large-v3-turbo");
    expect(settings.groqLanguage).toBe("ru");

    applyVisualSettings();
    expect(document.documentElement.dataset.hq).toBe("true");
    expect(document.documentElement.dataset.glass).toBe("realistic");
    expect(document.documentElement.dataset.touchGlow).toBeUndefined();
    expect(document.documentElement.dataset.atmosphere).toBe("aurora");
    expect(document.documentElement.dataset.folders).toBe("side");

    settings.highQuality = false;
    settings.glassTier = "soft";
    settings.atmosphere = "amber";
    settings.folderPosition = "top";
    saveSettings();

    expect(document.documentElement.dataset.hq).toBe("false");
    expect(document.documentElement.dataset.glass).toBe("soft");
    expect(document.documentElement.dataset.atmosphere).toBe("amber");
    expect(document.documentElement.dataset.folders).toBe("top");
    expect(JSON.parse(localStorage.getItem(KEY)!)).not.toHaveProperty("touchGlow");
  });

  it("supports textScalePct 80..200%, legacy textSize migration, and scale helper conversions", async () => {
    localStorage.setItem(KEY, JSON.stringify({ textSize: "large" }));
    vi.resetModules();

    let mod = await import("./settings.svelte");
    expect(mod.settings.textScalePct).toBe(112);
    expect(mod.textSizeToPct("small")).toBe(90);
    expect(mod.textSizeToPct("normal")).toBe(100);
    expect(mod.textSizeToPct("large")).toBe(112);
    expect(mod.pctToTextSize(90)).toBe("small");
    expect(mod.pctToTextSize(100)).toBe("normal");
    expect(mod.pctToTextSize(112)).toBe("large");

    mod.settings.textScalePct = 49;
    mod.applyTextSize();
    expect(document.documentElement.style.getPropertyValue("--scale")).toBe("0.8");
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("0.8");
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("0.85");

    mod.settings.textScalePct = 80;
    mod.applyTextSize();
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("0.8");

    mod.settings.textScalePct = 100;
    mod.applyTextSize();
    expect(document.documentElement.style.getPropertyValue("--scale")).toBe("1");
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("1");
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("1");

    mod.settings.textScalePct = 200;
    mod.applyTextSize();
    expect(document.documentElement.style.getPropertyValue("--scale")).toBe("2");
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("2");
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("1.35");

    localStorage.setItem(KEY, JSON.stringify({ textSize: "small", textScalePct: 999.4 }));
    vi.resetModules();
    mod = await import("./settings.svelte");
    expect(mod.settings.textScalePct).toBe(200);

    localStorage.setItem(KEY, JSON.stringify({ textScalePct: 49 }));
    vi.resetModules();
    mod = await import("./settings.svelte");
    expect(mod.settings.textScalePct).toBe(80);
  });

  it("loads defaults and sanitizes Wave 1.1 parity settings and neuralTyping animateIncoming", async () => {
    vi.resetModules();
    let mod = await import("./settings.svelte");

    expect(mod.settings.neuralTyping.animateIncoming).toBe(true);
    expect(mod.settings.neuralTyping.animateOutgoing).toBe(true);
    expect(mod.settings.chatWeekdayMode).toBe("off");
    expect(mod.settings.autoUpdateTrackingFilter).toBe(true);
    expect(mod.settings.sendImagesCompressed).toBe(true);
    expect(mod.settings.rememberImageCompression).toBe(false);
    expect(mod.settings.linkGuardMode).toBe("warn");
    expect(mod.settings.linkGuardAllowlist).toEqual([]);
    expect(mod.settings.cleanUrlsOnSend).toBe(false);
    expect(mod.settings.scamRegistryEnabled).toBe(false);
    expect(mod.settings.floatingRoundVideo).toBe(false);
    expect(mod.settings.floatingRoundScale).toBe(130);

    const oversizedAllowlist = Array.from({ length: 505 }, (_, i) => `  Example${i}.COM  `);
    oversizedAllowlist.unshift("", "   ", 123 as unknown as string);

    localStorage.setItem(
      KEY,
      JSON.stringify({
        chatWeekdayMode: "iso",
        autoUpdateTrackingFilter: false,
        sendImagesCompressed: false,
        rememberImageCompression: true,
        linkGuardMode: "strict",
        linkGuardAllowlist: oversizedAllowlist,
        cleanUrlsOnSend: true,
        scamRegistryEnabled: true,
        floatingRoundVideo: true,
        floatingRoundScale: 240.2,
        neuralTyping: {
          animateIncoming: false,
          animateOutgoing: false,
        },
      }),
    );
    vi.resetModules();
    mod = await import("./settings.svelte");

    expect(mod.settings.chatWeekdayMode).toBe("iso");
    expect(mod.settings.autoUpdateTrackingFilter).toBe(false);
    expect(mod.settings.sendImagesCompressed).toBe(false);
    expect(mod.settings.rememberImageCompression).toBe(true);
    expect(mod.settings.linkGuardMode).toBe("strict");
    expect(mod.settings.linkGuardAllowlist).toHaveLength(500);
    expect(mod.settings.linkGuardAllowlist[0]).toBe("example0.com");
    expect(mod.settings.linkGuardAllowlist[499]).toBe("example499.com");
    expect(mod.settings.cleanUrlsOnSend).toBe(true);
    expect(mod.settings.scamRegistryEnabled).toBe(true);
    expect(mod.settings.floatingRoundVideo).toBe(true);
    expect(mod.settings.floatingRoundScale).toBe(200);
    expect(mod.settings.neuralTyping.animateIncoming).toBe(false);
    expect(mod.settings.neuralTyping.animateOutgoing).toBe(false);

    localStorage.setItem(
      KEY,
      JSON.stringify({
        chatWeekdayMode: "invalid",
        autoUpdateTrackingFilter: "no",
        sendImagesCompressed: 0,
        rememberImageCompression: "yes",
        linkGuardMode: "block-all",
        linkGuardAllowlist: "not-an-array",
        scamRegistryEnabled: 1,
        floatingRoundVideo: "true",
        floatingRoundScale: 40,
        neuralTyping: {
          animateIncoming: "false",
        },
      }),
    );
    vi.resetModules();
    mod = await import("./settings.svelte");

    expect(mod.settings.chatWeekdayMode).toBe("off");
    expect(mod.settings.autoUpdateTrackingFilter).toBe(true);
    expect(mod.settings.sendImagesCompressed).toBe(true);
    expect(mod.settings.rememberImageCompression).toBe(false);
    expect(mod.settings.linkGuardMode).toBe("warn");
    expect(mod.settings.linkGuardAllowlist).toEqual([]);
    expect(mod.settings.scamRegistryEnabled).toBe(false);
    expect(mod.settings.floatingRoundVideo).toBe(false);
    expect(mod.settings.floatingRoundScale).toBe(100);
    expect(mod.settings.neuralTyping.animateIncoming).toBe(true);
  });

  it("sanitizes accentPalette, bubbleRadius, and listDensity and applies root dataset and --bubble-radius", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        accentPalette: "neon-pink",
        bubbleRadius: "square",
        listDensity: "ultra",
      }),
    );
    vi.resetModules();

    const { settings, applyVisualSettings, saveSettings } = await import("./settings.svelte");

    expect(settings.accentPalette).toBe("glacier");
    expect(settings.bubbleRadius).toBe("rounded");
    expect(settings.listDensity).toBe("comfortable");

    applyVisualSettings();
    expect(document.documentElement.dataset.accent).toBe("glacier");
    expect(document.documentElement.dataset.density).toBe("comfortable");
    expect(document.documentElement.style.getPropertyValue("--bubble-radius")).toBe("18px");

    settings.accentPalette = "emerald";
    settings.bubbleRadius = "modern";
    settings.listDensity = "compact";
    saveSettings();
    expect(document.documentElement.dataset.accent).toBe("emerald");
    expect(document.documentElement.dataset.density).toBe("compact");
    expect(document.documentElement.style.getPropertyValue("--bubble-radius")).toBe("14px");

    settings.bubbleRadius = "compact";
    applyVisualSettings();
    expect(document.documentElement.style.getPropertyValue("--bubble-radius")).toBe("10px");
  });

  it("supports continuous bubbleRadiusPct 0..100 and glassTransparency 0..100", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        bubbleRadiusPct: 100,
        glassTransparency: 140,
      }),
    );
    vi.resetModules();

    const { settings, applyVisualSettings, bubblePctToPx } = await import("./settings.svelte");
    expect(settings.bubbleRadiusPct).toBe(100);
    expect(settings.bubbleRadius).toBe("rounded");
    expect(settings.glassTransparency).toBe(100);
    expect(bubblePctToPx(0)).toEqual({ outer: 4, inner: 2 });
    expect(bubblePctToPx(100)).toEqual({ outer: 24, inner: 8 });

    applyVisualSettings();
    expect(document.documentElement.style.getPropertyValue("--bubble-radius")).toBe("24px");
    expect(document.documentElement.style.getPropertyValue("--bubble-inner-radius")).toBe("8px");
    expect(document.documentElement.dataset.glassTransparency).toBe("100");
    expect(document.documentElement.style.getPropertyValue("--glass-transparency")).toBe("1");

    settings.bubbleRadiusPct = 0;
    settings.bubbleRadius = "compact";
    settings.glassTransparency = 20;
    applyVisualSettings();
    expect(document.documentElement.style.getPropertyValue("--bubble-radius")).toBe("4px");
    expect(document.documentElement.dataset.glassTransparency).toBe("20");
    expect(document.documentElement.style.getPropertyValue("--glass-transparency")).toBe("0.2");
  });

  it("supports custom accent palette with contrast-safe token derivation and cleanup", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        accentPalette: "custom",
        customAccentColor: "not-a-color",
      }),
    );
    vi.resetModules();

    const { settings, applyVisualSettings, deriveCustomAccentTokens, saveSettings } = await import("./settings.svelte");
    expect(settings.accentPalette).toBe("custom");
    expect(settings.customAccentColor).toBe("#e8edf7");

    for (const hex of ["#050505", "#ffff00", "#ff5e7e", "#14b8a6"]) {
      const dark = deriveCustomAccentTokens(hex, "dark");
      const light = deriveCustomAccentTokens(hex, "light");
      expect(dark.accent).toMatch(/^#[0-9a-f]{6}$/);
      expect(dark.bubbleOut).toMatch(/^#[0-9a-f]{6}$/);
      expect(light.accent).toMatch(/^#[0-9a-f]{6}$/);
      expect(light.link).toMatch(/^#[0-9a-f]{6}$/);
    }

    settings.customAccentColor = "#ff5e7e";
    saveSettings();
    expect(document.documentElement.dataset.accent).toBe("custom");
    expect(document.documentElement.style.getPropertyValue("--accent")).toMatch(/^#[0-9a-f]{6}$/);

    settings.accentPalette = "glacier";
    applyVisualSettings();
    expect(document.documentElement.dataset.accent).toBe("glacier");
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe("");
  });

  it("supports continuous listDensityPct 0..100, clamping, legacy migration, and density CSS metrics", async () => {
    localStorage.setItem(KEY, JSON.stringify({ listDensity: "compact" }));
    vi.resetModules();

    let mod = await import("./settings.svelte");
    expect(mod.settings.listDensity).toBe("compact");
    expect(mod.settings.listDensityPct).toBe(0);
    expect(mod.listDensityToPct("compact")).toBe(0);
    expect(mod.listDensityToPct("comfortable")).toBe(50);
    expect(mod.pctToListDensity(25)).toBe("compact");
    expect(mod.pctToListDensity(26)).toBe("comfortable");
    expect(mod.listDensityPctToMetrics(0)).toEqual({
      rowHeight: 54,
      avatarSize: 40,
      padX: 8,
      gap: 10,
      radius: 12,
    });
    expect(mod.listDensityPctToMetrics(50)).toEqual({
      rowHeight: 66,
      avatarSize: 48,
      padX: 10,
      gap: 12,
      radius: 14,
    });
    expect(mod.listDensityPctToMetrics(100)).toEqual({
      rowHeight: 76,
      avatarSize: 52,
      padX: 12,
      gap: 14,
      radius: 16,
    });

    mod.applyVisualSettings();
    expect(document.documentElement.style.getPropertyValue("--list-row-height")).toBe("54px");
    expect(document.documentElement.style.getPropertyValue("--list-avatar-size")).toBe("40px");
    expect(document.documentElement.style.getPropertyValue("--list-row-pad-x")).toBe("8px");
    expect(document.documentElement.style.getPropertyValue("--list-row-gap")).toBe("10px");
    expect(document.documentElement.style.getPropertyValue("--list-row-radius")).toBe("12px");

    localStorage.setItem(KEY, JSON.stringify({ listDensityPct: 145.2 }));
    vi.resetModules();
    mod = await import("./settings.svelte");
    expect(mod.settings.listDensityPct).toBe(100);
    expect(mod.settings.listDensity).toBe("comfortable");
    mod.applyVisualSettings();
    expect(document.documentElement.style.getPropertyValue("--list-row-height")).toBe("76px");
    expect(document.documentElement.style.getPropertyValue("--list-avatar-size")).toBe("52px");
    expect(document.documentElement.style.getPropertyValue("--list-row-pad-x")).toBe("12px");
    expect(document.documentElement.style.getPropertyValue("--list-row-gap")).toBe("14px");
    expect(document.documentElement.style.getPropertyValue("--list-row-radius")).toBe("16px");

    localStorage.setItem(KEY, JSON.stringify({ listDensityPct: -12 }));
    vi.resetModules();
    mod = await import("./settings.svelte");
    expect(mod.settings.listDensityPct).toBe(0);
    expect(mod.settings.listDensity).toBe("compact");
  });

  it("persists fog, apricot, moss, and dusk atmospheres and exposes ATMOSPHERE_OPTIONS", async () => {
    for (const atm of ["fog", "apricot", "moss", "dusk"] as const) {
      localStorage.setItem(KEY, JSON.stringify({ atmosphere: atm }));
      vi.resetModules();

      const mod = await import("./settings.svelte");
      expect(mod.settings.atmosphere).toBe(atm);
      expect(mod.ATMOSPHERE_OPTIONS.some((o) => o.id === atm)).toBe(true);
      mod.saveSettings();
      expect(document.documentElement.dataset.atmosphere).toBe(atm);
      expect(JSON.parse(localStorage.getItem(KEY)!).atmosphere).toBe(atm);
    }
  });

  it("ignores untrusted includeSecurity flag inside backup JSON and preserves zalgoFilter", async () => {
    vi.resetModules();
    const mod = await import("./settings.svelte");
    mod.settings.pluginProtectionLevel = "maximum";
    mod.settings.linkGuardMode = "strict";
    mod.settings.zalgoFilter = true;

    const crafted = JSON.stringify({
      schemaVersion: 1,
      includeSecurity: true,
      settings: {
        pluginProtectionLevel: "optimal",
        linkGuardMode: "off",
        zalgoFilter: false,
      },
    });
    mod.importSettingsJson(crafted);
    expect(mod.settings.pluginProtectionLevel).toBe("maximum");
    expect(mod.settings.linkGuardMode).toBe("strict");
    expect(mod.settings.zalgoFilter).toBe(true);
  });

  it("isolates size updates from glass, palette and tray work, including in-place gradient changes", async () => {
    const { settings, applyVisualSettings } = await import("./settings.svelte");
    const optics = await import("./liquidGlass/optics");
    const desktop = await import("./desktopAppearance");
    const root = document.documentElement;
    const previousTheme = root.dataset.iconTheme;
    try {
      root.dataset.iconTheme = "dark";
      settings.stickerSizePx = 140;
      settings.iconTint = "adaptive";
      settings.iconGradients.dark = ["#eeeeee", "#ccccee"];
      applyVisualSettings("dark");
      const refresh = vi.spyOn(optics, "refreshAllGlass");
      const sync = vi.spyOn(desktop, "syncDesktopAppearance");
      const writes = vi.spyOn(root.style, "setProperty");
      const reads = vi.spyOn(globalThis, "getComputedStyle");
      settings.stickerSizePx = 150;
      applyVisualSettings("dark");
      expect(writes.mock.calls).toEqual([["--sticker-size", "150px"]]);
      expect(reads).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      settings.iconGradients.dark[0] = "#4488cc";
      applyVisualSettings("dark");
      expect(sync).toHaveBeenCalledTimes(1);
      root.dataset.iconTheme = "light";
      applyVisualSettings("dark");
      expect(sync).toHaveBeenLastCalledWith(root, expect.any(String), null);
      settings.highQuality = !settings.highQuality;
      applyVisualSettings("dark");
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      if (previousTheme === undefined) delete root.dataset.iconTheme;
      else root.dataset.iconTheme = previousTheme;
    }
  });

  it("gates custom icon gradients and Fluid Liquid Glass tint layers under mono mode and preserves round-trip backup", async () => {
    vi.resetModules();
    document.documentElement.dataset.theme = "dark";
    const mod = await import("./settings.svelte");
    const style = document.documentElement.style;

    mod.settings.iconTint = "accent";
    mod.settings.iconGradients = {
      dark: ["#dceeff", "#7ba7f0"],
      light: ["#365577", "#3268b2"],
    };
    mod.applyVisualSettings("dark");

    expect(style.getPropertyValue("--icon-gradient-start")).toMatch(/^#[0-9a-f]{6}$/);
    expect(style.getPropertyValue("--icon-gradient-end")).toMatch(/^#[0-9a-f]{6}$/);
    expect(style.getPropertyValue("--icon-gradient-start-default")).toBe(
      style.getPropertyValue("--icon-gradient-start"),
    );
    expect(style.getPropertyValue("--icon-gradient-end-default")).toBe(
      style.getPropertyValue("--icon-gradient-end"),
    );
    expect(style.getPropertyValue("--icon-gradient-start-on-accent")).toMatch(/^#[0-9a-f]{6}$/);
    expect(style.getPropertyValue("--icon-gradient-end-on-accent")).toMatch(/^#[0-9a-f]{6}$/);
    expect(document.documentElement.dataset.iconGradientBacking).toBe("true");
    expect(style.getPropertyValue("--theme-glass-tint")).toContain("linear-gradient(");
    expect(style.getPropertyValue("--theme-glass-tint-panel")).toContain("linear-gradient(");
    expect(style.getPropertyValue("--theme-glass-tint-static")).toContain("linear-gradient(");
    expect(style.getPropertyValue("--irid-cyan")).toContain("color-mix(");
    expect(style.getPropertyValue("--irid-violet")).toContain("color-mix(");

    // Extreme dark-on-dark source is auto-calibrated for icon legibility without mutating stored source.
    mod.settings.iconGradients.dark = ["#111827", "#1e293b"];
    mod.applyVisualSettings("dark");
    expect(mod.settings.iconGradients.dark).toEqual(["#111827", "#1e293b"]);
    expect(style.getPropertyValue("--icon-gradient-start")).not.toBe("#111827");

    // Restore readable pair before testing mono gating & round-trip backup.
    mod.settings.iconGradients.dark = ["#dceeff", "#7ba7f0"];
    mod.applyVisualSettings("dark");

    // Switching to mono clears active glass/icon gradient CSS tokens while keeping saved pairs intact.
    mod.settings.iconTint = "mono";
    mod.applyVisualSettings("dark");
    expect(style.getPropertyValue("--icon-gradient-start")).toBe("");
    expect(style.getPropertyValue("--icon-gradient-start-default")).toBe("");
    expect(style.getPropertyValue("--icon-gradient-start-on-accent")).toBe("");
    expect(document.documentElement.dataset.iconGradientBacking).toBe("false");
    expect(style.getPropertyValue("--theme-glass-tint")).toBe("");
    expect(style.getPropertyValue("--theme-glass-tint-panel")).toBe("");
    expect(style.getPropertyValue("--theme-glass-tint-static")).toBe("");
    expect(mod.settings.iconGradients.dark).toEqual(["#dceeff", "#7ba7f0"]);

    // Switching back to adaptive restores all Liquid Glass tint layers immediately.
    mod.settings.iconTint = "adaptive";
    mod.applyVisualSettings("dark");
    expect(style.getPropertyValue("--icon-gradient-start")).toMatch(/^#[0-9a-f]{6}$/);
    expect(style.getPropertyValue("--theme-glass-tint-panel")).toContain("linear-gradient(");

    // Backup export + import round-trips both dark and light gradient pairs cleanly.
    const exported = mod.exportSettingsJson(true, "dark");
    mod.settings.iconGradients = { dark: null, light: null };
    mod.applyVisualSettings("dark");
    expect(style.getPropertyValue("--theme-glass-tint")).toBe("");

    mod.importSettingsJson(exported);
    expect(mod.settings.iconGradients).toEqual({
      dark: ["#dceeff", "#7ba7f0"],
      light: ["#365577", "#3268b2"],
    });
  });
});
