import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { sizedImageUrl } from "../ipc";

// Direct unit test of the "no re-encode needed" bypass: when the decoded
// bitmap is already at or below the drawn width, sizedImageUrl must return the
// asset URL untouched and never allocate a canvas / blob. The real ipc module
// is imported (no Tauri call is involved on this path).
let fetchMock: ReturnType<typeof vi.fn>;
let bitmapMock: ReturnType<typeof vi.fn>;
let closeMock: ReturnType<typeof vi.fn>;

function stubImage(width: number): void {
  closeMock = vi.fn();
  bitmapMock = vi.fn(async () => ({ width, height: Math.round(width * 0.75), close: closeMock }));
  fetchMock = vi.fn(async () => ({
    blob: async () => new Blob(["px"], { type: "image/jpeg" }),
  }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("createImageBitmap", bitmapMock);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sizedImageUrl asset bypass", () => {
  it("returns the asset URL when the bitmap width equals the drawn width", async () => {
    stubImage(800);
    const canvasSpy = vi.spyOn(document, "createElement");

    await expect(sizedImageUrl("asset://avatar.jpg", 800)).resolves.toBe("asset://avatar.jpg");

    // The bitmap was decoded only to learn its size, then closed.
    expect(fetchMock).toHaveBeenCalledWith("asset://avatar.jpg");
    expect(bitmapMock).toHaveBeenCalledTimes(1);
    expect(closeMock).toHaveBeenCalledTimes(1);
    // No canvas, no re-encode, no blob URL.
    expect(canvasSpy.mock.calls.some(([tag]) => tag === "canvas")).toBe(false);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("returns the asset URL when the bitmap is already smaller than the target", async () => {
    stubImage(320);

    await expect(sizedImageUrl("asset://small.jpg", 512)).resolves.toBe("asset://small.jpg");

    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("still downscales when the target is smaller than the bitmap", async () => {
    stubImage(800);
    const realCreateElement = document.createElement.bind(document);
    // happy-dom has no 2D canvas: supply a synchronous re-encode stub so the
    // downscale path can settle and yield a blob URL.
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

    await expect(sizedImageUrl("asset://big.jpg", 64)).resolves.toBe("blob:mock-1");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it("uses OffscreenCanvas without document.createElement('canvas') when available", async () => {
    stubImage(800);
    const drawImageMock = vi.fn();
    const convertToBlobMock = vi.fn(
      async ({ type }: { type: string }) => new Blob(["px"], { type }),
    );
    class OffscreenCanvasStub {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext(contextId: string) {
        return contextId === "2d" ? { drawImage: drawImageMock } : null;
      }
      convertToBlob = convertToBlobMock;
    }
    vi.stubGlobal("OffscreenCanvas", OffscreenCanvasStub);
    const createElementSpy = vi.spyOn(document, "createElement");

    await expect(sizedImageUrl("asset://big.jpg", 64)).resolves.toBe("blob:mock-1");
    expect(createElementSpy.mock.calls.some(([tag]) => tag === "canvas")).toBe(false);
    expect(drawImageMock).toHaveBeenCalledTimes(1);
    expect(convertToBlobMock).toHaveBeenCalledWith({ type: "image/jpeg", quality: 0.85 });
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });
});