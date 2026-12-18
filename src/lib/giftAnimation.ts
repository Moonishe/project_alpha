// TGS is a gzipped, self-contained vector composition. Keep the player out of
// the startup bundle and avoid downloading fonts, bitmaps or external segments.
const MAX_DECODED = 4 * 1024 * 1024;
const unsupported = () => new Error("Unsupported gift animation");
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function validateGiftAnimation(data: unknown): Record<string, unknown> {
  if (!object(data) || !Array.isArray(data.layers) || !data.layers.length ||
    typeof data.w !== "number" || typeof data.h !== "number" ||
    !(data.w > 0 && data.h > 0 && data.w <= 2048 && data.h <= 2048) ||
    typeof data.fr !== "number" || !(data.fr > 0 && data.fr <= 120) ||
    typeof data.ip !== "number" || typeof data.op !== "number" ||
    !(data.op > data.ip && data.op - data.ip <= data.fr * 10) ||
    data.segments || data.fonts || data.chars) throw unsupported();
  const assets = new Map<string, unknown[]>();
  if (data.assets != null) {
    if (!Array.isArray(data.assets) || data.assets.length > 512) throw unsupported();
    for (const asset of data.assets) {
      if (!object(asset) || typeof asset.id !== "string" || !Array.isArray(asset.layers) ||
        "p" in asset || "u" in asset || assets.has(asset.id)) throw unsupported();
      assets.set(asset.id, asset.layers);
    }
  }
  let remaining = 4096;
  function visit(layers: unknown[], depth: number) {
    if (depth > 32) throw unsupported();
    for (const layer of layers) {
      if (!object(layer) || --remaining < 0 || typeof layer.ty !== "number" || ![0, 1, 3, 4].includes(layer.ty)) throw unsupported();
      if (layer.ty === 0) {
        const nested = assets.get(String(layer.refId));
        if (!nested) throw unsupported();
        visit(nested, depth + 1);
      }
    }
  }
  visit(data.layers, 0);
  return data;
}

export async function decodeTgs(stream: ReadableStream<Uint8Array<ArrayBuffer>>, signal: AbortSignal) {
  signal.throwIfAborted();
  const reader = stream.pipeThrough(new DecompressionStream("gzip"), { signal }).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.byteLength) > MAX_DECODED) throw unsupported();
      text += decoder.decode(value, { stream: true });
    }
    return validateGiftAnimation(JSON.parse(text + decoder.decode()));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function composition(url: string, signal: AbortSignal) {
  const res = await fetch(url, { signal, credentials: "omit" });
  if (!res.ok || !res.body) throw unsupported();
  return await decodeTgs(res.body, signal);
}

const STATIC_FRAME_CACHE_LIMIT = 24;
const STATIC_FRAME_BYTE_BUDGET = 4 * 1024 * 1024;

type CachedStaticFrame = {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  bytes: number;
};

const staticFrameCache = new Map<string, CachedStaticFrame>();
let staticFrameBytes = 0;

function releaseStaticEntry(entry: CachedStaticFrame) {
  entry.canvas.width = 0;
  entry.canvas.height = 0;
}

function trimStaticFrameCache() {
  while (
    staticFrameCache.size > STATIC_FRAME_CACHE_LIMIT ||
    staticFrameBytes > STATIC_FRAME_BYTE_BUDGET
  ) {
    const oldest = staticFrameCache.keys().next().value;
    if (oldest === undefined) break;
    const entry = staticFrameCache.get(oldest);
    staticFrameCache.delete(oldest);
    if (entry) {
      staticFrameBytes -= entry.bytes;
      releaseStaticEntry(entry);
    }
  }
}

function getCachedStaticFrame(cacheKey: string): HTMLCanvasElement | null {
  const entry = staticFrameCache.get(cacheKey);
  if (!entry) return null;
  if (typeof document === "undefined" || typeof document.createElement !== "function") return null;
  const clone = document.createElement("canvas");
  clone.width = entry.width;
  clone.height = entry.height;
  const ctx = clone.getContext?.("2d");
  if (!ctx) return null;
  ctx.drawImage(entry.canvas, 0, 0, entry.width, entry.height);
  // Touch LRU order.
  staticFrameCache.delete(cacheKey);
  staticFrameCache.set(cacheKey, entry);
  return clone;
}

