import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { policy, listeners } = vi.hoisted(() => ({
  ...(() => {
    const initial = {
      reducedMotion: false,
      eco: false,
      bgIdle: false,
      hidden: false,
      restricted: false,
      hq: true,
      touchShine: false,
      pressStyle: undefined as string | undefined,
      animSpeed: undefined as string | undefined,
    };
    return {
      policy: { value: initial },
      listeners: new Set<(value: typeof initial) => void>(),
    };
  })(),
}));

vi.mock("../liquidGlass/motionPolicy", () => ({
  getMotionPolicySnapshot: () => policy.value,
  subscribeMotionPolicy: (listener: (value: typeof policy.value) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}));

let { getSpoilerTickerStats, registerSpoilerCanvas, SPOILER_FPS } = await import("../spoilerTicker");

const clearRect = vi.fn();
const beginPath = vi.fn();
const arc = vi.fn();
const fill = vi.fn();

function canvas(width = 100, height = 40): HTMLCanvasElement {
  return {
    width: 0,
    height: 0,
    clientWidth: width,
    clientHeight: height,
    getBoundingClientRect: () => ({ width, height }),
    getContext: () => ({ clearRect, beginPath, arc, fill, set fillStyle(_value: string) {} }),
  } as unknown as HTMLCanvasElement;
}

let rafs = new Map<number, FrameRequestCallback>();
let nextRaf = 1;
let resizeCallback: ResizeObserverCallback | undefined;

function stepRaf(time: number): void {
  const pending = [...rafs.entries()];
  rafs.clear();
  for (const [, callback] of pending) callback(time);
}

function setPolicy(patch: Partial<typeof policy.value>): void {
  policy.value = { ...policy.value, ...patch };
  for (const listener of listeners) listener(policy.value);
}

describe("shared spoiler ticker", () => {
  beforeEach(async () => {
    vi.resetModules();
    listeners.clear();
    rafs = new Map();
    nextRaf = 1;
    resizeCallback = undefined;
    clearRect.mockClear();
    beginPath.mockClear();
    arc.mockClear();
    fill.mockClear();
    policy.value = {
      reducedMotion: false,
      eco: false,
      bgIdle: false,
      hidden: false,
      restricted: false,
      hq: true,
      touchShine: false,
      pressStyle: undefined,
      animSpeed: undefined,
    };
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextRaf++;
      rafs.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => rafs.delete(id));
    vi.stubGlobal("devicePixelRatio", 2);
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resizeCallback = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    ({ getSpoilerTickerStats, registerSpoilerCanvas, SPOILER_FPS } = await import("../spoilerTicker"));
  });

  afterEach(() => {
    for (const listener of listeners) listener({ ...policy.value, hidden: true });
    for (const id of [...rafs.keys()]) globalThis.cancelAnimationFrame(id);
    rafs.clear();
    vi.unstubAllGlobals();
  });

  it("shares one RAF, caps drawing to 30 fps, and caps the canvas DPR", () => {
    const first = registerSpoilerCanvas(canvas());
    const secondCanvas = canvas();
    const second = registerSpoilerCanvas(secondCanvas);
    first.setVisible(true);
    second.setVisible(true);

    expect(SPOILER_FPS).toBe(30);
    expect(rafs.size).toBe(1);
    expect(secondCanvas.width).toBe(150);
    expect(secondCanvas.height).toBe(60);

    const before = clearRect.mock.calls.length;
    stepRaf(1000);
    expect(clearRect).toHaveBeenCalledTimes(before + 2);
    const afterFrame = clearRect.mock.calls.length;
    stepRaf(1010);
    expect(clearRect).toHaveBeenCalledTimes(afterFrame);

    first.dispose();
    second.dispose();
    expect(getSpoilerTickerStats()).toEqual({ entries: 0, running: false, fps: 30 });
  });

  it("stops immediately when every overlay leaves the viewport", () => {
    const handle = registerSpoilerCanvas(canvas());
    handle.setVisible(true);
    expect(getSpoilerTickerStats().running).toBe(true);
    handle.setVisible(false);
    expect(getSpoilerTickerStats().running).toBe(false);
    expect(rafs.size).toBe(0);
    handle.dispose();
  });

  it("keeps particles static and cancels RAF under a restricted motion policy", () => {
    const handle = registerSpoilerCanvas(canvas());
    handle.setVisible(true);
    const before = clearRect.mock.calls.length;
    setPolicy({ eco: true });
    expect(getSpoilerTickerStats().running).toBe(false);
    expect(rafs.size).toBe(0);
    expect(clearRect).toHaveBeenCalledTimes(before + 1);
    handle.dispose();
  });

  it("refreshes the motion snapshot after the last canvas was disposed", () => {
    const first = registerSpoilerCanvas(canvas());
    first.dispose();
    setPolicy({ reducedMotion: true });

    const second = registerSpoilerCanvas(canvas());
    second.setVisible(true);
    expect(rafs.size).toBe(0);
    expect(getSpoilerTickerStats().running).toBe(false);
    second.dispose();
  });

  it("does not redraw an invisible spoiler when its canvas resizes", () => {
    const target = canvas();
    const handle = registerSpoilerCanvas(target);
    clearRect.mockClear();

    resizeCallback?.([{ target } as unknown as ResizeObserverEntry], {} as ResizeObserver);

    expect(clearRect).not.toHaveBeenCalled();
    handle.dispose();
  });

  it("keeps the animated frame on visible resize until the shared RAF redraws it", () => {
    const target = canvas();
    const handle = registerSpoilerCanvas(target);
    handle.setVisible(true);
    clearRect.mockClear();

    resizeCallback?.([{ target } as unknown as ResizeObserverEntry], {} as ResizeObserver);

    expect(clearRect).not.toHaveBeenCalled();
    expect(rafs.size).toBe(1);
    stepRaf(5000);
    expect(clearRect).toHaveBeenCalledOnce();
    handle.dispose();
  });
});
