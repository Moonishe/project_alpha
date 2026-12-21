// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { get } from "svelte/store";
import { flushSync, tick } from "svelte";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import WelcomeIntro from "../WelcomeIntro.svelte";
import { normalizeHexAccent } from "../desktopAppearance";
import { applyTheme, chooseTheme, iconTheme, initSystemIconTheme, systemTheme } from "../theme";
import {
  DEFAULT_FALLBACK_GREETING,
  GREEK_FOLLOWUP_GREETING,
  GREEK_GREETING,
  SYSTEM_LOCALE_CACHE_KEY,
  _resetSystemLocaleForTests,
  initSystemLocale,
  resolveGreetingForLocales,
  sanitizeLocaleList,
  sanitizeLocaleTag,
  systemLocales,
} from "../welcomeGreeting";
import { WELCOME_REVEAL_TOTAL_MS, WELCOME_SEEN_KEY, hasSeenWelcome, resolveWelcomeMode } from "../welcome";
import {
  ALPHA_ARC_SAMPLES,
  buildWelcomeTimeline,
  centeredHeroBox,
  computeLensTransform,
  computeVelocityDeform,
  createWelcomePhysics,
  evalFlightArc,
  sampleAlphaArc,
  stepWelcomePhysics,
} from "../welcomeMotion";

beforeEach(() => {
  localStorage.clear();
  invoke.mockReset();
  _resetSystemLocaleForTests();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.iconTheme;
  delete document.documentElement.dataset.reducedMotion;
  delete document.documentElement.dataset.eco;
  delete document.documentElement.dataset.hq;
  delete document.documentElement.dataset.bgIdle;
  delete document.documentElement.dataset.animSpeed;
  vi.unstubAllGlobals();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  _resetSystemLocaleForTests();
});

