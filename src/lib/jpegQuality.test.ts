import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_DOWNSCALE, reencodeImageFile, type RotateDeg } from "./jpegQuality";

function setupCanvasStub(bitmapWidth = 400, bitmapHeight = 200) {
  const ops: string[] = [];
  const closeSpy = vi.fn();

  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width: bitmapWidth, height: bitmapHeight, close: closeSpy })),
  );

  const fakeCtx = {
    fillStyle: "",
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      ops.push(`fillRect(${x},${y},${w},${h})`);
    }),
    save: vi.fn(() => {
      ops.push("save");
    }),
    translate: vi.fn((x: number, y: number) => {
      ops.push(`translate(${x},${y})`);
    }),
    scale: vi.fn((x: number, y: number) => {
      ops.push(`scale(${x},${y})`);
    }),
    rotate: vi.fn((rad: number) => {
      ops.push(`rotate(${Math.round((rad * 180) / Math.PI)})`);
    }),
    drawImage: vi.fn((_bitmap: unknown, x: number, y: number, w: number, h: number) => {
      ops.push(`drawImage(${x},${y},${w},${h})`);
    }),
    restore: vi.fn(() => {
      ops.push("restore");
    }),
  };

  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => fakeCtx),
    convertToBlob: vi.fn(async (opts?: { type?: string }) => new Blob(["jpeg-bytes"], { type: opts?.type ?? "image/jpeg" })),
  };

  vi.stubGlobal(
    "OffscreenCanvas",
    vi.fn(function (w: number, h: number) {
      fakeCanvas.width = w;
      fakeCanvas.height = h;
      return fakeCanvas;
    }),
  );

  return { ops, closeSpy, fakeCtx, fakeCanvas };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reencodeImageFile (node logic environment)", () => {
  it.each<{ rotateDeg: RotateDeg; expectedW: number; expectedH: number }>([
    { rotateDeg: 0, expectedW: 400, expectedH: 200 },
    { rotateDeg: 90, expectedW: 200, expectedH: 400 },
    { rotateDeg: 180, expectedW: 400, expectedH: 200 },
    { rotateDeg: 270, expectedW: 200, expectedH: 400 },
  ])(
    "handles rotateDeg=$rotateDeg and swaps width/height on 90 and 270",
    async ({ rotateDeg, expectedW, expectedH }) => {
      const { ops, closeSpy, fakeCtx, fakeCanvas } = setupCanvasStub(400, 200);
      const input = new File(["raw-png"], "avatar.png", { type: "image/png" });

      const result = await reencodeImageFile(input, { quality: 85, rotateDeg });

      expect(result.width).toBe(expectedW);
      expect(result.height).toBe(expectedH);
      expect(fakeCanvas.width).toBe(expectedW);
      expect(fakeCanvas.height).toBe(expectedH);
      expect(fakeCtx.fillStyle).toBe("#ffffff");
      expect(result.file).not.toBe(input);
      expect(result.file.name).toBe("avatar.jpg");
      expect(result.file.type).toBe("image/jpeg");
      expect(result.compressedBytes).toBe(result.file.size);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(fakeCanvas.convertToBlob).toHaveBeenCalledWith({
        type: "image/jpeg",
        quality: 0.85,
      });

      const expectedOps = [
        `fillRect(0,0,${expectedW},${expectedH})`,
        "save",
        `translate(${expectedW / 2},${expectedH / 2})`,
        ...(rotateDeg !== 0 ? [`rotate(${rotateDeg})`] : []),
        "drawImage(-200,-100,400,200)",
        "restore",
      ];
      expect(ops).toEqual(expectedOps);
    },
  );

  it.each<{ rotateDeg: RotateDeg; expectedW: number; expectedH: number }>([
    { rotateDeg: 0, expectedW: 400, expectedH: 200 },
    { rotateDeg: 90, expectedW: 200, expectedH: 400 },
    { rotateDeg: 180, expectedW: 400, expectedH: 200 },
    { rotateDeg: 270, expectedW: 200, expectedH: 400 },
  ])(
    "applies translate -> scale(-1, 1) -> rotate($rotateDeg) when flipHorizontal is true",
    async ({ rotateDeg, expectedW, expectedH }) => {
      const { ops } = setupCanvasStub(400, 200);
      const input = new File(["raw-webp"], "photo.webp", { type: "image/webp" });

      const result = await reencodeImageFile(input, {
        quality: 90,
        flipHorizontal: true,
        rotateDeg,
      });

      expect(result.width).toBe(expectedW);
      expect(result.height).toBe(expectedH);
      expect(ops).toEqual([
        `fillRect(0,0,${expectedW},${expectedH})`,
        "save",
        `translate(${expectedW / 2},${expectedH / 2})`,
        "scale(-1,1)",
        ...(rotateDeg !== 0 ? [`rotate(${rotateDeg})`] : []),
        "drawImage(-200,-100,400,200)",
        "restore",
      ]);
    },
  );

  it("falls back to HTMLCanvasElement when OffscreenCanvas is unavailable", async () => {
    const ops: string[] = [];
    const closeSpy = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 400, height: 200, close: closeSpy })),
    );
    vi.stubGlobal("OffscreenCanvas", undefined);

    const fakeCtx = {
      fillStyle: "",
      fillRect: vi.fn(),
      save: vi.fn(() => ops.push("save")),
      translate: vi.fn((x: number, y: number) => ops.push(`translate(${x},${y})`)),
      scale: vi.fn((x: number, y: number) => ops.push(`scale(${x},${y})`)),
      rotate: vi.fn((rad: number) => ops.push(`rotate(${Math.round((rad * 180) / Math.PI)})`)),
      drawImage: vi.fn(),
      restore: vi.fn(() => ops.push("restore")),
    };
    const fakeHtmlCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => fakeCtx),
      toBlob: vi.fn((cb: (blob: Blob | null) => void) => {
        cb(new Blob(["html-jpeg"], { type: "image/jpeg" }));
      }),
    };
    vi.stubGlobal("document", {
      createElement: vi.fn(() => fakeHtmlCanvas),
    });

    const input = new File(["raw"], "pic.png", { type: "image/png" });
    const result = await reencodeImageFile(input, {
      quality: 80,
      flipHorizontal: true,
      rotateDeg: 270,
    });

    expect(result.width).toBe(200);
    expect(result.height).toBe(400);
    expect(fakeHtmlCanvas.width).toBe(200);
    expect(fakeHtmlCanvas.height).toBe(400);
    expect(ops).toEqual(["save", "translate(100,200)", "scale(-1,1)", "rotate(270)", "restore"]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("returns original file gracefully when createImageBitmap is unavailable", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    const input = new File(["original-bytes"], "photo.png", { type: "image/png" });

    const result = await reencodeImageFile(input, {
      quality: 85,
      flipHorizontal: true,
      rotateDeg: 90,
    });

    expect(result).toEqual({
      file: input,
      originalBytes: input.size,
      compressedBytes: input.size,
      width: 0,
      height: 0,
    });
  });

  it("source output mode preserves 4000x2000 PNG dimensions, alpha, and PNG container after 90-degree rotation", async () => {
    const { fakeCtx, fakeCanvas } = setupCanvasStub(4000, 2000);
    const input = new File(["raw-4k-png"], "wide.png", { type: "image/png" });

    const result = await reencodeImageFile(input, {
      quality: 100,
      rotateDeg: 90,
      maxSide: NO_DOWNSCALE,
      output: "source",
    });

    expect(result.width).toBe(2000);
    expect(result.height).toBe(4000);
    expect(fakeCanvas.width).toBe(2000);
    expect(fakeCanvas.height).toBe(4000);
    expect(fakeCtx.fillRect).not.toHaveBeenCalled();
    expect(result.file.type).toBe("image/png");
    expect(result.file.name).toBe("wide.png");
  });
});
