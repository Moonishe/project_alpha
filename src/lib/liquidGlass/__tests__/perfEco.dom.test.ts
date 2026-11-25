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
});