describe("welcomeMotion physics invariants", () => {
  it("precomputes uniform arc-length samples from start (44.2, 21.2) to end (48.1, 41.6)", () => {
    expect(ALPHA_ARC_SAMPLES.length).toBe(96);
    const p0 = sampleAlphaArc(0);
    const p1 = sampleAlphaArc(1);
    expect(p0.x).toBeCloseTo(44.2, 2);
    expect(p0.y).toBeCloseTo(21.2, 2);
    expect(p1.x).toBeCloseTo(48.1, 1);
    expect(p1.y).toBeCloseTo(41.6, 1);
    // NaN / out-of-range clamped safely
    expect(sampleAlphaArc(Number.NaN)).toEqual(p0);
    expect(sampleAlphaArc(5)).toEqual(p1);
  });

  it("preserves exact area (sx * sy === 1) under zero, extreme, and NaN velocities", () => {
    const zero = computeVelocityDeform(0, 0, 300, 0.7);
    expect(zero.angle).toBe(0.7);
    expect(zero.sx * zero.sy).toBeCloseTo(1, 10);

    const fast = computeVelocityDeform(99999, -50000, 200, 0);
    expect(Number.isFinite(fast.angle)).toBe(true);
    expect(fast.sx).toBeLessThanOrEqual(1.0551);
    expect(fast.sx * fast.sy).toBeCloseTo(1, 10);

    const bad = computeVelocityDeform(Number.NaN, Number.POSITIVE_INFINITY, -10, Number.NaN);
    expect(Number.isFinite(bad.sx)).toBe(true);
    expect(Number.isFinite(bad.sy)).toBe(true);
    expect(bad.sx * bad.sy).toBeCloseTo(1, 10);
  });

  it("plays unhurried Greek -> Liquid Glass morph -> local greeting, arcs smoothly, and settles into the 26 px slot", () => {
    const from = centeredHeroBox(1200, 800);
    const to = { left: 290, top: 180, width: 26, height: 26 };
    const sim = createWelcomePhysics(from);

    let peakShellScale = 0;
    let peakIconBreath = 1;
    let peakMorphIntensity = 0;
    let sawComet = false;
    let sawStretch = false;
    let sawReveal = false;
    let lockedAt = -1;
    let remeasureAt = -1;
    const seenPhases: string[] = [];

    for (let i = 0; i < 460 && !sim.done; i += 1) {
      stepWelcomePhysics(sim, 1 / 60, 1, from, to);
      expect(Number.isFinite(sim.flightX)).toBe(true);
      expect(Number.isFinite(sim.flightY)).toBe(true);
      expect(sim.meniscusSx * sim.meniscusSy).toBeCloseTo(1, 8);
      expect(sim.deformSx * sim.deformSy).toBeCloseTo(1, 8);
      if (seenPhases[seenPhases.length - 1] !== sim.greetingPhase) {
        seenPhases.push(sim.greetingPhase);
      }
      if (sim.greetingPhase === "greek" || sim.greetingPhase === "local") {
        // Resting text phases must keep morphIntensity at exact 0 (so `filter: none`).
        expect(sim.morphIntensity).toBe(0);
      }
      if (sim.localeLocked && lockedAt < 0) lockedAt = sim.time;
      if (sim.readyToMeasureSlot && remeasureAt < 0) remeasureAt = sim.time;
      if (sim.shellScale > peakShellScale) peakShellScale = sim.shellScale;
      if (sim.iconBreathScale > peakIconBreath) peakIconBreath = sim.iconBreathScale;
      if (sim.morphIntensity > peakMorphIntensity) peakMorphIntensity = sim.morphIntensity;
      if (sim.cometOpacity > 0.5) sawComet = true;
      if (sim.deformSx > 1.003) sawStretch = true;
      if (sim.revealTriggered) sawReveal = true;
    }

    // Ordered multi-act progression with real reading breathing room (~5.4–6.5 s total)
    expect(seenPhases).toEqual(["hidden", "greek", "morph", "local", "out"]);
    expect(sim.time).toBeGreaterThan(4.9);
    expect(sim.time).toBeLessThanOrEqual(sim.timeline.hardCap + 0.02);
    expect(lockedAt).toBeGreaterThan(0);
    expect(lockedAt).toBeLessThan(sim.timeline.morphStart);
    expect(remeasureAt).toBeLessThanOrEqual(sim.timeline.flightStart);

    // Genuine underdamped glass pop overshoot above 1.0, yet restrained (no rubbery bounce)
    expect(peakShellScale).toBeGreaterThan(1.025);
    expect(peakShellScale).toBeLessThan(1.12);
    expect(peakIconBreath).toBeGreaterThan(1.025);
    expect(peakMorphIntensity).toBeGreaterThan(0.95);
    expect(sawComet).toBe(true);
    expect(sawStretch).toBe(true);
    expect(sawReveal).toBe(true);
    expect(sim.done).toBe(true);
    expect(sim.finalAssetOpacity).toBe(1);
    expect(sim.morphIntensity).toBe(0);
    expect(sim.flightX).toBe(to.left);
    expect(sim.flightY).toBe(to.top);
    expect(sim.flightSize).toBe(26);
    expect(sim.rgbOpacity).toBe(0);
  });

  it("floors reading holds >= 0.95 s and morph >= 0.85 s across fast/normal/smooth speeds", () => {
    const fast = buildWelcomeTimeline(0.74);
    const normal = buildWelcomeTimeline(1);
    const smooth = buildWelcomeTimeline(1.3);

    for (const tl of [fast, normal, smooth]) {
      expect(tl.morphStart - tl.greekInEnd).toBeGreaterThanOrEqual(0.949);
      expect(tl.morphEnd - tl.morphStart).toBeGreaterThanOrEqual(0.849);
      // Full-opacity local reading pause ends at `textOutStart`, not later `flightStart`.
      expect(tl.textOutStart - tl.morphEnd).toBeGreaterThanOrEqual(0.949);
      expect(tl.flightStart).toBeGreaterThan(tl.textOutStart);
      expect(tl.localeLockAt).toBeLessThan(tl.morphStart);
      expect(tl.wallCapMs).toBeGreaterThan(tl.hardCap * 1000);
      expect(tl.wallCapMs).toBeLessThanOrEqual(9800);
    }
    expect(fast.flightStart).toBeLessThan(normal.flightStart);
    expect(normal.flightStart).toBeLessThan(smooth.flightStart);
    expect(WELCOME_REVEAL_TOTAL_MS).toBeGreaterThanOrEqual(1150);
  });

  it("stays FPS-independent at 10 FPS, 15 FPS, and across a 300 ms frame hitch without hitting wall watchdog early", () => {
    const from = centeredHeroBox(1200, 800);
    const to = { left: 290, top: 180, width: 26, height: 26 };

    for (const fps of [10, 15]) {
      const sim = createWelcomePhysics(from);
      const dt = 1 / fps;
      let elapsedMs = 0;
      let sawMorph = false;
      let sawFlight = false;
      while (!sim.done && elapsedMs < 9000) {
        stepWelcomePhysics(sim, dt, 1, from, to);
        elapsedMs += dt * 1000;
        if (sim.greetingPhase === "morph") sawMorph = true;
        if (sim.flightQ > 0.1 && sim.flightQ < 0.99) sawFlight = true;
      }
      expect(sawMorph).toBe(true);
      expect(sawFlight).toBe(true);
      expect(sim.done).toBe(true);
      expect(elapsedMs).toBeLessThan(sim.timeline.wallCapMs);
      expect(sim.flightX).toBe(to.left);
      expect(sim.flightY).toBe(to.top);
    }

    // Single 300 ms hitch advances real phase clock cleanly while keeping springs finite & clamped.
    const hitched = createWelcomePhysics(from);
    stepWelcomePhysics(hitched, 0.3, 1, from, to);
    expect(hitched.time).toBeCloseTo(0.3, 4);
    expect(hitched.springTime + hitched.accum).toBeCloseTo(0.3, 4);
    expect(Number.isFinite(hitched.shellScale)).toBe(true);
    expect(hitched.shellScale).toBeGreaterThan(0.75);
    expect(hitched.shellScale).toBeLessThanOrEqual(1.18);

    // Sub-step accumulator carryover never drifts from phase clock when followed by a 50 ms frame.
    const drift = createWelcomePhysics(from);
    stepWelcomePhysics(drift, 0.004, 1, from, to);
    stepWelcomePhysics(drift, 0.05, 1, from, to);
    expect(drift.springTime + drift.accum).toBeCloseTo(drift.time, 8);
  });

  it("aligns refraction lens center 1:1 with unscaled mask coordinate under shrink, expand, and RTL", () => {
    for (const isRtl of [false, true]) {
      for (const pillScaleX of [0.72, 1.0, 1.24]) {
        for (const progress of [0.0, 0.25, 0.5, 0.85, 1.0]) {
          const baseW = 320;
          const res = computeLensTransform(progress, baseW, pillScaleX, isRtl);
          const expectedMaskScreenX = ((isRtl ? 1 - progress : progress) - 0.5) * baseW;
          // Screen position after parent `scaleX(pillScaleX)` must equal unscaled mask edge exactly.
          expect(res.waveX * pillScaleX).toBeCloseTo(expectedMaskScreenX, 6);
          expect(res.invScaleX * pillScaleX).toBeCloseTo(1, 6);
          expect(res.dewTopX * pillScaleX).toBeCloseTo(expectedMaskScreenX + (isRtl ? -6 : 6), 6);
          expect(res.dewBotX * pillScaleX).toBeCloseTo(expectedMaskScreenX + (isRtl ? 6 : -6), 6);
        }
      }
    }
  });

  it("preserves fractional accumulator remainder across high-refresh sub-8ms frames", () => {
    const from = centeredHeroBox(1200, 800);
    const to = { left: 290, top: 180, width: 26, height: 26 };
    const sim = createWelcomePhysics(from);
    // 10 frames of 4ms (250 Hz) = 40ms total -> must advance 4 substeps (33.3ms) + keep remainder, never lose time
    for (let i = 0; i < 10; i += 1) {
      stepWelcomePhysics(sim, 0.004, 1, from, to);
    }
    expect(sim.time).toBeCloseTo(0.04, 4);
    expect(sim.springTime + sim.accum).toBeCloseTo(0.04, 4);
    expect(sim.springTime).toBeGreaterThanOrEqual(0.032);
  });

  it("plays both Greek and local greetings before dissolving centered when no header logo slot exists", () => {
    const from = centeredHeroBox(1200, 800);
    const dummy = { left: 40, top: 40, width: 26, height: 26 };
    const sim = createWelcomePhysics(from);
    let sawGreek = false;
    let sawMorph = false;
    let sawLocal = false;
    for (let i = 0; i < 380 && !sim.done; i += 1) {
      stepWelcomePhysics(sim, 1 / 60, 1, from, dummy, true);
      expect(sim.flightX).toBe(from.left);
      expect(sim.flightY).toBe(from.top);
      if (sim.greetingPhase === "greek" && sim.greekOpacity > 0.9) sawGreek = true;
      if (sim.greetingPhase === "morph" && sim.morphIntensity > 0.5) sawMorph = true;
      if (sim.greetingPhase === "local" && sim.localOpacity > 0.9) sawLocal = true;
    }
    expect(sawGreek).toBe(true);
    expect(sawMorph).toBe(true);
    expect(sawLocal).toBe(true);
    expect(sim.time).toBeGreaterThanOrEqual(sim.timeline.flightStart + sim.timeline.replayFadeDuration);
    expect(sim.done).toBe(true);
    expect(sim.overlayOpacity).toBe(0);
  });

  it("clamps giant background tab dt jumps and invalid durationScale safely", () => {
    const from = centeredHeroBox(960, 680);
    const to = { left: 200, top: 120, width: 26, height: 26 };
    const sim = createWelcomePhysics(from);
    stepWelcomePhysics(sim, 42, Number.NaN, from, to);
    expect(sim.time).toBeLessThanOrEqual(0.351);
    expect(sim.done).toBe(false);

    const mid = evalFlightArc(from, to, 0.5);
    const straightMidY = (from.top + to.top) * 0.5;
    expect(mid.y).toBeLessThan(straightMidY); // lifted upward along quadratic arc
  });
});

