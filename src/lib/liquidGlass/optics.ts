/**
 * project_alpha Liquid Glass 2.0 optical engine:
 * Physical Snell-law bevel refraction + iOS 27 measured resting-corner fold,
 * dual-kernel detail/tone scattering, RGB chromatic dispersion at the crisp rim,
 * analytical 3D specular/Fresnel/thickness rim maps, and continuous transparency.
 */

export type GlassOptions = {
  radius?: number;
  chromatic?: boolean;
  tier?: "capsule" | "orb" | "menu" | "bar" | "panel";
  disabled?: boolean;
  /** Live-backdrop dual-zone refraction lens (defaults true for bar/capsule/orb/menu on realistic tier). */
  refract?: boolean;
};

type GlassTier = "realistic" | "natural" | "soft";
type ThemeMode = "dark" | "light";

type BakedMap = {
  dispUrl: string;
  mapScale: number;
  w: number;
  h: number;
  pad: number;
  cw: number;
  ch: number;
};

type BakedRim = {
  rimUrl: string;
  w: number;
  h: number;
};

type SurfaceMeta = {
  id: string;
  opts: GlassOptions;
  lastKey: string;
  lastRimKey: string;
  lastStateKey: string;
  lensKey: string;
  lensChromatic: boolean;
  lensFilter: SVGFilterElement | null;
  lensImage: SVGFEImageElement | null;
  lensDispG: SVGFEDisplacementMapElement | null;
  lensDispR: SVGFEDisplacementMapElement | null;
  lensDispB: SVGFEDisplacementMapElement | null;
  lensFrostBlur: SVGFEGaussianBlurElement | null;
  lensVibrance: SVGFEColorMatrixElement | null;
  lensObserved: boolean;
  lensW: number;
  lensH: number;
};

const DEFS_SVG_ID = "project-alpha-lg-defs";
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const SHAPE_STEP = 8;
const MAX_CACHE_ENTRIES = 24;
const MAX_BAKE_PIXELS = 240_000;
const MAX_LENS_W = 2048;
const MAX_LENS_H = 1024;
const MAX_LENS_PIXELS = 1_500_000;
const LIGHT_DIR = { x: -0.35, y: -0.94 } as const;

const LIGHT_OPACITY = [0, 0.435, 31, 0.514, 50, 0.565, 62, 0.6, 100, 0.733] as const;
const DARK_OPACITY = [0, 0.416, 29, 0.439, 50, 0.451, 62, 0.51, 86, 0.655, 100, 0.737] as const;

const dispCache = new Map<string, BakedMap>();
const rimCache = new Map<string, BakedRim>();
const registry = new WeakMap<HTMLElement, SurfaceMeta>();
const surfaceRefs = new Map<SurfaceMeta, WeakRef<HTMLElement>>();
let sharedLensObserver: ResizeObserver | null = null;
const observedLensMetas = new Set<SurfaceMeta>();

