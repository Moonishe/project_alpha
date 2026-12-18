const { loadAnimationMock } = vi.hoisted(() => ({
  loadAnimationMock: vi.fn(),
}));

vi.mock("lottie-web/build/player/lottie_light_canvas.js", () => ({
  default: {
    loadAnimation: loadAnimationMock,
  },
}));

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearGiftFrameCache, getGiftFrameCacheStats, renderGift, snapshotGift } from "../giftAnimation";

const vector = {
  v: "5.7.4",
  nm: "Gift",
  w: 128,
  h: 128,
  fr: 60,
  ip: 0,
  op: 60,
  layers: [{ ty: 4, shapes: [] }],
};

function makeTgsResponse() {
  const bytes = new TextEncoder().encode(JSON.stringify(vector));
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream, { status: 200 });
}

function makeFakeCanvas(width = 128, height = 128) {
  const drawImage = vi.fn();
  return {
    width,
    height,
    getContext: vi.fn(() => ({ drawImage })),
    toDataURL: vi.fn(() => `data:image/png;base64,${width}x${height}`),
    drawImage,
  };
}

describe("giftAnimation static frame cache", () => {
  beforeEach(() => {
    clearGiftFrameCache();
    loadAnimationMock.mockReset();
  });

  afterEach(() => {
    clearGiftFrameCache();
    vi.unstubAllGlobals();
  });

  it("caches static rendered gift preview frame and serves subsequent play=false calls without re-fetching or re-decoding", async () => {
    const fetchMock = vi.fn(async () => makeTgsResponse());
    vi.stubGlobal("fetch", fetchMock);

    const createdCanvases: ReturnType<typeof makeFakeCanvas>[] = [];
    vi.stubGlobal("document", {
      createElement: vi.fn((tag: string) => {
        if (tag === "canvas") {
          const c = makeFakeCanvas(128, 128);
          createdCanvases.push(c);
          return c;
        }
        return {};
      }),
    });

    const lottieCanvas = makeFakeCanvas(128, 128);
    loadAnimationMock.mockImplementation(() => {
      const listeners = new Map<string, () => void>();
      queueMicrotask(() => listeners.get("DOMLoaded")?.());
      return {
        addEventListener: (ev: string, cb: () => void) => listeners.set(ev, cb),
        goToAndStop: vi.fn(),
        play: vi.fn(),
        resize: vi.fn(),
        destroy: vi.fn(),
      };
    });

    const host1 = { querySelector: () => lottieCanvas } as unknown as HTMLElement;
    const ctl1 = new AbortController();
    const ready1 = vi.fn((frame: HTMLCanvasElement | HTMLVideoElement) => {
      expect(snapshotGift(frame, 64)).toBe("data:image/png;base64,64x64");
      ctl1.abort();
    });

    await renderGift(host1, "https://gifts.test/star.tgs", "tgs", false, ctl1.signal, ready1, vi.fn());
    await vi.waitFor(() => expect(ready1).toHaveBeenCalledTimes(1));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(loadAnimationMock).toHaveBeenCalledTimes(1);
    expect(getGiftFrameCacheStats()).toMatchObject({ entries: 1, bytes: 128 * 128 * 4 });

    // Second static render for the same URL hits cache without fetch or Lottie.
    const host2 = { querySelector: () => null } as unknown as HTMLElement;
    const ctl2 = new AbortController();
    const ready2 = vi.fn((frame: HTMLCanvasElement | HTMLVideoElement) => {
      expect(snapshotGift(frame, 48)).toBe("data:image/png;base64,48x48");
      ctl2.abort();
    });

    await renderGift(host2, "https://gifts.test/star.tgs", "tgs", false, ctl2.signal, ready2, vi.fn());
    expect(ready2).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(loadAnimationMock).toHaveBeenCalledTimes(1);

    // Clearing the cache releases backing canvas dimensions.
    clearGiftFrameCache();
    expect(getGiftFrameCacheStats()).toMatchObject({ entries: 0, bytes: 0 });
    expect(createdCanvases[0].width).toBe(0);
    expect(createdCanvases[0].height).toBe(0);
  });

  it("bypasses static cache when play=true", async () => {
    const fetchMock = vi.fn(async () => makeTgsResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("document", {
      createElement: vi.fn(() => makeFakeCanvas(128, 128)),
    });

    const lottieCanvas = makeFakeCanvas(128, 128);
    const playMock = vi.fn();
    loadAnimationMock.mockImplementation(() => {
      const listeners = new Map<string, () => void>();
      queueMicrotask(() => listeners.get("DOMLoaded")?.());
      return {
        addEventListener: (ev: string, cb: () => void) => listeners.set(ev, cb),
        goToAndStop: vi.fn(),
        play: playMock,
        resize: vi.fn(),
        destroy: vi.fn(),
      };
    });

    const host = { querySelector: () => lottieCanvas } as unknown as HTMLElement;
    const ctl1 = new AbortController();
    await renderGift(host, "https://gifts.test/play.tgs", "tgs", false, ctl1.signal, () => ctl1.abort(), vi.fn());
    await vi.waitFor(() => expect(getGiftFrameCacheStats().entries).toBe(1));

    const ctl2 = new AbortController();
    const readyPlay = vi.fn();
    await renderGift(host, "https://gifts.test/play.tgs", "tgs", true, ctl2.signal, readyPlay, vi.fn());
    await vi.waitFor(() => expect(readyPlay).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(loadAnimationMock).toHaveBeenCalledTimes(2);
    expect(playMock).toHaveBeenCalledTimes(1);
    ctl2.abort();
  });
});
