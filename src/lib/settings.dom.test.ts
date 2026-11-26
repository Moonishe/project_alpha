import { afterEach, describe, expect, it, vi } from "vitest";

const KEY = "oxigram.settings";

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
  document.documentElement.style.removeProperty("--scale");
  document.documentElement.style.removeProperty("--text-scale");
  document.documentElement.style.removeProperty("--ui-scale");
  document.documentElement.style.removeProperty("--bubble-radius");
  vi.resetModules();
});

describe("settings storage sanitization", () => {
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
        touchGlow: 1,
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
    expect(settings.touchGlow).toBe(true);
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
    expect(document.documentElement.dataset.touchGlow).toBe("true");
    expect(document.documentElement.dataset.atmosphere).toBe("aurora");
    expect(document.documentElement.dataset.folders).toBe("side");

    settings.highQuality = false;
    settings.glassTier = "soft";
    settings.atmosphere = "amber";
    settings.folderPosition = "top";
    settings.touchGlow = false;
    saveSettings();

    expect(document.documentElement.dataset.hq).toBe("false");
    expect(document.documentElement.dataset.glass).toBe("soft");
    expect(document.documentElement.dataset.atmosphere).toBe("amber");
    expect(document.documentElement.dataset.folders).toBe("top");
    expect(document.documentElement.dataset.touchGlow).toBe("false");
  });

  it("supports textScalePct 0..200%, legacy textSize migration, and scale helper conversions", async () => {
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

    mod.settings.textScalePct = 0;
    mod.applyTextSize();
    expect(document.documentElement.style.getPropertyValue("--scale")).toBe("0.35");
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("0.35");
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("0.85");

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
    expect(settings.customAccentColor).toBe("#5ea5e8");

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
});