let idCounter = 0;
let sharedCanvas: HTMLCanvasElement | null = null;
let cachedCssRef: unknown = null;
let cachedUaStr: string | null = null;
let cachedSvgSupport = false;
let mediaListenersBound = false;

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** GLSL/SkSL smoothstep supporting reversed edges such as smoothstep(1, 0.75, e). */
export function smoothstep(e0: number, e1: number, x: number): number {
  if (e0 === e1) return x < e0 ? 0 : 1;
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Signed distance to a rounded rectangle centered at the origin with half-extents (hx, hy) and corner radius r. */
export function sdRoundedRect(px: number, py: number, hx: number, hy: number, r: number): number {
  const cr = Math.min(Math.max(0, r), Math.min(hx, hy));
  const qx = Math.abs(px) - (hx - cr);
  const qy = Math.abs(py) - (hy - cr);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - cr;
}

/** Outward unit normal of the rounded rectangle's smoothed SDF at (px, py). */
export function gradSdRoundedRect(
  px: number,
  py: number,
  hx: number,
  hy: number,
  gradRadius: number,
): [number, number] {
  const cr = Math.min(Math.max(0, gradRadius), Math.min(hx, hy));
  const sxSign = px < 0 ? -1 : 1;
  const sySign = py < 0 ? -1 : 1;
  const gqx = Math.abs(px) - (hx - cr);
  const gqy = Math.abs(py) - (hy - cr);
  if (gqx > 0 || gqy > 0) {
    const mx = Math.max(gqx, 0);
    const my = Math.max(gqy, 0);
    const len = Math.hypot(mx, my) || 1;
    return [(sxSign * mx) / len, (sySign * my) / len];
  }
  return gqx >= gqy ? [sxSign, 0] : [0, sySign];
}

/** Weight in [0, 1] isolating rounded corner arcs from straight edges. */
export function cornerWeight(px: number, py: number, hx: number, hy: number, r: number): number {
  const cr = Math.min(Math.max(0, r), Math.min(hx, hy));
  const qx = Math.abs(px) - hx + cr;
  const qy = Math.abs(py) - hy + cr;
  const soft = Math.max(cr * 0.2, 1);
  return smoothstep(-soft, 0, Math.min(qx, qy));
}

/** Measured iOS 27 resting-corner source lookup u -> s along the band. */
export function restSourceLegacy(u: number): number {
  if (u >= 0.76) return u;
  if (u >= 0.62) return 0.64 + 0.857 * (u - 0.62);
  if (u >= 0.38) return 0.55 + 0.375 * (u - 0.38);
  if (u >= 0.14) return 0.55;
  return 0.55 + 0.93 * (0.14 - u);
}

/** Blended resting-corner fold vs shallow inward offset on straight runs. */
export function restSource(u: number, corner: number): number {
  const v = 1 - u;
  const straight = u + 0.06 * v * v;
  return mix(straight, restSourceLegacy(u), clamp(corner, 0, 1));
}

/** Exact iOS 26 cubic-Bezier meniscus curve from iOSExp AGSL shader: flat interior, rich outer liquid lip. */
export function iosBezier(xIn: number): number {
  const x = clamp(xIn, 0, 1);
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const x1 = 0.816137566137566;
  const y1 = 0.20502645502645533;
  const x2 = 0.5806878306878306;
  const y2 = 0.873015873015873;
  const ax = 1 - 3 * x2 + 3 * x1;
  const bx = 3 * x2 - 6 * x1;
  const cx = 3 * x1;
  let t = x;
  for (let i = 0; i < 4; i++) {
    const slope = 3 * ax * t * t + 2 * bx * t + cx;
    if (slope !== 0) {
      const fx = ((ax * t + bx) * t + cx) * t;
      t = clamp(t - (fx - x) / slope, 0, 1);
    }
  }
  const ay = 1 - 3 * y2 + 3 * y1;
  const by = 3 * y2 - 6 * y1;
  const cy = 3 * y1;
  const v = ((ay * t + by) * t + cy) * t;
  return v >= 0.997 ? 1 : clamp(v, 0, 1);
}

/** Superellipse bevel slope dh/ds at normalized rim depth e in [0, 1]. */
export function bevelSlope(e: number, p = 2): number {
  const u = 1 - clamp(e, 0.002, 0.998);
  const pw = Math.max(1.5, p);
  const up = Math.pow(u, pw);
  return Math.pow(u, pw - 1) / Math.pow(Math.max(1 - up, 1e-4), 1 - 1 / pw);
}

/** Self-bounding exact Snell tangent-difference deviation for a surface of given slope and IOR. */
export function snellShift(slope: number, ior = 1.5): number {
  const inv = 1 / Math.sqrt(1 + slope * slope);
  const si = slope * inv;
  const ci = inv;
  const st = si / Math.max(ior, 1.0001);
  const ct = Math.sqrt(Math.max(1 - st * st, 0));
  return (si * ct - ci * st) / Math.max(ci * ct + si * st, 1e-4);
}

/** Geometry block at (px, py) relative to shape center: SDF, wide-epsilon normal, axisFade, domeWeight, e. */
export function geometryAt(
  px: number,
  py: number,
  hx: number,
  hy: number,
  r: number,
  band: number,
  isMeasured: boolean,
): {
  d: number;
  depth: number;
  n: [number, number];
  axisFade: number;
  e: number;
} {
  const cr = Math.min(Math.max(0, r), Math.min(hx, hy));
  const d = sdRoundedRect(px, py, hx, hy, cr);
  const inradius = Math.max(1, Math.min(hx, hy));
  let n: [number, number];
  let axisFade: number;

  if (band < inradius * 0.75) {
    n = gradSdRoundedRect(px, py, hx, hy, isMeasured ? cr : cr * 1.5);
    axisFade = 1;
  } else {
    const eps = clamp(band * 0.3, 1, 16);
    const gx = sdRoundedRect(px + eps, py, hx, hy, cr) - sdRoundedRect(px - eps, py, hx, hy, cr);
    const gy = sdRoundedRect(px, py + eps, hx, hy, cr) - sdRoundedRect(px, py - eps, hx, hy, cr);
    const gLen = Math.hypot(gx, gy);
    const inv = 1 / Math.max(gLen, 1e-5);
    n = [gx * inv, gy * inv];
    axisFade = smoothstep(0.15, 0.8, gLen / (2 * eps));
  }

  const depth = Math.max(-d, 0);
  const aspect = Math.max(hx, hy) / inradius;
  const domeWeight = smoothstep(1.5, 3, aspect) * smoothstep(0.75, 1, band / inradius);
  let opticalDepth = depth;
  if (domeWeight > 0.001) {
    const qx = px / Math.max(hx, 1e-4);
    const qy = py / Math.max(hy, 1e-4);
    const q2x = qx * qx;
    const q2y = qy * qy;
    const domeRadius = Math.sqrt(clamp(q2x + q2y - q2x * q2y, 0, 1));
    opticalDepth = mix(depth, (1 - domeRadius) * band, domeWeight);
    const gx = (qx * (1 - q2y)) / Math.max(hx, 1e-4);
    const gy = (qy * (1 - q2x)) / Math.max(hy, 1e-4);
    const len = Math.hypot(gx, gy);
    if (len > 1e-4) {
      const mx = mix(n[0], gx / len, domeWeight);
      const my = mix(n[1], gy / len, domeWeight);
      const ml = Math.hypot(mx, my) || 1;
      n = [mx / ml, my / ml];
    }
    axisFade = mix(axisFade, 1, domeWeight);
  }

  const e = clamp(opticalDepth / Math.max(band, 0.001), 0, 1);
  return { d, depth, n, axisFade, e };
}

function interpolateTable(table: readonly number[], tIn: number): number {
  const t = clamp(tIn, 0, 100);
  let i = 0;
  while (i < table.length - 4 && table[i + 2] <= t) i += 2;
  const t0 = table[i];
  const a0 = table[i + 1];
  const t1 = table[i + 2];
  const a1 = table[i + 3];
  const f = t1 > t0 ? clamp((t - t0) / (t1 - t0), 0, 1) : 0;
  return a0 + (a1 - a0) * f;
}

/** Measured iOS 27 surface opacity from tintAmount (0 = ultra-clear, 100 = dense). */
export function measuredOpacity(dark: boolean, tintAmount = 50): number {
  return interpolateTable(dark ? DARK_OPACITY : LIGHT_OPACITY, tintAmount);
}

/** Fine detail blur kernel sigma (px) from tintAmount (0..100). */
export function fineKernel(tintAmount = 50): number {
  const u = clamp(tintAmount / 100, 0, 1);
  return 0.5 + 1.5 * u * u;
}

/** Detail share weight between fine kernel and wide 10px scattering kernel. */
export function fineShare(tintAmount = 50): number {
  return clamp(0.95 * Math.pow(1 - clamp(tintAmount / 100, 0, 1), 1.5), 0, 1);
}

/** Snell-law circular bevel profile blended with C2 quintic smootherstep over normalized rim depth x in [0, 1]. */
export function circleMap(x: number): number {
  const clamped = clamp(x, 0, 1);
  const circleBevel = 1 - Math.sqrt(Math.max(0, 1 - clamped * clamped));
  const smoother = clamped * clamped * clamped * (clamped * (clamped * 6 - 15) + 10);
  return clamp(circleBevel * 0.6 + smoother * 0.4, 0, 1);
}

/** Quantizes a dimension to 8px steps so minor resizes hit the LRU cache. */
export function quantizeDim(v: number): number {
  return Math.max(SHAPE_STEP, Math.round(v / SHAPE_STEP) * SHAPE_STEP);
}

/** Computes the SVG feDisplacementMap scale for the active optical tier. */
export function computeMapScale(isRealistic: boolean): number {
  const maxShift = isRealistic ? 28 : 16;
  return Math.max(1, 2 * Math.ceil(maxShift + 0.5));
}

/** Analytical 3D bevel lighting: two-lobe key/counter specular, Schlick Fresnel, 2px edge line, and inner shadow. */
export function highlightAt(
  n: [number, number],
  depth: number,
  e: number,
  opts: {
    bevel: number;
    bevelPeak: number;
    bevelPower: number;
    specular: number;
    specularPower: number;
    counterLight: number;
    edgeLight: number;
    fresnel: number;
    glow: number;
    innerShadow: number;
    ior: number;
  },
): { light: number; shadow: number; facing: number } {
  const bevel = Math.max(0.5, opts.bevel);
  const facing = n[0] * LIGHT_DIR.x + n[1] * LIGHT_DIR.y;
  const peakAt = clamp(opts.bevelPeak, 0, 0.9) * bevel;
  const bevelBand =
    peakAt < 0.5
      ? smoothstep(bevel, 0, depth)
      : smoothstep(0, peakAt, depth) * smoothstep(bevel, peakAt, depth);
  const slope = bevelSlope(e, opts.bevelPower);
  const cosI = 1 / Math.sqrt(1 + slope * slope);
  let f0 = (opts.ior - 1) / (opts.ior + 1);
  f0 *= f0;
  const fresnel = f0 + (1 - f0) * Math.pow(Math.max(1 - cosI, 0), 5);
  const counterLight = clamp(opts.counterLight, 0, 1);
  const counterPow = opts.specularPower * mix(1.6, 1.0, smoothstep(0.35, 1.0, counterLight));
  const key = Math.pow(Math.max(facing, 0), opts.specularPower) * bevelBand;
  const counter = Math.pow(Math.max(-facing, 0), counterPow) * bevelBand * counterLight;
  const edge = smoothstep(2, 0, depth);
  const lit = Math.max(facing, 0) + counterLight * Math.max(-facing, 0);
  const edgeLine = edge * 0.5 * lit;
  const glowReach = Math.max(bevel, 1);
  const glow = opts.glow * Math.exp(-Math.max(depth - 0.67 * bevel, 0) / glowReach) * lit;
  const light =
    (key + counter) * opts.specular +
    edgeLine * opts.specular * opts.edgeLight +
    fresnel * opts.fresnel * bevelBand +
    glow;
  const innerLine = Math.max(smoothstep(bevel * 2.2, 0, depth) - bevelBand, 0);
  const shadow = innerLine * opts.innerShadow;
  return { light: clamp(light, 0, 1), shadow: clamp(shadow, 0, 1), facing };
}

/** Whether the runtime reliably supports SVG backdrop-filter URLs (Chromium/WebView2) and 2D canvas baking. */
export function supportsSvgBackdrop(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") return false;
  const ua = typeof navigator !== "undefined" && typeof navigator.userAgent === "string" ? navigator.userAgent : "";
  if (cachedCssRef === CSS && cachedUaStr === ua) return cachedSvgSupport;

  // Check unprefixed backdrop-filter ONLY: WebKitGTK parses -webkit-backdrop-filter: url(#...)
  // as supported yet drops the entire backdrop-filter chain (including blur) at composite time.
  if (!CSS.supports("backdrop-filter", "url(#project-alpha-lg)")) {
    cachedCssRef = CSS;
    cachedUaStr = ua;
    cachedSvgSupport = false;
    return false;
  }

  // Exclude pure WebKit (Linux WebKitGTK / Safari) and Gecko (Firefox) engines where
  // SVG backdrop-filter URLs either blank out or drop backdrop blur.
  if (ua) {
    const uaData = (
      navigator as Navigator & { userAgentData?: { brands?: Array<{ brand: string }> } }
    ).userAgentData;
    const isChromiumBrand = Boolean(
      uaData?.brands?.some((b) => /Chromium|Google Chrome|Microsoft Edge/i.test(b.brand)),
    );
    const isChromiumUA = /(?:Chrome|Chromium|CriOS|Edg|Electron)\/\d+/i.test(ua);
    const isPureWebKit = /AppleWebKit\//i.test(ua) && !isChromiumUA && !isChromiumBrand;
    const isGecko = /Gecko\/\d+/i.test(ua) && /Firefox\//i.test(ua);
    if (isPureWebKit || isGecko) {
      cachedCssRef = CSS;
      cachedUaStr = ua;
      cachedSvgSupport = false;
      return false;
    }
  }

  try {
    const canvas = document.createElement("canvas");
    const ok = Boolean(canvas && typeof canvas.getContext === "function" && canvas.getContext("2d"));
    cachedCssRef = CSS;
    cachedUaStr = ua;
    cachedSvgSupport = ok;
    return ok;
  } catch {
    cachedCssRef = CSS;
    cachedUaStr = ua;
    cachedSvgSupport = false;
    return false;
  }
}

function getSharedCanvas(): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  if (!sharedCanvas) {
    sharedCanvas = document.createElement("canvas");
    sharedCanvas.width = 1;
    sharedCanvas.height = 1;
  }
  return sharedCanvas;
}

