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
  trimGlassCaches: vi.fn(),
}));

vi.mock("../spring", () => ({
  pauseAllSprings: vi.fn(),
}));

describe("perfEco coordinator", () => {
  afterEach(() => {
    tauriListeners.clear();
    unlistenSpy.mockClear();
    delete document.documentElement.dataset.eco;
    delete document.documentElement.dataset.bgIdle;
    delete document.documentElement.dataset.hq;
    delete document.documentElement.dataset.touchGlow;
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("toggles eco on page visibility and Tauri project_alpha:eco, evicting glass and pausing springs", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const optics = await import("../optics");
    const spring = await import("../spring");
    const { initPerfEco } = await import("../perfEco.svelte");

    const stop = initPerfEco();
    await vi.waitFor(() => expect(tauriListeners.has("project_alpha:eco")).toBe(true));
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

    // Minimize via Tauri project_alpha:eco event
    tauriListeners.get("project_alpha:eco")?.({ payload: true });
    expect(document.documentElement.dataset.eco).toBe("true");

    tauriListeners.get("project_alpha:eco")?.({ payload: false });
    expect(document.documentElement.dataset.eco).toBe("false");

    // Plain window blur (quick Alt+Tab) must NOT thrash visible glass caches.
    window.dispatchEvent(new Event("blur"));
    expect(optics.trimGlassCaches).not.toHaveBeenCalled();

    stop();
    expect(unlistenSpy).toHaveBeenCalledTimes(2);
  });

  it("toggles project_alpha:bg-idle independently, pausing springs without evicting visible glass", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const optics = await import("../optics");
    const spring = await import("../spring");
    vi.mocked(optics.evictAllGlass).mockClear();
    vi.mocked(optics.refreshAllGlass).mockClear();
    vi.mocked(spring.pauseAllSprings).mockClear();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const { initPerfEco } = await import("../perfEco.svelte");
    const stop = initPerfEco();
    await vi.waitFor(() => {
      expect(tauriListeners.has("project_alpha:eco")).toBe(true);
      expect(tauriListeners.has("project_alpha:bg-idle")).toBe(true);
    });

    // Unfocused visible window (bg-idle) pauses springs but keeps glass optics warm so Alt+Tab never flickers.
    tauriListeners.get("project_alpha:bg-idle")?.({ payload: true });
    expect(document.documentElement.dataset.eco).toBe("false");
    expect(document.documentElement.dataset.bgIdle).toBe("true");
    expect(optics.evictAllGlass).not.toHaveBeenCalled();
    expect(spring.pauseAllSprings).toHaveBeenCalledTimes(1);
    expect(optics.refreshAllGlass).not.toHaveBeenCalled();

    // Actually minimizing (eco) evicts glass once.
    tauriListeners.get("project_alpha:eco")?.({ payload: true });
    expect(document.documentElement.dataset.eco).toBe("true");
    expect(document.documentElement.dataset.bgIdle).toBe("true");
    expect(optics.evictAllGlass).toHaveBeenCalledTimes(1);
    expect(optics.refreshAllGlass).not.toHaveBeenCalled();

    // Clearing bg-idle while still minimized (eco) must NOT refresh yet.
    tauriListeners.get("project_alpha:bg-idle")?.({ payload: false });
    expect(document.documentElement.dataset.eco).toBe("true");
    expect(document.documentElement.dataset.bgIdle).toBe("false");
    expect(optics.refreshAllGlass).not.toHaveBeenCalled();

    // Leaving eco restores glass once.
    tauriListeners.get("project_alpha:eco")?.({ payload: false });
    expect(document.documentElement.dataset.eco).toBe("false");
    expect(document.documentElement.dataset.bgIdle).toBe("false");
    expect(optics.refreshAllGlass).toHaveBeenCalledTimes(1);

    stop();
    expect(unlistenSpy).toHaveBeenCalledTimes(2);
  });

  it("does not track pointer position or add a flash to glass controls", async () => {
    const { initPerfEco } = await import("../perfEco.svelte");
    const stop = initPerfEco();
    const root = document.documentElement;
    root.dataset.touchGlow = "true";
    root.dataset.hq = "true";
    const button = document.createElement("button");
    button.className = "glass-surface";
    button.dataset.touchGlow = "true";
    button.getBoundingClientRect = () => new DOMRect(10, 20, 120, 40);
    document.body.appendChild(button);

    vi.useFakeTimers();
    try {
      button.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 50, clientY: 36 }));
      vi.advanceTimersByTime(20);
      expect(button.style.getPropertyValue("--mx")).toBe("");

      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      expect(button.dataset.glint).toBeUndefined();
      expect(button.childElementCount).toBe(0);
    } finally {
      stop();
      button.remove();
      vi.useRealTimers();
    }
  });

  it("evicts only unreferenced (refs === 0) avatars when entering eco mode", async () => {
    const { acquireSizedAvatar, forgetMediaUrls } = await import("../../ipc");
    const { initPerfEco } = await import("../perfEco.svelte");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        blob: async () => new Blob(["px"], { type: "image/jpeg" }),
      })),
    );
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() })),
    );
    const realCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) =>
      tagName === "canvas"
        ? ({
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: () => {} }),
            toBlob: (done: (blob: Blob | null) => void, type: string) =>
              done(new Blob(["px"], { type })),
          } as unknown as HTMLElement)
        : realCreateElement(tagName)) as typeof document.createElement);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    flushSync();

    const held = await acquireSizedAvatar("asset://eco-held.jpg", 42, "A");
    const idle = await acquireSizedAvatar("asset://eco-idle.jpg", 42, "A");
    idle.release();

    vi.mocked(URL.revokeObjectURL).mockClear();
    const stop = initPerfEco();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    flushSync();

    expect(URL.revokeObjectURL).toHaveBeenCalledWith(idle.url);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(held.url);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    flushSync();

    held.release();
    stop();
    forgetMediaUrls();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
});
