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
  let nr = avg + (r - avg) * boost;
  let ng = avg + (g - avg) * boost;
  let nb = avg + (b - avg) * boost;
  // Keep extracted tints in a balanced perceptual luma band so glass overlays never turn muddy or washed out.
  const luma = 0.2126 * nr + 0.7152 * ng + 0.0722 * nb;
  if (luma > 0 && luma < 92) {
    const scale = 92 / luma;
    nr *= scale;
    ng *= scale;
    nb *= scale;
  } else if (luma > 188) {
    const scale = 188 / luma;
    nr *= scale;
    ng *= scale;
    nb *= scale;
  }
  return `#${toHexByte(nr)}${toHexByte(ng)}${toHexByte(nb)}`;
}

function rgbHueBin(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d <= 0) return 0;
  let h = 0;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  if (h < 0) h += 6;
  return Math.min(11, Math.floor(h * 2));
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
        // Cluster vivid pixels into 12 hue buckets so opposite colors (e.g. red+cyan) don't average into muddy grey.
        const bins = Array.from({ length: 12 }, () => ({ r: 0, g: 0, b: 0, w: 0 }));
        let rAll = 0;
        let gAll = 0;
        let bAll = 0;
        let wAll = 0;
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
          rAll += r * weight;
          gAll += g * weight;
          bAll += b * weight;
          wAll += weight;
          if (chroma >= 24) {
            const bin = bins[rgbHueBin(r, g, b)];
            const vividWeight = 1 + chroma / 28;
            bin.r += r * vividWeight;
            bin.g += g * vividWeight;
            bin.b += b * vividWeight;
            bin.w += vividWeight;
          }
        }
        let best = bins[0];
        for (const bin of bins) {
          if (bin.w > best.w) best = bin;
        }
        if (best.w > 0) {
          const hex = boostDullColor(best.r / best.w, best.g / best.w, best.b / best.w);
          cacheTint(src, hex);
          finish(hex);
          return;
        }
        if (wAll <= 0) {
          cacheTint(src, fallback);
          finish(fallback);
          return;
        }
        const hex = boostDullColor(rAll / wAll, gAll / wAll, bAll / wAll);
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