function shrinkSharedCanvas(): void {
  if (!sharedCanvas) return;
  sharedCanvas.width = 1;
  sharedCanvas.height = 1;
}

function removeFilterElement(filterId: string): void {
  if (typeof document === "undefined") return;
  const el = document.getElementById(filterId);
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

function adaptiveBakeScale(totalW: number, totalH: number): number {
  const pixels = totalW * totalH;
  const minDim = Math.max(1, Math.min(totalW, totalH));
  // Wide thin bars (e.g. 780x48 composer/pinned = 37k px) bake at full 1.0x vertical precision.
  if (pixels <= 96_000) return 1.0;
  if (pixels <= 240_000) return clamp(64 / minDim, 0.65, 1.0);
  return Math.max(0.4, Math.sqrt(160_000 / pixels));
}

/**
 * Bakes (or returns LRU-cached) a displacement + crisp-rim mask PNG data URL.
 * R/G encode normalized X/Y refraction offsets; B encodes the (1 - e)^2 crisp-rim mask.
 */
export function bakeDisplacementMap(
  w: number,
  h: number,
  radius: number,
  isRealistic: boolean,
  pad = 0,
  transparencyPct = 65,
): BakedMap {
  // Use 4px quantization on compact pills/orbs (<=64px) so 44x44 orbs bake as true circles.
  const qStep = Math.min(w, h) <= 64 ? 4 : SHAPE_STEP;
  const sw = Math.max(qStep, Math.round(w / qStep) * qStep);
  const sh = Math.max(qStep, Math.round(h / qStep) * qStep);
  const sr = Math.min(Math.max(2, Math.round(radius)), Math.floor(Math.min(sw, sh) * 0.5));
  const safePad = Math.max(0, Math.round(pad));
  const tBucket = Math.round(clamp(transparencyPct, 0, 100) / 10) * 10;
  const key = `${sw}x${sh}r${sr}p${safePad}_${isRealistic ? "real" : "nat"}_t${tBucket}`;

  const cached = dispCache.get(key);
  if (cached) {
    dispCache.delete(key);
    dispCache.set(key, cached);
    return cached;
  }

  const totalW = sw + 2 * safePad;
  const totalH = sh + 2 * safePad;
  const baseScale = adaptiveBakeScale(totalW, totalH);
  let cw = Math.max(2, Math.round(totalW * baseScale));
  let ch = Math.max(2, Math.round(totalH * baseScale));
  if (cw * ch > MAX_BAKE_PIXELS) {
    const capScale = Math.sqrt(MAX_BAKE_PIXELS / (cw * ch));
    cw = Math.max(2, Math.floor(cw * capScale));
    ch = Math.max(2, Math.floor(ch * capScale));
  }

  const t = clamp(tBucket / 100, 0, 1);
  const hx = sw * 0.5;
  const hy = sh * 0.5;
  const inradius = Math.max(1, Math.min(hx, hy));
  const clarityGain = 0.78 + 0.42 * t;
  const sizeScale = clamp((inradius - 16) / 72, 0, 1);
  const rawDepth = (isRealistic ? mix(8.5, 13.0, sizeScale) : 11) * clarityGain;
  // Cap pull depth cleanly (<=38% inradius) so glyphs curve smoothly without vertical barcode streaking.
  const maxPull = Math.min(rawDepth, inradius * 0.38);
  const maxShift = Math.max(1, Math.ceil(maxPull * 1.18) + 2);
  const mapScale = Math.max(2, 2 * maxShift);
  const halfScale = mapScale * 0.5;

  const canvas = getSharedCanvas();
  const ctx = canvas
    ? (() => {
        canvas.width = cw;
        canvas.height = ch;
        return canvas.getContext("2d");
      })()
    : null;

  if (!canvas || !ctx) {
    shrinkSharedCanvas();
    return { dispUrl: "", mapScale, w: sw, h: sh, pad: safePad, cw, ch };
  }

  let dispUrl = "";
  try {
    const img = ctx.createImageData(cw, ch);
    const dd = img.data;
    // Always keep band / inradius <= 0.54 < 0.75 so geometryAt uses analytical gradSdRoundedRect (domeWeight = 0).
    const band = isRealistic
      ? clamp(Math.min(Math.max(sr * 0.72, inradius * 0.22), inradius * 0.54), 9, 16)
      : Math.max(10, Math.min(sr * 0.55, inradius * 0.54));
    const lipBand = Math.max(4, band * 0.48);

    for (let cy = 0; cy < ch; cy++) {
      const py = ((cy + 0.5) / ch) * totalH - safePad - hy;
      for (let cx = 0; cx < cw; cx++) {
        const px = ((cx + 0.5) / cw) * totalW - safePad - hx;
        const idx = (cy * cw + cx) * 4;

        let rByte = 128;
        let gByte = 128;
        let bByte = 0;

        // When safePad === 0, evaluate across all texels (clamping depth >= 0) so Chromium's subpixel
        // border-radius clip never bilinearly blends interior displacement against exterior neutral (128,128,0).
        const inEvalBounds = safePad === 0 || (Math.abs(px) <= hx + 1 && Math.abs(py) <= hy + 1);
        if (inEvalBounds) {
          const g = geometryAt(px, py, hx, hy, sr, band, !isRealistic);
          if (safePad === 0 || (g.d < 0.5 && g.depth > 0)) {
            let dx = 0;
            let dy = 0;
            if (isRealistic) {
              // iOS 26 cubic-Bezier convex meniscus + outer lip boost (C-infinity smooth, zero interior warp).
              // NEGATIVE outward normal pulls interior pixels outward so 100% of samples stay inside [0, w] x [0, h].
              const wRim = clamp(1 - g.e, 0, 1);
              const m = iosBezier(wRim);
              const lipT = clamp((lipBand - g.depth) / lipBand, 0, 1);
              const boost = 1 + lipT * lipT * (3 - 2 * lipT) * 0.5;
              const bend = clamp(((m * boost) / 1.5) * g.axisFade, 0, 1);
              const corner = cornerWeight(px, py, hx, hy, sr);
              const shift = bend * maxPull * (1 + 0.04 * corner);
              dx = -g.n[0] * shift;
              dy = -g.n[1] * shift;
              // Crisp-rim mask: smooth outer meniscus lip taper without a harsh blur seam.
              const crisp = smoothstep(0.38, 0.08, g.e);
              bByte = Math.round(clamp(crisp, 0, 1) * 255);
            } else {
              // Measured iOS 27 resting-corner inward fold.
              const W = Math.max(band, 0.001);
              const u = clamp(g.depth / W, 0, 1);
              const corner = cornerWeight(px, py, hx, hy, sr);
              const src = restSource(u, corner);
              let shift = g.depth < W ? src * W - g.depth : 0;
              shift = Math.max(shift, 0) * g.axisFade * clarityGain;
              dx = -g.n[0] * shift;
              dy = -g.n[1] * shift;
              const crisp = clamp((1 - u) * 0.75, 0, 1);
              bByte = Math.round(crisp * crisp * 255);
            }

            rByte = clamp(Math.round(128 + 127 * (dx / halfScale)), 0, 255);
            gByte = clamp(Math.round(128 + 127 * (dy / halfScale)), 0, 255);
          }
        }

        dd[idx] = rByte;
        dd[idx + 1] = gByte;
        dd[idx + 2] = bByte;
        // Alpha MUST stay 255 everywhere so Skia premultiplication never shifts neutral (128, 128).
        dd[idx + 3] = 255;
      }
    }

    ctx.putImageData(img, 0, 0);
    dispUrl = canvas.toDataURL("image/png");
  } finally {
    // Release the backing bitmap immediately after encoding to PNG.
    shrinkSharedCanvas();
  }

  const entry: BakedMap = { dispUrl, mapScale, w: sw, h: sh, pad: safePad, cw, ch };
  if (dispCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = dispCache.keys().next().value;
    if (oldest !== undefined) dispCache.delete(oldest);
  }
  dispCache.set(key, entry);
  return entry;
}

/** Bakes (or returns LRU-cached) the 3D specular, Fresnel, iridescent, and inner thickness rim overlay. */
export function bakeRimMap(
  w: number,
  h: number,
  radius: number,
  glass: GlassTier,
  theme: ThemeMode,
  transparencyPct = 65,
): BakedRim {
  const sw = quantizeDim(w);
  const sh = quantizeDim(h);
  const sr = Math.min(Math.max(2, Math.round(radius)), Math.floor(Math.min(sw, sh) * 0.5));
  const tBucket = Math.round(clamp(transparencyPct, 0, 100) / 10) * 10;
  const key = `${sw}x${sh}r${sr}_${glass}_${theme}_t${tBucket}`;

  const cached = rimCache.get(key);
  if (cached) {
    rimCache.delete(key);
    rimCache.set(key, cached);
    return cached;
  }

  const baseScale = adaptiveBakeScale(sw, sh);
  let cw = Math.max(2, Math.round(sw * baseScale));
  let ch = Math.max(2, Math.round(sh * baseScale));
  if (cw * ch > MAX_BAKE_PIXELS) {
    const capScale = Math.sqrt(MAX_BAKE_PIXELS / (cw * ch));
    cw = Math.max(2, Math.floor(cw * capScale));
    ch = Math.max(2, Math.floor(ch * capScale));
  }

  const canvas = getSharedCanvas();
  const ctx = canvas
    ? (() => {
        canvas.width = cw;
        canvas.height = ch;
        return canvas.getContext("2d");
      })()
    : null;

  if (!canvas || !ctx) {
    shrinkSharedCanvas();
    return { rimUrl: "", w: sw, h: sh };
  }

  const t = clamp(tBucket / 100, 0, 1);
  const isLight = theme === "light";
  const specBoost =
    glass === "realistic"
      ? (isLight ? 0.72 : 0.76) * (0.75 + 0.35 * t)
      : glass === "natural"
        ? (isLight ? 0.48 : 0.46) * (0.75 + 0.3 * t)
        : isLight
          ? 0.26
          : 0.22;

  const opts =
    glass === "realistic"
      ? {
          bevel: 4.5,
          bevelPeak: 0,
          bevelPower: 2.2,
          specular: specBoost,
          specularPower: 5.5,
          counterLight: 0.42,
          edgeLight: 1.0,
          fresnel: 0.16,
          glow: 0.04,
          innerShadow: isLight ? 0.08 : 0.14,
          ior: 1.52,
        }
      : glass === "natural"
        ? {
            bevel: 2.4,
            bevelPeak: 0.25,
            bevelPower: 2.0,
            specular: specBoost,
            specularPower: 6.0,
            counterLight: 0.85,
            edgeLight: 0.4,
            fresnel: 0.06,
            glow: 0.05,
            innerShadow: isLight ? 0.04 : 0.08,
            ior: 1.5,
          }
        : {
            bevel: 1.6,
            bevelPeak: 0.2,
            bevelPower: 2.0,
            specular: specBoost,
            specularPower: 7.0,
            counterLight: 0.5,
            edgeLight: 0.25,
            fresnel: 0.02,
            glow: 0.02,
            innerShadow: isLight ? 0.02 : 0.04,
            ior: 1.45,
          };

  let rimUrl = "";
  try {
    const img = ctx.createImageData(cw, ch);
    const dd = img.data;
    const hx = sw * 0.5;
    const hy = sh * 0.5;
    const band = glass === "realistic" ? 24 : Math.max(10, 0.6 * sr);
    const limit = Math.max(2.4 * opts.bevel, 4, opts.glow > 0 ? 0.67 * opts.bevel + 6 * opts.bevel : 0) + 2;

    for (let cy = 0; cy < ch; cy++) {
      const py = ((cy + 0.5) / ch) * sh - hy;
      for (let cx = 0; cx < cw; cx++) {
        const px = ((cx + 0.5) / cw) * sw - hx;
        const d = sdRoundedRect(px, py, hx, hy, sr);
        if (d > 0.5 || -d > limit) continue;

        const g = geometryAt(px, py, hx, hy, sr, band, glass !== "realistic");
        const cov = clamp(0.5 - g.d, 0, 1);
        if (cov <= 0) continue;

        const { light, shadow, facing } = highlightAt(g.n, g.depth, g.e, opts);
        const idx = (cy * cw + cx) * 4;

        if (light >= shadow) {
          const a = clamp((light - shadow) * cov, 0, 1);
          const v = Math.round(a * 255);
          if (v > 0) {
            if (glass === "realistic") {
              // Subtle chromatic iridescence across diagonal bevel edges
              const diag = clamp((g.n[0] * 0.65 - g.n[1] * 0.65) * 0.5 + 0.5, 0, 1);
              const irid = clamp(1 - g.depth / Math.max(opts.bevel * 1.5, 1), 0, 1) * 0.26 * (1 - Math.abs(facing) * 0.4);
              dd[idx] = Math.round(mix(255, mix(145, 210, diag), irid));
              dd[idx + 1] = Math.round(mix(255, mix(226, 165, diag), irid));
              dd[idx + 2] = 255;
            } else {
              dd[idx] = 255;
              dd[idx + 1] = 255;
              dd[idx + 2] = 255;
            }
            dd[idx + 3] = v;
          }
        } else {
          const a = clamp((shadow - light) * cov, 0, 1);
          const v = Math.round(a * 255);
          if (v > 0) {
            dd[idx] = 8;
            dd[idx + 1] = 12;
            dd[idx + 2] = 20;
            dd[idx + 3] = v;
          }
        }
      }
    }

    ctx.putImageData(img, 0, 0);
    rimUrl = canvas.toDataURL("image/png");
  } finally {
    shrinkSharedCanvas();
  }

  const entry: BakedRim = { rimUrl, w: sw, h: sh };
  if (rimCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = rimCache.keys().next().value;
    if (oldest !== undefined) rimCache.delete(oldest);
  }
  rimCache.set(key, entry);
  return entry;
}

// Dual-zone live SVG refraction engine (crisp refracted rim + frosted interior platen).

function readEnvironment(): {
  eco: boolean;
  hq: boolean;
  glass: GlassTier;
  theme: ThemeMode;
  transparencyPct: number;
} {
  if (typeof document === "undefined") {
    return { eco: false, hq: true, glass: "realistic", theme: "dark", transparencyPct: 65 };
  }
  const ds = document.documentElement.dataset;
  // Unfocused windows stay visible. Pause motion in bg-idle but keep static layers.
  const eco = ds.eco === "true";
  const hq = ds.hq !== "false";
  const glassRaw = ds.glass;
  const glass: GlassTier =
    glassRaw === "natural" || glassRaw === "soft" ? glassRaw : "realistic";
  const theme: ThemeMode = ds.theme === "light" ? "light" : "dark";
  const rawT =
    ds.glassTransparency !== undefined && ds.glassTransparency !== ""
      ? Number(ds.glassTransparency)
      : NaN;
  const transparencyPct = Number.isFinite(rawT) ? clamp(Math.round(rawT), 0, 100) : 65;
  return { eco, hq, glass, theme, transparencyPct };
}

function prefersSolidGlass(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return Boolean(
      window.matchMedia("(prefers-reduced-transparency: reduce)").matches ||
        window.matchMedia("(forced-colors: active)").matches,
    );
  } catch {
    return false;
  }
}

