import { afterEach, describe, expect, it, vi } from "vitest";
import { acquirePanelPlayerPool, PanelFrameCache, PanelPlayerPool, PANEL_IDLE_MS, releasePanelPlayerPool } from "./panelPlayerPool.svelte";
import { getMotionPolicySubscriberCount, notifyMotionPolicyChange } from "./liquidGlass/motionPolicy";

const bitmap = (width = 64) => ({ width, height: width, close: vi.fn() }) as unknown as ImageBitmap;
const element = () => new EventTarget() as HTMLElement;

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("PanelFrameCache", () => {
  it("keeps account caches separate and rejects invalid slots", () => {
    for (const slot of ["", " ", "../a", "a/b", "a\\b"]) expect(() => new PanelFrameCache(slot)).toThrow();
    const a = new PanelFrameCache("a"), b = new PanelFrameCache("b");
    a.setBitmap("same", bitmap());
    expect(a.get("same")).toBeDefined();
    expect(b.get("same")).toBeUndefined();
    a.clear(); b.clear();
  });

  it("touches LRU entries and closes evicted, replaced and cleared bitmaps", () => {
    const cache = new PanelFrameCache("a", { maxEntries: 2 });
    const a = bitmap(), b = bitmap(), c = bitmap(), replacement = bitmap();
    cache.setBitmap("a", a); cache.setBitmap("b", b); cache.get("a"); cache.setBitmap("c", c);
    expect(b.close).toHaveBeenCalledOnce();
    expect(cache.get("b")).toBeUndefined();
    cache.setBitmap("a", replacement);
    expect(a.close).toHaveBeenCalledOnce();
    cache.clear(); cache.clear();
    expect(c.close).toHaveBeenCalledOnce();
    expect(replacement.close).toHaveBeenCalledOnce();
    expect(cache.stats.bytes).toBe(0);
  });

  it("enforces decoded byte budgets and only accepts 64 or 96 pixel frames", () => {
    const cache = new PanelFrameCache("a", { maxBytes: 64 * 64 * 4 });
    const large = bitmap(96), invalid = bitmap(80), a = bitmap(), b = bitmap();
    expect(cache.setBitmap("large", large)).toBe(false);
    expect(cache.setBitmap("invalid", invalid)).toBe(false);
    cache.setBitmap("a", a); cache.setBitmap("b", b);
    expect(large.close).toHaveBeenCalledOnce();
    expect(invalid.close).toHaveBeenCalledOnce();
    expect(a.close).toHaveBeenCalledOnce();
    expect(cache.stats).toMatchObject({ entries: 1, bytes: 16_384 });
    cache.clear();
  });

  it("revokes owned WebP URLs on eviction and clear", () => {
    const createObjectURL = vi.fn().mockReturnValueOnce("blob:a").mockReturnValueOnce("blob:b");
    const revokeObjectURL = vi.fn();
    vi.spyOn(URL, "createObjectURL").mockImplementation(createObjectURL);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeObjectURL);
    const cache = new PanelFrameCache("a", { maxEntries: 1 });
    expect(cache.setBlob("invalid", new Blob(["a"], { type: "image/png" }))).toBeUndefined();
    expect(cache.setBlob("a", new Blob(["a"], { type: "image/webp" }))).toBe("blob:a");
    cache.setBlob("b", new Blob(["b"], { type: "image/webp" }));
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:a");
    cache.clear();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:b");
    vi.restoreAllMocks();
  });

  it("captures a compact WebP first frame from a decoded source", async () => {
    const drawImage = vi.fn();
    const blob = new Blob(["frame"], { type: "image/webp" });
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage }),
      toBlob: (callback: BlobCallback) => callback(blob),
    } as unknown as HTMLCanvasElement;
    vi.stubGlobal("document", { createElement: vi.fn(() => canvas) });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:frame");
    const source = { width: 120, height: 60 } as HTMLCanvasElement;
    const cache = new PanelFrameCache("a");
    const frame = await cache.capture("animated", source, 96);
    expect(drawImage).toHaveBeenCalledWith(source, 0, 24, 96, 48);
    expect(frame).toMatchObject({ kind: "url", url: "blob:frame", size: 96 });
    expect(cache.get("animated", 96)).toBe(frame);
    cache.clear();
    vi.restoreAllMocks();
  });

  it("does not let an older slow capture replace a newer frame for the same key", async () => {
    const callbacks: BlobCallback[] = [];
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: vi.fn() }),
      toBlob: (callback: BlobCallback) => callbacks.push(callback),
    } as unknown as HTMLCanvasElement;
    vi.stubGlobal("document", { createElement: vi.fn(() => canvas) });
    const createObjectURL = vi.fn()
      .mockReturnValueOnce("blob:new")
      .mockReturnValueOnce("blob:old");
    vi.spyOn(URL, "createObjectURL").mockImplementation(createObjectURL);
    const cache = new PanelFrameCache("a");
    const source = { width: 120, height: 60 } as HTMLCanvasElement;
    const oldCapture = cache.capture("animated", source, 96);
    const newCapture = cache.capture("animated", source, 96);

    callbacks[1](new Blob(["new"], { type: "image/webp" }));
    expect(await newCapture).toMatchObject({ kind: "url", url: "blob:new" });
    callbacks[0](new Blob(["old"], { type: "image/webp" }));
    expect(await oldCapture).toBeUndefined();
    expect(cache.get("animated", 96)).toMatchObject({ url: "blob:new" });
    cache.clear();
  });

  it("does not retain capture versions for frames evicted from the bounded cache", async () => {
    let nextBlob = 0;
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: vi.fn() }),
      toBlob: (callback: BlobCallback) => callback(new Blob([String(nextBlob++)], { type: "image/webp" })),
    } as unknown as HTMLCanvasElement;
    vi.stubGlobal("document", { createElement: vi.fn(() => canvas) });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:frame");
    const cache = new PanelFrameCache("a", { maxEntries: 1 });
    const source = { width: 64, height: 64 } as HTMLCanvasElement;
    for (let index = 0; index < 40; index++) await cache.capture(`animated-${index}`, source);
    expect(cache.stats.entries).toBe(1);
    expect((cache as unknown as { captureVersions: Map<string, number> }).captureVersions.size).toBe(1);
    cache.clear();
  });
});