function storeStaticFrame(cacheKey: string, frame: HTMLCanvasElement | HTMLVideoElement): void {
  if (typeof document === "undefined" || typeof document.createElement !== "function") return;
  const width = "videoWidth" in frame ? frame.videoWidth : frame.width;
  const height = "videoHeight" in frame ? frame.videoHeight : frame.height;
  if (!width || !height) return;
  const bytes = width * height * 4;
  if (bytes > STATIC_FRAME_BYTE_BUDGET) return;
  const copy = document.createElement("canvas");
  copy.width = width;
  copy.height = height;
  const ctx = copy.getContext?.("2d");
  if (!ctx) return;
  ctx.drawImage(frame, 0, 0, width, height);
  const existing = staticFrameCache.get(cacheKey);
  if (existing) {
    staticFrameCache.delete(cacheKey);
    staticFrameBytes -= existing.bytes;
    releaseStaticEntry(existing);
  }
  staticFrameCache.set(cacheKey, { canvas: copy, width, height, bytes });
  staticFrameBytes += bytes;
  trimStaticFrameCache();
}

export function clearGiftFrameCache(): void {
  for (const entry of staticFrameCache.values()) {
    releaseStaticEntry(entry);
  }
  staticFrameCache.clear();
  staticFrameBytes = 0;
}

export function getGiftFrameCacheStats() {
  return {
    entries: staticFrameCache.size,
    bytes: staticFrameBytes,
    maxEntries: STATIC_FRAME_CACHE_LIMIT,
    maxBytes: STATIC_FRAME_BYTE_BUDGET,
  };
}

/** Render once on hover or while inspecting. Unmounting or leaving cancels all work. */
export async function renderGift(host: HTMLElement, url: string, kind: string, play: boolean,
  signal: AbortSignal, ready: (frame: HTMLCanvasElement | HTMLVideoElement) => void,
  onerror: () => void) {
  signal.throwIfAborted();
  const fail = () => { if (!signal.aborted) onerror(); };
  function present(frame: HTMLCanvasElement | HTMLVideoElement) {
    if (signal.aborted) return false;
    try { ready(frame); }
    catch { fail(); return false; }
    return !signal.aborted;
  }
  const cacheKey = `${kind}:${url}`;
  if (!play) {
    const cached = getCachedStaticFrame(cacheKey);
    if (cached) {
      present(cached);
      return;
    }
  }
  if (kind === "webm") {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.disablePictureInPicture = true;
    video.preload = "auto";
    const reset = () => { if (!signal.aborted) video.currentTime = 0; };
    video.onloadeddata = () => {
      if (!signal.aborted && !play) storeStaticFrame(cacheKey, video);
      if (present(video) && play) void video.play().catch(fail);
    };
    video.onended = reset;
    video.onerror = fail;
    signal.addEventListener("abort", () => {
      video.onloadeddata = video.onerror = video.onended = null;
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.remove();
    }, { once: true });
    host.append(video);
    video.src = url;
    return;
  }
  if (kind !== "tgs") throw unsupported();
  const [animationData, { default: lottie }] = await Promise.all([
    composition(url, signal), import("lottie-web/build/player/lottie_light_canvas.js"),
  ]);
  signal.throwIfAborted();
  const item = lottie.loadAnimation({
    container: host, renderer: "canvas", animationData, loop: false, autoplay: false,
    rendererSettings: { dpr: 2, preserveAspectRatio: "xMidYMid meet" },
  });
  const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
    if (!signal.aborted) item.resize();
  });
  signal.addEventListener("abort", () => {
    resize?.disconnect();
    item.destroy();
  }, { once: true });
  item.addEventListener("error", fail);
  item.addEventListener("data_failed", fail);
  item.addEventListener("DOMLoaded", () => {
    if (signal.aborted) return;
    const canvas = host.querySelector("canvas");
    if (!canvas) { onerror(); return; }
    item.goToAndStop(0, true);
    if (!play) storeStaticFrame(cacheKey, canvas);
    if (!present(canvas)) return;
    resize?.observe(host);
    if (play) item.play();
  });
  item.addEventListener("complete", () => { if (!signal.aborted) item.goToAndStop(0, true); });
}

/** Retain the aspect ratio of the renderer, including its letterboxing. */
export function snapshotGift(frame: HTMLCanvasElement | HTMLVideoElement, side: number) {
  const width = "videoWidth" in frame ? frame.videoWidth : frame.width;
  const height = "videoHeight" in frame ? frame.videoHeight : frame.height;
  if (!width || !height) throw unsupported();
  const scale = side / Math.max(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw unsupported();
  context.drawImage(frame, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL();
}