function bindMediaListenersOnce(): void {
  if (mediaListenersBound || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  mediaListenersBound = true;
  const onChange = () => refreshAllGlass();
  for (const query of ["(prefers-reduced-transparency: reduce)", "(forced-colors: active)"]) {
    try {
      const mql = window.matchMedia(query);
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange);
      }
    } catch {
      // Ignore stubbed environments without full MediaQueryList.
    }
  }
}

function shouldRefract(opts: GlassOptions): boolean {
  if (typeof opts.refract === "boolean") return opts.refract;
  // Dense multi-row menus & large sheets stay crisp frosted; floating bars/capsules/orbs refract live backdrop.
  return opts.tier === "capsule" || opts.tier === "orb" || opts.tier === "bar";
}

function interiorFrostSigma(tier: GlassOptions["tier"], transparencyPct: number): number {
  const t = clamp(transparencyPct / 100, 0, 1);
  if (tier === "menu") return Math.round((9.0 + 5.5 * (1 - t)) * 100) / 100;
  if (tier === "orb" || tier === "capsule") return Math.round((6.4 + 4.2 * (1 - t)) * 100) / 100;
  return Math.round((8.0 + 4.8 * (1 - t)) * 100) / 100;
}

function ensureDefs(): SVGDefsElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  let svg = document.getElementById(DEFS_SVG_ID) as SVGSVGElement | null;
  if (!svg) {
    svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("id", DEFS_SVG_ID);
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.style.position = "absolute";
    svg.style.width = "0";
    svg.style.height = "0";
    svg.style.overflow = "hidden";
    svg.style.pointerEvents = "none";
    document.body.appendChild(svg);
  }
  let defs = svg.querySelector("defs");
  if (!defs) {
    defs = document.createElementNS(SVG_NS, "defs");
    svg.appendChild(defs);
  }
  return defs;
}