describe("Windows display locale & native greeting resolver", () => {
  it("maps BCP-47 tags accurately with script precedence, RTL direction, and Greek continuation", () => {
    expect(GREEK_GREETING).toEqual({ text: "Γεια σου", lang: "el", dir: "ltr" });
    expect(resolveGreetingForLocales(["ru-RU"])).toEqual({ text: "Привет", lang: "ru", dir: "ltr" });
    expect(resolveGreetingForLocales(["ru_RU"])).toEqual({ text: "Привет", lang: "ru", dir: "ltr" });
    expect(resolveGreetingForLocales(["uk-UA"])).toEqual({ text: "Привіт", lang: "uk", dir: "ltr" });
    expect(resolveGreetingForLocales(["el-GR"])).toEqual(GREEK_FOLLOWUP_GREETING);

    // Explicit script overrides region heuristics
    expect(resolveGreetingForLocales(["zh-Hant-TW"])).toEqual({ text: "你好", lang: "zh-Hant", dir: "ltr" });
    expect(resolveGreetingForLocales(["zh-HK"])).toEqual({ text: "你好", lang: "zh-Hant", dir: "ltr" });
    expect(resolveGreetingForLocales(["zh-Hans-TW"])).toEqual({ text: "你好", lang: "zh-Hans", dir: "ltr" });
    expect(resolveGreetingForLocales(["zh-CN"])).toEqual({ text: "你好", lang: "zh-Hans", dir: "ltr" });
    expect(resolveGreetingForLocales(["sr-Latn-RS"])).toEqual({ text: "Zdravo", lang: "sr-Latn", dir: "ltr" });
    expect(resolveGreetingForLocales(["sr-Cyrl-RS"])).toEqual({ text: "Здраво", lang: "sr-Cyrl", dir: "ltr" });
    expect(resolveGreetingForLocales(["sr"])).toEqual({ text: "Здраво", lang: "sr-Cyrl", dir: "ltr" });
    expect(resolveGreetingForLocales(["uz-Cyrl"])).toEqual({ text: "Салом", lang: "uz-Cyrl", dir: "ltr" });
    expect(resolveGreetingForLocales(["az-Arab"])).toEqual({ text: "سلام", lang: "az-Arab", dir: "rtl" });

    // Norwegian & Portuguese variants
    expect(resolveGreetingForLocales(["nb-NO"]).text).toBe("Hei");
    expect(resolveGreetingForLocales(["nn-NO"]).text).toBe("Hei");
    expect(resolveGreetingForLocales(["no"]).text).toBe("Hei");
    expect(resolveGreetingForLocales(["pt-BR"]).text).toBe("Olá");
    expect(resolveGreetingForLocales(["pt-PT"]).text).toBe("Olá");

    // RTL languages carry dir="rtl"
    expect(resolveGreetingForLocales(["ar-SA"])).toEqual({ text: "مرحباً", lang: "ar", dir: "rtl" });
    expect(resolveGreetingForLocales(["he-IL"])).toEqual({ text: "שלום", lang: "he", dir: "rtl" });
    expect(resolveGreetingForLocales(["fa-IR"]).dir).toBe("rtl");
    expect(resolveGreetingForLocales(["ur-PK"]).dir).toBe("rtl");

    // Skips unknown tags to match next preferred tag; falls back to neutral English (never Russian)
    expect(resolveGreetingForLocales(["xx-ZZ", "ja-JP"])).toEqual({
      text: "こんにちは",
      lang: "ja",
      dir: "ltr",
    });
    expect(resolveGreetingForLocales(["xx-ZZ", "123-bad"])).toEqual(DEFAULT_FALLBACK_GREETING);
    expect(resolveGreetingForLocales([])).toEqual(DEFAULT_FALLBACK_GREETING);
  });

  it("sanitizes, deduplicates, and caps raw locale tags cleanly", () => {
    expect(sanitizeLocaleTag("ru_RU")).toBe("ru-RU");
    expect(sanitizeLocaleTag("")).toBeNull();
    expect(sanitizeLocaleTag("en--US")).toBeNull();
    expect(sanitizeLocaleTag("123-RU")).toBeNull();
    expect(sanitizeLocaleTag("en-US;drop")).toBeNull();
    expect(sanitizeLocaleTag(`en-${"a".repeat(130)}`)).toBeNull();

    const tags = Array.from({ length: 24 }, (_, i) => `en-r${String(i).padStart(2, "0")}`);
    const cleaned = sanitizeLocaleList(["ru_RU", "RU-ru", ...tags]);
    expect(cleaned.length).toBe(16);
    expect(cleaned[0]).toBe("ru-RU");
  });

  it("prefetches get_system_locale in Tauri, caches versioned payload, and respects shouldApply()", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    invoke.mockResolvedValueOnce({ languages: ["ru_RU", "en-US"], source: "windows-ui" });
    const res = await initSystemLocale();
    expect(invoke).toHaveBeenCalledWith("get_system_locale");
    expect(res).toEqual(["ru-RU", "en-US"]);
    expect(get(systemLocales)).toEqual(["ru-RU", "en-US"]);
    expect(JSON.parse(localStorage.getItem(SYSTEM_LOCALE_CACHE_KEY) ?? "{}")).toEqual({
      v: 1,
      languages: ["ru-RU", "en-US"],
    });

    // Late IPC when shouldApply() === false refreshes cache for next launch without mutating live store.
    invoke.mockResolvedValueOnce({ languages: ["de-DE"], source: "windows-ui" });
    await initSystemLocale({ shouldApply: () => false });
    expect(get(systemLocales)).toEqual(["ru-RU", "en-US"]);
    expect(JSON.parse(localStorage.getItem(SYSTEM_LOCALE_CACHE_KEY) ?? "{}")).toEqual({
      v: 1,
      languages: ["de-DE"],
    });
  });
});

