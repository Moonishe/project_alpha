import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";

const tauriListeners = new Map<string, (event: { payload: unknown }) => void>();
const unlistenSpy = vi.fn();

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    tauriListeners.set(eventName, handler);
    return () => {
      tauriListeners.delete(eventName);
      unlistenSpy();
    };
  }),
}));

vi.mock("../optics", () => ({
  evictAllGlass: vi.fn(),
  refreshAllGlass: vi.fn(),
}));

vi.mock("../spring", () => ({
  pauseAllSprings: vi.fn(),
}));

describe("perfEco coordinator", () => {
  afterEach(() => {
    tauriListeners.clear();
    unlistenSpy.mockClear();
    delete document.documentElement.dataset.eco;
    delete document.documentElement.dataset.hq;
    delete document.documentElement.dataset.touchGlow;
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("toggles eco on page visibility and Tauri oxigram:eco, evicting glass and pausing springs", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const optics = await import("../optics");
    const spring = await import("../spring");
    const { initPerfEco } = await import("../perfEco.svelte");

    const stop = initPerfEco();
    await vi.waitFor(() => expect(tauriListeners.has("oxigram:eco")).toBe(true));
    expect(document.documentElement.dataset.eco).toBe("false");

    // Hide page via visibilitychange
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    flushSync();

    expect(document.documentElement.dataset.eco).toBe("true");
    expect(optics.evictAllGlass).toHaveBeenCalled();
    expect(spring.pauseAllSprings).toHaveBeenCalled();

    // Restore visibility
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    flushSync();
    expect(document.documentElement.dataset.eco).toBe("false");
    expect(optics.refreshAllGlass).toHaveBeenCalled();

    // Minimize via Tauri oxigram:eco event
    tauriListeners.get("oxigram:eco")?.({ payload: true });
    expect(document.documentElement.dataset.eco).toBe("true");

    tauriListeners.get("oxigram:eco")?.({ payload: false });
    expect(document.documentElement.dataset.eco).toBe("false");

    stop();
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });

  it("throttles delegated pointermove to rAF for [data-touch-glow='true'] and pauses during scroll + 120ms debounce", async () => {
    vi.useFakeTimers();
    const { initPerfEco, setScrolling } = await import("../perfEco.svelte");
    const stop = initPerfEco();

    const glowEl = document.createElement("div");
    glowEl.setAttribute("data-touch-glow", "true");
    glowEl.getBoundingClientRect = () =>
      ({ left: 20, top: 10, width: 100, height: 40, right: 120, bottom: 50, x: 20, y: 10, toJSON() {} });
    document.body.appendChild(glowEl);

    glowEl.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 65, clientY: 28 }));
    vi.advanceTimersByTime(16);
    expect(glowEl.style.getPropertyValue("--mx")).toBe("45px");
    expect(glowEl.style.getPropertyValue("--my")).toBe("18px");

    // Suppresses updates while scrolling and for 120ms after setScrolling(false)
    setScrolling(true);
    glowEl.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 90, clientY: 30 }));
    vi.advanceTimersByTime(20);
    expect(glowEl.style.getPropertyValue("--mx")).toBe("45px");

    setScrolling(false);
    vi.advanceTimersByTime(100);
    glowEl.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 90, clientY: 30 }));
    vi.advanceTimersByTime(16);
    expect(glowEl.style.getPropertyValue("--mx")).toBe("45px");

    // After 120ms cooldown expires, pointer tracking resumes
    vi.advanceTimersByTime(30);
    glowEl.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 90, clientY: 30 }));
    vi.advanceTimersByTime(20);
    expect(glowEl.style.getPropertyValue("--mx")).toBe("70px");
    expect(glowEl.style.getPropertyValue("--my")).toBe("20px");

    stop();
  });

  it("spawns and cleans up clipped click ripples on .glass-surface buttons when touchGlow is enabled", async () => {
    vi.useFakeTimers();
    const { initPerfEco } = await import("../perfEco.svelte");
    document.documentElement.dataset.touchGlow = "true";
    document.documentElement.dataset.hq = "true";
    const stop = initPerfEco();

    const btn = document.createElement("button");
    btn.className = "glass-surface";
    btn.getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 120, height: 40, right: 130, bottom: 60, x: 10, y: 20, toJSON() {} });
    document.body.appendChild(btn);

    btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse", clientX: 50, clientY: 36 }));
    const wave = btn.querySelector<HTMLElement>(".ox-glass-ripple-host .ox-glass-ripple");
    expect(wave).not.toBeNull();
    expect(wave?.style.left).toBe("40px");
    expect(wave?.style.top).toBe("16px");

    vi.advanceTimersByTime(550);
    expect(btn.querySelector(".ox-glass-ripple-host")).toBeNull();

    // Suppressed when touchGlow is off
    document.documentElement.dataset.touchGlow = "false";
    btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse", clientX: 50, clientY: 36 }));
    expect(btn.querySelector(".ox-glass-ripple-host")).toBeNull();

    stop();
    btn.remove();
    vi.useRealTimers();
  });

  it("tracks cursor --mx/--my rim coordinates on .folders-wrap without spawning a container ripple", async () => {
    vi.useFakeTimers();
    const { initPerfEco } = await import("../perfEco.svelte");
    document.documentElement.dataset.touchGlow = "true";
    document.documentElement.dataset.hq = "true";
    const stop = initPerfEco();

    const wrap = document.createElement("div");
    wrap.className = "folders-wrap top";
    wrap.getBoundingClientRect = () =>
      ({ left: 10, top: 8, width: 200, height: 38, right: 210, bottom: 46, x: 10, y: 8, toJSON() {} });
    const tab = document.createElement("button");
    tab.className = "tab";
    wrap.appendChild(tab);
    document.body.appendChild(wrap);

    tab.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 75, clientY: 24 }));
    vi.advanceTimersByTime(16);
    expect(wrap.style.getPropertyValue("--mx")).toBe("65px");
    expect(wrap.style.getPropertyValue("--my")).toBe("16px");

    tab.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse", clientX: 75, clientY: 24 }));
    expect(wrap.querySelector(".ox-glass-ripple-host")).toBeNull();

    stop();
    wrap.remove();
    vi.useRealTimers();
  });
});