function createLensFilter(meta: SurfaceMeta, chromatic: boolean): boolean {
  const defs = ensureDefs();
  if (!defs) return false;
  removeFilterElement(meta.id);

  const filter = document.createElementNS(SVG_NS, "filter");
  filter.setAttribute("id", meta.id);
  filter.setAttribute("x", "0");
  filter.setAttribute("y", "0");
  filter.setAttribute("width", "100%");
  filter.setAttribute("height", "100%");
  filter.setAttribute("filterUnits", "userSpaceOnUse");
  filter.setAttribute("primitiveUnits", "userSpaceOnUse");
  filter.setAttribute("color-interpolation-filters", "sRGB");

  // 1. Baked displacement & crisp-rim LUT (R=dx, G=dy, B=crispRimMask, A=255)
  const image = document.createElementNS(SVG_NS, "feImage");
  image.setAttribute("result", "map");
  image.setAttribute("x", "0");
  image.setAttribute("y", "0");
  image.setAttribute("preserveAspectRatio", "none");
  filter.appendChild(image);

  // 2. Soft pre-polish prevents sharp glyph barcode streaking at the refracted edge.
  const preBlur = document.createElementNS(SVG_NS, "feGaussianBlur");
  preBlur.setAttribute("in", "SourceGraphic");
  preBlur.setAttribute("stdDeviation", "1.0");
  preBlur.setAttribute("edgeMode", "duplicate");
  preBlur.setAttribute("result", "pre");
  filter.appendChild(preBlur);

  let dispR: SVGFEDisplacementMapElement | null = null;
  let dispG: SVGFEDisplacementMapElement;
  let dispB: SVGFEDisplacementMapElement | null = null;

  if (chromatic) {
    // 3B. Real crown-glass R/G/B dispersion at the curved rim (zero shift in flat interior).
    dispR = document.createElementNS(SVG_NS, "feDisplacementMap");
    dispR.setAttribute("in", "pre");
    dispR.setAttribute("in2", "map");
    dispR.setAttribute("xChannelSelector", "R");
    dispR.setAttribute("yChannelSelector", "G");
    dispR.setAttribute("result", "dR");
    const mR = document.createElementNS(SVG_NS, "feColorMatrix");
    mR.setAttribute("in", "dR");
    mR.setAttribute("type", "matrix");
    mR.setAttribute("values", "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0");
    mR.setAttribute("result", "cR");

    dispG = document.createElementNS(SVG_NS, "feDisplacementMap");
    dispG.setAttribute("in", "pre");
    dispG.setAttribute("in2", "map");
    dispG.setAttribute("xChannelSelector", "R");
    dispG.setAttribute("yChannelSelector", "G");
    dispG.setAttribute("result", "dG");
    const mG = document.createElementNS(SVG_NS, "feColorMatrix");
    mG.setAttribute("in", "dG");
    mG.setAttribute("type", "matrix");
    mG.setAttribute("values", "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0");
    mG.setAttribute("result", "cG");

    dispB = document.createElementNS(SVG_NS, "feDisplacementMap");
    dispB.setAttribute("in", "pre");
    dispB.setAttribute("in2", "map");
    dispB.setAttribute("xChannelSelector", "R");
    dispB.setAttribute("yChannelSelector", "G");
    dispB.setAttribute("result", "dB");
    const mB = document.createElementNS(SVG_NS, "feColorMatrix");
    mB.setAttribute("in", "dB");
    mB.setAttribute("type", "matrix");
    mB.setAttribute("values", "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0");
    mB.setAttribute("result", "cB");

    const blendRG = document.createElementNS(SVG_NS, "feBlend");
    blendRG.setAttribute("in", "cR");
    blendRG.setAttribute("in2", "cG");
    blendRG.setAttribute("mode", "screen");
    blendRG.setAttribute("result", "cRG");

    const blendRGB = document.createElementNS(SVG_NS, "feBlend");
    blendRGB.setAttribute("in", "cRG");
    blendRGB.setAttribute("in2", "cB");
    blendRGB.setAttribute("mode", "screen");
    blendRGB.setAttribute("result", "refracted");

    filter.appendChild(dispR);
    filter.appendChild(mR);
    filter.appendChild(dispG);
    filter.appendChild(mG);
    filter.appendChild(dispB);
    filter.appendChild(mB);
    filter.appendChild(blendRG);
    filter.appendChild(blendRGB);
  } else {
    // 3A. Clean single-pass convex Snell refraction.
    dispG = document.createElementNS(SVG_NS, "feDisplacementMap");
    dispG.setAttribute("in", "pre");
    dispG.setAttribute("in2", "map");
    dispG.setAttribute("xChannelSelector", "R");
    dispG.setAttribute("yChannelSelector", "G");
    dispG.setAttribute("result", "refracted");
    filter.appendChild(dispG);
  }

  // 4. Calm interior platen frost for crisp text legibility (reads directly from pre-polish to avoid double-refraction muddiness).
  const frostBlur = document.createElementNS(SVG_NS, "feGaussianBlur");
  frostBlur.setAttribute("in", "pre");
  frostBlur.setAttribute("edgeMode", "duplicate");
  frostBlur.setAttribute("result", "frosted");
  filter.appendChild(frostBlur);

  // 5. Extract Blue channel of map -> Alpha mask (1 at outer meniscus lip, 0 in center).
  const rimMask = document.createElementNS(SVG_NS, "feColorMatrix");
  rimMask.setAttribute("in", "map");
  rimMask.setAttribute("type", "matrix");
  rimMask.setAttribute("values", "0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0");
  rimMask.setAttribute("result", "rimMask");
  filter.appendChild(rimMask);

  // 6. Composite crisp refracted rim OVER softly frosted interior.
  const crispRim = document.createElementNS(SVG_NS, "feComposite");
  crispRim.setAttribute("in", "refracted");
  crispRim.setAttribute("in2", "rimMask");
  crispRim.setAttribute("operator", "in");
  crispRim.setAttribute("result", "crispRim");
  filter.appendChild(crispRim);

  const merged = document.createElementNS(SVG_NS, "feComposite");
  merged.setAttribute("in", "crispRim");
  merged.setAttribute("in2", "frosted");
  merged.setAttribute("operator", "over");
  merged.setAttribute("result", "merged");
  filter.appendChild(merged);

  // 7. Calibrated iOS optical vibrance matrix (luminous blues/reds, calm greens, zero neon skin tones).
  const vibrance = document.createElementNS(SVG_NS, "feColorMatrix");
  vibrance.setAttribute("in", "merged");
  vibrance.setAttribute("type", "matrix");
  vibrance.setAttribute("values", vibranceMatrixValues("dark"));
  filter.appendChild(vibrance);

  defs.appendChild(filter);
  meta.lensFilter = filter;
  meta.lensImage = image;
  meta.lensDispG = dispG;
  meta.lensDispR = dispR;
  meta.lensDispB = dispB;
  meta.lensFrostBlur = frostBlur;
  meta.lensVibrance = vibrance;
  meta.lensChromatic = chromatic;
  return true;
}