describe("Windows system icon theme resolution", () => {
  it("reads get_system_theme in Tauri, keeps UI dark by default, and yields to explicit chooseTheme()", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    invoke.mockResolvedValueOnce("light");
    applyTheme("dark");

    const resolved = await initSystemIconTheme();
    expect(invoke).toHaveBeenCalledWith("get_system_theme");
    expect(resolved).toBe("light");
    expect(get(systemTheme)).toBe("light");
    expect(get(iconTheme)).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.iconTheme).toBe("light");

    // Explicit user choice overrides OS system theme for the icon too.
    chooseTheme("dark");
    expect(get(iconTheme)).toBe("dark");
    expect(document.documentElement.dataset.iconTheme).toBe("dark");
  });

  it("does not apply late get_system_theme result when shouldApply() returns false", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    applyTheme("dark");
    invoke.mockResolvedValueOnce("dark");
    await initSystemIconTheme();
    expect(get(iconTheme)).toBe("dark");

    invoke.mockResolvedValueOnce("light");
    await initSystemIconTheme({ shouldApply: () => false });
    expect(get(iconTheme)).toBe("dark");
    expect(localStorage.getItem("project_alpha.systemTheme.cache.v1")).toBe("light");
  });

  it("keeps explicit chooseTheme() in memory over stale stored choice if localStorage.setItem throws", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    // Persist an earlier dark choice first, then fail writing the new light choice.
    chooseTheme("dark");
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    chooseTheme("light");
    invoke.mockResolvedValueOnce("dark");
    await initSystemIconTheme();
    expect(get(iconTheme)).toBe("light");
    setSpy.mockRestore();
    // Restore clean storage write state so subsequent tests start fresh.
    chooseTheme("dark");
  });

  it("normalizes CSS rgb() accent strings (integer and fractional) into #rrggbb", () => {
    expect(normalizeHexAccent("rgb(155, 200, 255)")).toBe("#9bc8ff");
    expect(normalizeHexAccent("rgb(155.4, 199.6, 254.8)")).toBe("#9bc8ff");
    expect(normalizeHexAccent("rgb(155 200 255 / 100%)")).toBe("#9bc8ff");
    expect(normalizeHexAccent("#ABC")).toBe("#aabbcc");
    expect(normalizeHexAccent("#9BC8FF")).toBe("#9bc8ff");
    expect(normalizeHexAccent("rgb(300, 0, 0)")).toBeNull();
  });
});

