import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeTgs, snapshotGift, validateGiftAnimation } from "./giftAnimation";

const vector = {
  v: "5.7.4", nm: "Звезда ⭐", w: 512, h: 512, fr: 60, ip: 0, op: 120,
  layers: [{ ty: 0, refId: "model" }],
  assets: [{ id: "model", layers: [{ ty: 4, shapes: [] }] }],
};

function tgs(text: string | Uint8Array<ArrayBuffer>) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
}

const signal = () => new AbortController().signal;

describe("gift still frame", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    [{ width: 400, height: 200 }, 192, 96],
    [{ width: 200, height: 400 }, 96, 192],
    [{ width: 200, height: 200 }, 192, 192],
    [{ width: 0, height: 0, videoWidth: 640, videoHeight: 360 }, 192, 108],
  ] as const)("keeps the intrinsic proportions of %j", (frame, width, height) => {
    const drawImage = vi.fn();
    const output = { getContext: () => ({ drawImage }), toDataURL: () => "still" };
    vi.stubGlobal("document", { createElement: () => output });
    expect(snapshotGift(frame as HTMLCanvasElement | HTMLVideoElement, 192)).toBe("still");
    expect(output).toMatchObject({ width, height });
    expect(drawImage).toHaveBeenCalledWith(frame, 0, 0, width, height);
  });

  it("rejects a video before a decoded frame is available", () => {
    const video = { width: 256, height: 256, videoWidth: 0, videoHeight: 0 };
    expect(() => snapshotGift(video as HTMLVideoElement, 192)).toThrow("Unsupported gift animation");
  });
});

describe("gift TGS decoding", () => {
  it("reads a gzipped UTF-8 composition with nested vector layers and a split character", async () => {
    // Make the first Cyrillic character straddle the decompressor's 16 KiB chunks.
    const json = JSON.stringify(vector);
    const input = " ".repeat(16383 - json.indexOf("З")) + json;
    expect(await decodeTgs(tgs(input), signal())).toEqual(vector);
  });

  it("rejects malformed gzip, JSON and UTF-8 even inside an otherwise valid label", async () => {
    const json = JSON.stringify(vector);
    const bytes = new TextEncoder().encode(json);
    bytes[json.indexOf("З")] = 0xff;
    await expect(decodeTgs(new Blob([json]).stream(), signal())).rejects.toThrow();
    await expect(decodeTgs(tgs("{"), signal())).rejects.toThrow();
    await expect(decodeTgs(tgs(bytes), signal())).rejects.toThrow();
  });

  it("limits decompressed bytes even when the input compresses very well", async () => {
    const json = JSON.stringify({ ...vector, nm: "я".repeat(2 * 1024 * 1024) });
    await expect(decodeTgs(tgs(json), signal())).rejects.toThrow("Unsupported gift animation");
  });

  it("honors cancellation before and during a stalled stream", async () => {
    const controller = new AbortController();
    const stalled = new ReadableStream<Uint8Array<ArrayBuffer>>();
    const pending = decodeTgs(stalled, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(decodeTgs(stalled, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("gift vector composition validation", () => {
  it.each([
    ["an empty composition", { layers: [] }],
    ["invalid dimensions", { w: 0 }],
    ["oversized frames", { h: 2049 }],
    ["excessive frame rate", { fr: 121 }],
    ["reversed time range", { ip: 120 }],
    ["over ten seconds", { op: 601 }],
    ["external segments", { segments: [{ time: 0 }] }],
    ["fonts", { fonts: { list: [] } }],
    ["character data", { chars: [] }],
    ["bitmap assets", { assets: [{ id: "model", layers: [], p: "image.png" }] }],
    ["duplicate asset IDs", { assets: [...vector.assets, ...vector.assets] }],
    ["unresolved references", { assets: [] }],
    ["recursive references", { assets: [{ id: "model", layers: vector.layers }] }],
    ["a non-vector layer in a nested asset", { assets: [{ id: "model", layers: [{ ty: 2 }] }] }],
    ["too many expanded layers", { layers: Array(2049).fill(vector.layers[0]) }],
  ] as const)("rejects %s", (_, changes) => {
    expect(() => validateGiftAnimation({ ...vector, ...changes })).toThrow("Unsupported gift animation");
  });

  it.each([null, false, "0", "4"])("rejects non-numeric layer type %j", ty => {
    expect(() => validateGiftAnimation({ ...vector, layers: [{ ty }] })).toThrow("Unsupported gift animation");
  });
});