/** Calibrated iOS optical vibrance matrix blended at 15% (dark) / 11% (light) from iOSExp AGSL. */
function vibranceMatrixValues(theme: ThemeMode): string {
  if (theme === "light") {
    return "1.1838 -0.1220 -0.0123 0 0.0015  -0.0362 1.0981 -0.0123 0 0.0015  -0.0363 -0.1220 1.2077 0 0.0015  0 0 0 1 0";
  }
  return "1.2506 -0.1663 -0.0168 0 0.0020  -0.0494 1.1337 -0.0168 0 0.0020  -0.0495 -0.1663 1.2832 0 0.0020  0 0 0 1 0";
}

/** Pure SVG backdrop-filter URL (spatial blur & calibrated vibrance run inside the single SVG filter pass). */
function lensFilterString(meta: SurfaceMeta): string {
  return `url(#${meta.id})`;
}

function readLensSize(node: HTMLElement, entry?: ResizeObserverEntry): { w: number; h: number } {
  const box = entry?.borderBoxSize?.[0];
  if (box && box.inlineSize > 0 && box.blockSize > 0) {
    return { w: box.inlineSize, h: box.blockSize };
  }
  const ow = (node as HTMLElement & { offsetWidth?: number }).offsetWidth ?? 0;
  const oh = (node as HTMLElement & { offsetHeight?: number }).offsetHeight ?? 0;
  if (ow > 0 && oh > 0) {
    return { w: ow, h: oh };
  }
  const rect = node.getBoundingClientRect();
  return { w: rect.width, h: rect.height };
}

