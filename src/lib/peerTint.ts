export const PEER_TINTS = [
  "#e17076",
  "#7bc862",
  "#e5ca77",
  "#65aadd",
  "#a695e7",
  "#ee7aae",
  "#6ec9cb",
] as const;

const CACHE_MAX = 128;
const dominantCache = new Map<string, string>();
const inFlight = new Map<string, Promise<string>>();
let scratchCanvas: HTMLCanvasElement | null = null;

function getScratchContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!scratchCanvas) {
    scratchCanvas = document.createElement("canvas");
    scratchCanvas.width = 16;
    scratchCanvas.height = 16;
  }
  const ctx = scratchCanvas.getContext("2d", { willReadFrequently: true });
  if (ctx) ctx.clearRect(0, 0, 16, 16);
  return ctx;
}

export function fallbackPeerTint(peerId: number): string {
  const n = Number.isFinite(peerId) ? Math.abs(Math.trunc(peerId)) : 0;
  return PEER_TINTS[n % PEER_TINTS.length];
}

function toHexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
}

function boostDullColor(r: number, g: number, b: number): string {
  const avg = (r + g + b) / 3;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const boost = max - min < 28 ? 1.45 : 1.15;
  const nr = avg + (r - avg) * boost;
  const ng = avg + (g - avg) * boost;
  const nb = avg + (b - avg) * boost;
  return `#${toHexByte(nr)}${toHexByte(ng)}${toHexByte(nb)}`;
}

function cacheTint(key: string, value: string) {
  if (dominantCache.size >= CACHE_MAX) {
    const oldest = dominantCache.keys().next().value;
    if (oldest !== undefined) dominantCache.delete(oldest);
  }
  dominantCache.set(key, value);
}

export function extractImageDominantHex(src: string, fallback: string): Promise<string> {
  if (!src) return Promise.resolve(fallback);
  const cached = dominantCache.get(src);
  if (cached) return Promise.resolve(cached);
  const existing = inFlight.get(src);
  if (existing) return existing;
  if (typeof document === "undefined" || typeof Image === "undefined") {
    return Promise.resolve(fallback);
  }
  const promise = new Promise<string>((resolve) => {
    let settled = false;
    const img = new Image();
    const finish = (hex: string) => {
      if (settled) return;
      settled = true;
      inFlight.delete(src);
      img.onload = null;
      img.onerror = null;
      resolve(hex);
    };
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const ctx = getScratchContext();
        if (!ctx) {
          finish(fallback);
          return;
        }
        ctx.drawImage(img, 0, 0, 16, 16);
        const { data } = ctx.getImageData(0, 0, 16, 16);
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        let wSum = 0;
        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 100) continue;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          if (luma < 30 || luma > 235) continue;
          const chroma = Math.max(r, g, b) - Math.min(r, g, b);
          const weight = 1 + chroma / 48;
          rSum += r * weight;
          gSum += g * weight;
          bSum += b * weight;
          wSum += weight;
        }
        if (wSum <= 0) {
          cacheTint(src, fallback);
          finish(fallback);
          return;
        }
        const hex = boostDullColor(rSum / wSum, gSum / wSum, bSum / wSum);
        cacheTint(src, hex);
        finish(hex);
      } catch {
        cacheTint(src, fallback);
        finish(fallback);
      }
    };
    img.onerror = () => {
      cacheTint(src, fallback);
      finish(fallback);
    };
    img.src = src;
  });
  inFlight.set(src, promise);
  return promise;
}