describe("PanelPlayerPool", () => {
  it("never exceeds six leases, prioritizes hover then top, and aborts before replacements", () => {
    const pool = new PanelPlayerPool("a", { maxActive: 100 });
    let active = 0, peak = 0;
    for (let index = 0; index < 8; index++) {
      pool.register(String(index), element(), { start: (signal) => {
        active++; peak = Math.max(peak, active);
        signal.addEventListener("abort", () => active--, { once: true });
      } });
      pool.setVisible(String(index), true, index * 10);
    }
    expect(pool.activeIds).toEqual(["0", "1", "2", "3", "4", "5"]);
    pool.setHovered("7", true);
    expect(pool.activeIds).toEqual(["0", "1", "2", "3", "4", "7"]);
    pool.setVisible("0", false);
    expect(pool.activeIds).toEqual(["1", "2", "3", "4", "5", "7"]);
    expect(peak).toBe(6);
    pool.dispose();
    expect(active).toBe(0);
  });

  it("releases a failed decoder start without retaining an active slot", () => {
    const onError = vi.fn(), pool = new PanelPlayerPool("a", { onError });
    pool.register("a", element(), { start: () => { throw new Error("decoder failed"); } });
    pool.setVisible("a", true);
    expect(onError).toHaveBeenCalledOnce();
    expect(pool.activeIds).toEqual([]);
    pool.dispose();
  });

  it("stops for shared reduced-motion and hidden policy, unsubscribing on dispose", () => {
    const baseline = getMotionPolicySubscriberCount();
    const document = { documentElement: { dataset: {} as Record<string, string> }, visibilityState: "visible" };
    vi.stubGlobal("document", document);
    const pool = new PanelPlayerPool("a");
    pool.register("a", element(), { start: vi.fn() }); pool.setVisible("a", true);
    expect(pool.activeIds).toEqual(["a"]);
    document.documentElement.dataset.reducedMotion = "true"; notifyMotionPolicyChange();
    expect(pool.activeIds).toEqual([]);
    document.documentElement.dataset.reducedMotion = "false"; document.visibilityState = "hidden"; notifyMotionPolicyChange();
    expect(pool.activeIds).toEqual([]);
    document.visibilityState = "visible"; notifyMotionPolicyChange();
    expect(pool.activeIds).toEqual(["a"]);
    pool.dispose();
    expect(getMotionPolicySubscriberCount()).toBe(baseline);
  });

  it("observes with a 40px margin and cleans observer and event ownership", () => {
    let report: IntersectionObserverCallback = () => {};
    const observe = vi.fn(), unobserve = vi.fn(), disconnect = vi.fn();
    const observer = vi.fn(function(callback: IntersectionObserverCallback, options: IntersectionObserverInit) {
      report = callback;
      expect(options.rootMargin).toBe("40px");
      return { observe, unobserve, disconnect };
    });
    vi.stubGlobal("IntersectionObserver", observer);
    const pool = new PanelPlayerPool("a"), tile = element(), start = vi.fn();
    const unregister = pool.register("a", tile, { start });
    const rect: DOMRectReadOnly = {
      x: 0, y: 4, width: 32, height: 32, top: 4, right: 32, bottom: 36, left: 0,
      toJSON: () => ({}),
    };
    const entry: IntersectionObserverEntry = {
      target: tile,
      isIntersecting: true,
      intersectionRatio: 1,
      boundingClientRect: rect,
      intersectionRect: rect,
      rootBounds: null,
      time: 0,
    };
    report([entry], {} as IntersectionObserver);
    expect(start).toHaveBeenCalledOnce();
    unregister(); unregister();
    expect(unobserve).toHaveBeenCalledOnce();
    expect(pool.activeIds).toEqual([]);
    pool.dispose();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("closes immediately and frees frames only after 15 idle seconds; reopen cancels cleanup", () => {
    vi.useFakeTimers();
    const onIdle = vi.fn(), pool = new PanelPlayerPool("a", { onIdle }), frame = bitmap();
    pool.register("a", element(), { start: vi.fn() }); pool.setVisible("a", true);
    pool.frames.setBitmap("a", frame);
    pool.close();
    expect(pool.activeIds).toEqual([]);
    vi.advanceTimersByTime(PANEL_IDLE_MS - 1);
    expect(frame.close).not.toHaveBeenCalled();
    pool.open(); vi.advanceTimersByTime(1);
    expect(onIdle).not.toHaveBeenCalled();
    pool.close(); vi.advanceTimersByTime(PANEL_IDLE_MS);
    expect(frame.close).toHaveBeenCalledOnce();
    expect(onIdle).toHaveBeenCalledOnce();
    expect(pool.frames.stats.entries).toBe(0);
    pool.dispose();
  });

  it("shares slot frames across a quick reopen, then disposes the idle pool", () => {
    vi.useFakeTimers();
    const first = acquirePanelPlayerPool("pool-retention-test"), frame = bitmap();
    first.frames.setBitmap("thumb", frame);
    releasePanelPlayerPool(first);
    vi.advanceTimersByTime(PANEL_IDLE_MS - 1);
    const reopened = acquirePanelPlayerPool("pool-retention-test");
    expect(reopened).toBe(first);
    expect(reopened.frames.get("thumb")).toBeDefined();
    releasePanelPlayerPool(reopened);
    vi.advanceTimersByTime(PANEL_IDLE_MS);
    expect(frame.close).toHaveBeenCalledOnce();
    expect(acquirePanelPlayerPool("pool-retention-test")).not.toBe(first);
  });
});