function lensSizeOk(w: number, h: number): boolean {
  return w >= 8 && h >= 8 && w <= MAX_LENS_W && h <= MAX_LENS_H && w * h <= MAX_LENS_PIXELS;
}

/** Removes active lens DOM/CSS while keeping ResizeObserver attached for transient 0x0 mounts. */
function clearLensVisuals(node: HTMLElement, meta: SurfaceMeta): void {
  node.removeAttribute("data-lensing");
  node.style.removeProperty("--lg-filter");
  if (meta.lensFilter) {
    removeFilterElement(meta.id);
    meta.lensFilter = null;
    meta.lensImage = null;
    meta.lensDispG = null;
    meta.lensDispR = null;
    meta.lensDispB = null;
    meta.lensFrostBlur = null;
    meta.lensVibrance = null;
    meta.lensChromatic = false;
  }
  meta.lensKey = "";
  meta.lensW = 0;
  meta.lensH = 0;
}

function unobserveLensNode(node: HTMLElement | null, meta: SurfaceMeta): void {
  if (!meta.lensObserved) return;
  meta.lensObserved = false;
  observedLensMetas.delete(meta);
  if (node) {
    sharedLensObserver?.unobserve(node);
  }
  if (observedLensMetas.size === 0 && sharedLensObserver) {
    sharedLensObserver.disconnect();
    sharedLensObserver = null;
  }
}

/** Fully tears down lens visuals AND detaches from the shared ResizeObserver. */
function clearLens(node: HTMLElement, meta: SurfaceMeta): void {
  unobserveLensNode(node, meta);
  clearLensVisuals(node, meta);
}

function updateLensGeometry(
  meta: SurfaceMeta,
  w: number,
  h: number,
  map: BakedMap,
  frostSigma: number,
  theme: ThemeMode,
): void {
  const image = meta.lensImage;
  const dispG = meta.lensDispG;
  const frostBlur = meta.lensFrostBlur;
  if (!image || !dispG || !frostBlur) return;
  const rw = String(Math.round(w * 100) / 100);
  const rh = String(Math.round(h * 100) / 100);
  if (meta.lensFilter) {
    meta.lensFilter.setAttribute("width", rw);
    meta.lensFilter.setAttribute("height", rh);
  }
  image.setAttribute("href", map.dispUrl);
  image.setAttributeNS(XLINK_NS, "xlink:href", map.dispUrl);
  image.setAttribute("x", "0");
  image.setAttribute("y", "0");
  image.setAttribute("width", rw);
  image.setAttribute("height", rh);
  dispG.setAttribute("scale", String(map.mapScale));
  if (meta.lensDispR && meta.lensDispB) {
    // Delicate sub-pixel crown-glass dispersion: <=0.6px prism edge, zero CRT fringing on text.
    const spread = theme === "light" ? 0.03 : 0.035;
    meta.lensDispR.setAttribute("scale", String(Math.round(map.mapScale * (1 - spread) * 100) / 100));
    meta.lensDispB.setAttribute("scale", String(Math.round(map.mapScale * (1 + spread) * 100) / 100));
  }
  frostBlur.setAttribute("stdDeviation", String(frostSigma));
  if (meta.lensVibrance) {
    meta.lensVibrance.setAttribute("values", vibranceMatrixValues(theme));
  }
  meta.lensW = w;
  meta.lensH = h;
}

function ensureLensObserver(node: HTMLElement, meta: SurfaceMeta): void {
  if (meta.lensObserved || typeof ResizeObserver === "undefined") return;
  if (!sharedLensObserver) {
    sharedLensObserver = new ResizeObserver((entries) => {
      const env = readEnvironment();
      for (const entry of entries) {
        const target = entry.target as HTMLElement;
        const targetMeta = registry.get(target);
        if (!targetMeta) continue;
        if (
          targetMeta.opts.disabled ||
          env.eco ||
          !env.hq ||
          env.transparencyPct === 0 ||
          !shouldRefract(targetMeta.opts) ||
          env.glass !== "realistic" ||
          prefersSolidGlass() ||
          !supportsSvgBackdrop()
        ) {
          clearLens(target, targetMeta);
          continue;
        }
        const { w, h } = readLensSize(target, entry);
        if (!lensSizeOk(w, h)) {
          // Keep observer alive so hidden/collapsed elements reactivate once laid out.
          clearLensVisuals(target, targetMeta);
          continue;
        }
        if (targetMeta.lensFilter && Math.abs(targetMeta.lensW - w) < 0.5 && Math.abs(targetMeta.lensH - h) < 0.5) continue;
        applyLens(target, targetMeta, env, entry);
      }
    });
  }
  sharedLensObserver.observe(node);
  observedLensMetas.add(meta);
  meta.lensObserved = true;
}