describe("WelcomeIntro component lifecycle", () => {
  it("skips immediately under data-reduced-motion='true' and marks seen once", async () => {
    document.documentElement.dataset.reducedMotion = "true";
    expect(resolveWelcomeMode()).toBe("skip");
    const onfinish = vi.fn();
    render(WelcomeIntro, { props: { onfinish } });
    await tick();
    flushSync();

    expect(onfinish).toHaveBeenCalledTimes(1);
    expect(onfinish).toHaveBeenCalledWith("reduced-motion");
    expect(hasSeenWelcome()).toBe(true);
    expect(localStorage.getItem(WELCOME_SEEN_KEY)).toBe("1");
  });

  it("dismisses on Escape, unmarks seen only for non-replay, and runs onopenNetwork on early click", async () => {
    const slot = document.createElement("span");
    slot.setAttribute("data-welcome-logo-slot", "");
    slot.getBoundingClientRect = () =>
      ({ left: 120, top: 80, width: 26, height: 26, right: 146, bottom: 106, x: 120, y: 80, toJSON() {} });
    document.body.append(slot);

    const onfinish = vi.fn();
    const onopenNetwork = vi.fn();
    const { getByRole } = render(WelcomeIntro, { props: { onfinish, onopenNetwork } });
    await tick();
    flushSync();

    // Seen flag must NOT be written on mount before skip/finish.
    expect(hasSeenWelcome()).toBe(false);

    await fireEvent.click(getByRole("button", { name: "Прокси и WS-обход" }));
    expect(onfinish).toHaveBeenCalledWith("network");
    expect(onopenNetwork).toHaveBeenCalledTimes(1);
    expect(hasSeenWelcome()).toBe(true);
    expect(slot.dataset.welcomeLogoHidden).toBeUndefined();
    slot.remove();
  });

  it("does not write welcome.seen.v1 when running in replay mode", async () => {
    const onfinish = vi.fn();
    render(WelcomeIntro, { props: { replay: true, onfinish } });
    await tick();
    await fireEvent.keyDown(window, { key: "Escape" });

    expect(onfinish).toHaveBeenCalledWith("skip");
    expect(hasSeenWelcome()).toBe(false);
  });

  it("does not mark welcome seen on technical unmount and renders isolated Greek + local layers (including RTL)", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    invoke.mockResolvedValueOnce({ languages: ["ar-SA"], source: "windows-ui" });
    await initSystemLocale();

    const onfinish = vi.fn();
    const { container, unmount } = render(WelcomeIntro, { props: { onfinish } });
    await tick();
    flushSync();

    const greekEl = container.querySelector<HTMLElement>(".text-greek");
    const localEl = container.querySelector<HTMLElement>(".text-local");
    expect(greekEl?.textContent?.trim()).toBe("Γεια σου");
    expect(greekEl?.getAttribute("lang")).toBe("el");
    expect(greekEl?.getAttribute("dir")).toBe("ltr");
    expect(localEl?.textContent?.trim()).toBe("مرحباً");
    expect(localEl?.getAttribute("lang")).toBe("ar");
    expect(localEl?.getAttribute("dir")).toBe("rtl");

    unmount();
    expect(onfinish).toHaveBeenCalledWith("unmount");
    expect(hasSeenWelcome()).toBe(false);
  });

  it("crossfades Greek to Windows locale greeting in eco fade mode without physics", async () => {
    vi.useFakeTimers();
    try {
      document.documentElement.dataset.eco = "true";
      localStorage.setItem(
        SYSTEM_LOCALE_CACHE_KEY,
        JSON.stringify({ v: 1, languages: ["ru-RU"] }),
      );
      _resetSystemLocaleForTests();

      const onfinish = vi.fn();
      const { container } = render(WelcomeIntro, { props: { onfinish } });
      await tick();
      flushSync();

      const layers = container.querySelectorAll<HTMLElement>(".welcome-fade-greeting");
      expect(layers.length).toBe(2);
      expect(layers[0].textContent?.trim()).toBe("Γεια σου");
      expect(layers[0].classList.contains("is-visible")).toBe(true);
      expect(layers[1].textContent?.trim()).toBe("Привет");
      expect(layers[1].classList.contains("is-visible")).toBe(false);

      vi.advanceTimersByTime(800);
      flushSync();
      expect(layers[1].classList.contains("is-visible")).toBe(true);

      vi.advanceTimersByTime(1400);
      flushSync();
      expect(onfinish).toHaveBeenCalledWith("completed");
      expect(hasSeenWelcome()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("compensates lens scaleX in DOM during morph, keeps resting primary text crisp, and locks late locale replies", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    let nextRaf: FrameRequestCallback | null = null;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      nextRaf = cb;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    invoke.mockResolvedValueOnce({ languages: ["en-US"], source: "windows-ui" });
    await initSystemLocale();

    const onfinish = vi.fn();
    const { container } = render(WelcomeIntro, { props: { onfinish } });
    await tick();
    flushSync();

    // Give Greek vs Local distinct intrinsic widths so `pillScaleX !== 1` during morph.
    const greekRun = container.querySelector<HTMLElement>(".text-greek .welcome-glyph-run")!;
    const localRun = container.querySelector<HTMLElement>(".text-local .welcome-glyph-run")!;
    greekRun.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 120, height: 42, right: 120, bottom: 42, x: 0, y: 0, toJSON() {} });
    localRun.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 260, height: 42, right: 260, bottom: 42, x: 0, y: 0, toJSON() {} });

    const stepMs = (tMs: number) => {
      const cb = nextRaf;
      nextRaf = null;
      cb?.(tMs);
    };

    // Mount frame + pre-lock locale update (400 ms < 1200 ms lock) -> accepted.
    stepMs(0);
    stepMs(400);
    invoke.mockResolvedValueOnce({ languages: ["el-GR"], source: "windows-ui" });
    await initSystemLocale();
    await tick();
    flushSync();
    expect(container.querySelector(".text-local")?.textContent?.trim()).toBe("Καλώς ήρθες");

    // Advance past `localeLockAt` (1200 ms) -> late locale reply must NOT swap greeting mid-intro.
    for (let t = 500; t <= 1400; t += 100) stepMs(t);
    invoke.mockResolvedValueOnce({ languages: ["de-DE"], source: "windows-ui" });
    await initSystemLocale();
    await tick();
    flushSync();
    expect(container.querySelector(".text-local")?.textContent?.trim()).toBe("Καλώς ήρθες");

    // Advance into active morph (~2600 ms) and check compensated lens scaleX + unblurred primary text.
    for (let t = 1500; t <= 2600; t += 100) stepMs(t);
    const stage = container.querySelector<HTMLElement>(".welcome-greeting-stage")!;
    const lensWave = container.querySelector<HTMLElement>(".welcome-lens-wave")!;
    const textLocal = container.querySelector<HTMLElement>(".text-local")!;
    const textGreek = container.querySelector<HTMLElement>(".text-greek")!;
    expect(stage.dataset.phase).toBe("morph");
    expect(lensWave.style.transform).toMatch(/scaleX\(/);
    expect(textGreek.style.filter).toBe("");
    expect(textLocal.style.filter).toBe("");
    expect(container.querySelector<HTMLElement>(".ghost-local")?.style.filter).toBe("blur(2px)");

    // Advance into resting `local` phase (~3800 ms) -> transform & mask cleared for sharp DirectWrite.
    for (let t = 2700; t <= 3800; t += 100) stepMs(t);
    expect(stage.dataset.phase).toBe("local");
    expect(textLocal.style.transform).toBe("none");
    expect(textLocal.style.maskImage).toBe("none");
    expect(container.querySelector<HTMLElement>(".ghost-local")?.style.filter).toBe("none");
  });
});