function applyLens(
  node: HTMLElement,
  meta: SurfaceMeta,
  env: { eco: boolean; hq: boolean; glass: GlassTier; theme: ThemeMode; transparencyPct: number },
  entry?: ResizeObserverEntry,
): void {
  if (
    meta.opts.disabled ||
    env.eco ||
    !env.hq ||
    env.transparencyPct === 0 ||
    !shouldRefract(meta.opts) ||
    env.glass !== "realistic" ||
    prefersSolidGlass() ||
    !supportsSvgBackdrop()
  ) {
    clearLens(node, meta);
    return;
  }

  ensureLensObserver(node, meta);
  const { w, h } = readLensSize(node, entry);
  if (!lensSizeOk(w, h)) {
    clearLensVisuals(node, meta);
    return;
  }

  const radius = Math.max(2, meta.opts.radius ?? 20);
  const chromatic = Boolean(meta.opts.chromatic);
  const qStep = Math.min(w, h) <= 64 ? 4 : SHAPE_STEP;
  const qW = Math.max(qStep, Math.round(w / qStep) * qStep);
  const qH = Math.max(qStep, Math.round(h / qStep) * qStep);
  const tBucket = Math.round(clamp(env.transparencyPct, 0, 100) / 10) * 10;
  const frostSigma = interiorFrostSigma(meta.opts.tier, env.transparencyPct);
  const lensKey = `${qW}x${qH}r${Math.round(radius)}_t${tBucket}_${chromatic ? "c" : "p"}`;

  if (meta.lensFilter && meta.lensChromatic === chromatic && meta.lensKey === lensKey) {
    // Fast path: update frost sigma / dispersion / CSS filter / exact size in place without tearing down <filter>.
    if (Math.abs(meta.lensW - w) >= 0.5 || Math.abs(meta.lensH - h) >= 0.5) {
      const map = bakeDisplacementMap(w, h, radius, true, 0, env.transparencyPct);
      if (map.dispUrl) updateLensGeometry(meta, w, h, map, frostSigma, env.theme);
    } else {
      if (meta.lensFrostBlur) meta.lensFrostBlur.setAttribute("stdDeviation", String(frostSigma));
      if (meta.lensVibrance) meta.lensVibrance.setAttribute("values", vibranceMatrixValues(env.theme));
      if (meta.lensDispR && meta.lensDispB && meta.lensDispG) {
        const baseScale = Number(meta.lensDispG.getAttribute("scale")) || 0;
        if (baseScale > 0) {
          const spread = env.theme === "light" ? 0.03 : 0.035;
          meta.lensDispR.setAttribute("scale", String(Math.round(baseScale * (1 - spread) * 100) / 100));
          meta.lensDispB.setAttribute("scale", String(Math.round(baseScale * (1 + spread) * 100) / 100));
        }
      }
    }
    node.setAttribute("data-lensing", "on");
    node.style.setProperty("--lg-filter", lensFilterString(meta));
    return;
  }

  const map = bakeDisplacementMap(w, h, radius, true, 0, env.transparencyPct);
  if (!map.dispUrl) {
    clearLensVisuals(node, meta);
    return;
  }
  if (!meta.lensFilter || meta.lensChromatic !== chromatic) {
    if (!createLensFilter(meta, chromatic)) {
      clearLensVisuals(node, meta);
      return;
    }
  }
  updateLensGeometry(meta, w, h, map, frostSigma, env.theme);
  meta.lensKey = lensKey;
  node.setAttribute("data-lensing", "on");
  node.style.setProperty("--lg-filter", lensFilterString(meta));
}

function clearSurfaceFilter(node: HTMLElement, meta: SurfaceMeta): void {
  node.removeAttribute("data-glass-active");
  node.removeAttribute("data-glass-tier");
  node.removeAttribute("data-glass-chromatic");
  node.removeAttribute("data-rim");
  node.style.removeProperty("--lg-rim-url");
  clearLens(node, meta);
  if (meta.lastKey) {
    removeFilterElement(meta.id);
    meta.lastKey = "";
  }
  meta.lastRimKey = "";
  meta.lastStateKey = "";
}

function updateSurface(node: HTMLElement): void {
  const meta = registry.get(node);
  if (!meta) return;

  const env = readEnvironment();
  const { eco, hq, glass, theme, transparencyPct } = env;
  if (meta.opts.disabled || eco || !hq || transparencyPct === 0) {
    if (meta.lastStateKey === "off") return;
    clearSurfaceFilter(node, meta);
    meta.lastStateKey = "off";
    return;
  }

  const tier = meta.opts.tier ?? "surface";
  const chromatic = Boolean(meta.opts.chromatic && glass === "realistic");
  const refract = shouldRefract(meta.opts);
  const solidPref = prefersSolidGlass() ? "1" : "0";
  const lensPart = refract ? `|${glass}|${theme}|${transparencyPct}|${solidPref}|${Math.round(meta.opts.radius ?? 20)}` : "";
  const stateKey = `on|${tier}|${chromatic ? "1" : "0"}|${refract ? "1" : "0"}${lensPart}`;
  if (meta.lastStateKey === stateKey) return;
  meta.lastStateKey = stateKey;

  node.removeAttribute("data-rim");
  node.style.removeProperty("--lg-rim-url");
  if (meta.lastKey) {
    removeFilterElement(meta.id);
    meta.lastKey = "";
  }
  meta.lastRimKey = "";

  node.setAttribute("data-glass-active", "on");
  node.setAttribute("data-glass-tier", tier);
  if (chromatic) {
    node.setAttribute("data-glass-chromatic", "on");
  } else {
    node.removeAttribute("data-glass-chromatic");
  }
  applyLens(node, meta, env);
}

function forEachSurface(visit: (node: HTMLElement, meta: SurfaceMeta) => void): void {
  for (const [meta, ref] of surfaceRefs) {
    const node = ref.deref();
    if (!node) {
      unobserveLensNode(null, meta);
      removeFilterElement(meta.id);
      surfaceRefs.delete(meta);
      continue;
    }
    visit(node, meta);
  }
}

/** Svelte 5 action attaching dual-zone Liquid Glass optical lensing and state metadata. */
export function liquidGlass(
  node: HTMLElement,
  opts: GlassOptions = {},
): { update(next?: GlassOptions): void; destroy(): void } {
  bindMediaListenersOnce();
  const existing = registry.get(node);
  if (existing) {
    clearSurfaceFilter(node, existing);
    registry.delete(node);
    surfaceRefs.delete(existing);
  }
  const id = `ox-lg-f-${++idCounter}`;
  const meta: SurfaceMeta = {
    id,
    opts: { ...opts },
    lastKey: "",
    lastRimKey: "",
    lastStateKey: "",
    lensKey: "",
    lensChromatic: false,
    lensFilter: null,
    lensImage: null,
    lensDispG: null,
    lensDispR: null,
    lensDispB: null,
    lensFrostBlur: null,
    lensVibrance: null,
    lensObserved: false,
    lensW: 0,
    lensH: 0,
  };
  registry.set(node, meta);
  surfaceRefs.set(meta, new WeakRef(node));

  updateSurface(node);

  return {
    update(next: GlassOptions = {}) {
      if (registry.get(node) !== meta) return;
      meta.opts = { ...next };
      updateSurface(node);
    },
    destroy() {
      surfaceRefs.delete(meta);
      if (registry.get(node) !== meta) return;
      clearSurfaceFilter(node, meta);
      registry.delete(node);
    },
  };
}

/** Drops cached maps and shrinks the shared canvas without changing mounted surfaces. */
export function trimGlassCaches(): void {
  dispCache.clear();
  rimCache.clear();
  shrinkSharedCanvas();
}

/** Re-evaluates every mounted Liquid Glass surface (e.g. after theme/tier/eco/transparency changes). */
export function refreshAllGlass(): void {
  forEachSurface(updateSurface);
}

/** Evicts cached displacement & rim maps, clears active states, and shrinks the shared canvas. */
export function evictAllGlass(): void {
  trimGlassCaches();
  forEachSurface(clearSurfaceFilter);
  if (sharedLensObserver) {
    sharedLensObserver.disconnect();
    sharedLensObserver = null;
  }
  observedLensMetas.clear();
  const defsSvg = typeof document !== "undefined" ? document.getElementById(DEFS_SVG_ID) : null;
  const defs = defsSvg?.querySelector("defs");
  if (defs) {
    while (defs.firstChild) defs.removeChild(defs.firstChild);
  }
}

/** @internal Exposed for deterministic unit assertions on LRU size and canvas dimensions. */
export function _getGlassCacheSize(): number {
  return dispCache.size;
}
