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
};

const DEFS_SVG_ID = "project-alpha-lg-defs";
const SHAPE_STEP = 8;
const MAX_CACHE_ENTRIES = 8;
const MAX_BAKE_PIXELS = 240_000;
const LIGHT_DIR = { x: -0.35, y: -0.94 } as const;

const LIGHT_OPACITY = [0, 0.435, 31, 0.514, 50, 0.565, 62, 0.6, 100, 0.733] as const;
const DARK_OPACITY = [0, 0.416, 29, 0.439, 50, 0.451, 62, 0.51, 86, 0.655, 100, 0.737] as const;

const dispCache = new Map<string, BakedMap>();
const rimCache = new Map<string, BakedRim>();
const registry = new WeakMap<HTMLElement, SurfaceMeta>();
const surfaceRefs = new Map<SurfaceMeta, WeakRef<HTMLElement>>();

let idCounter = 0;
let sharedCanvas: HTMLCanvasElement | null = null;
let cachedCssRef: unknown = null;
let cachedSvgSupport = false;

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

/** Whether the runtime supports SVG backdrop-filter URLs and 2D canvas baking. */
export function supportsSvgBackdrop(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") return false;
  if (cachedCssRef === CSS) return cachedSvgSupport;
  if (
    !CSS.supports("backdrop-filter", "url(#project-alpha-lg)") &&
    !CSS.supports("-webkit-backdrop-filter", "url(#project-alpha-lg)")
  ) {
    cachedCssRef = CSS;
    cachedSvgSupport = false;
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const ok = Boolean(canvas && typeof canvas.getContext === "function" && canvas.getContext("2d"));
    cachedCssRef = CSS;
    cachedSvgSupport = ok;
    return ok;
  } catch {
    cachedCssRef = CSS;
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
  if (totalW <= 240 && totalH <= 240) return 1.0;
  if (totalW <= 560 && totalH <= 560) return 0.5;
  return 0.35;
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
  const sw = quantizeDim(w);
  const sh = quantizeDim(h);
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
  const clarityGain = 0.68 + 0.52 * t;
  const maxShift = (isRealistic ? 28 : 16) * clarityGain;
  const mapScale = Math.max(1, 2 * Math.ceil(maxShift + 0.5));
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
    const hx = sw * 0.5;
    const hy = sh * 0.5;
    const band = isRealistic
      ? Math.min(28, Math.max(14, 0.72 * sr))
      : Math.max(12, Math.min(sr * 0.6, Math.min(hx, hy)));
    const rimMax = Math.max(snellShift(bevelSlope(0, 2.2), 1.52), 1e-4);
    const sizeScale = clamp((Math.min(sw, sh) - 56) / 264, 0, 1);
    const lensDepth = (isRealistic ? 16 : 12) * mix(0.85, 1.25, sizeScale) * clarityGain;

    for (let cy = 0; cy < ch; cy++) {
      const py = ((cy + 0.5) / ch) * totalH - safePad - hy;
      for (let cx = 0; cx < cw; cx++) {
        const px = ((cx + 0.5) / cw) * totalW - safePad - hx;
        const idx = (cy * cw + cx) * 4;

        let rByte = 128;
        let gByte = 128;
        let bByte = 0;

        if (Math.abs(px) <= hx + 1 && Math.abs(py) <= hy + 1) {
          const g = geometryAt(px, py, hx, hy, sr, band, !isRealistic);
          if (g.d < 0.5 && g.depth > 0) {
            let dx = 0;
            let dy = 0;
            if (isRealistic) {
              // Outward Snell deviation compresses surrounding backdrop into the rim bevel.
              const slope = bevelSlope(g.e, 2.2);
              let bend = snellShift(slope, 1.52) / rimMax;
              bend *= smoothstep(1.0, 0.75, g.e) * g.axisFade * smoothstep(0, 1.5, g.depth);
              bend = clamp(bend, 0, 1);
              dx = g.n[0] * bend * lensDepth;
              dy = g.n[1] * bend * lensDepth;
              const crisp = (1 - g.e) * (1 - g.e);
              bByte = Math.round(clamp(crisp, 0, 1) * 255);
            } else {
              // Measured iOS 27 resting-corner inward fold.
              const W = Math.max(band, 0.001);
              const u = clamp(g.depth / W, 0, 1);
              const corner = cornerWeight(px, py, hx, hy, sr);
              const src = restSource(u, corner);
              let shift = g.depth < W ? src * W - g.depth : 0;
              shift = Math.max(shift, 0) * g.axisFade * smoothstep(0, 1.5, g.depth) * clarityGain;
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

// GPU-composited backdrop-filter + resolution-independent vector specular bevel runs without SVG feImage overrides.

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

function clearSurfaceFilter(node: HTMLElement, meta: SurfaceMeta): void {
  node.removeAttribute("data-glass-active");
  node.removeAttribute("data-glass-tier");
  node.removeAttribute("data-glass-chromatic");
  node.removeAttribute("data-lensing");
  node.removeAttribute("data-rim");
  node.style.removeProperty("--lg-filter");
  node.style.removeProperty("--lg-rim-url");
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

  const { eco, hq, glass, transparencyPct } = readEnvironment();
  if (meta.opts.disabled || eco || !hq || transparencyPct === 0) {
    if (meta.lastStateKey === "off") return;
    clearSurfaceFilter(node, meta);
    meta.lastStateKey = "off";
    return;
  }

  const tier = meta.opts.tier ?? "surface";
  const chromatic = Boolean(meta.opts.chromatic && glass === "realistic");
  const stateKey = `on|${tier}|${chromatic ? "1" : "0"}`;
  if (meta.lastStateKey === stateKey) return;
  meta.lastStateKey = stateKey;

  node.removeAttribute("data-lensing");
  node.removeAttribute("data-rim");
  node.style.removeProperty("--lg-filter");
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
}

function forEachSurface(visit: (node: HTMLElement, meta: SurfaceMeta) => void): void {
  for (const [meta, ref] of surfaceRefs) {
    const node = ref.deref();
    if (!node) {
      removeFilterElement(meta.id);
      surfaceRefs.delete(meta);
      continue;
    }
    visit(node, meta);
  }
}

/** Svelte 5 action attaching GPU-composited Liquid Glass state and optical edge metadata. */
export function liquidGlass(
  node: HTMLElement,
  opts: GlassOptions = {},
): { update(next?: GlassOptions): void; destroy(): void } {
  const existing = registry.get(node);
  if (existing) {
    clearSurfaceFilter(node, existing);
    registry.delete(node);
    surfaceRefs.delete(existing);
  }
  const id = `ox-lg-f-${++idCounter}`;
  const meta: SurfaceMeta = { id, opts: { ...opts }, lastKey: "", lastRimKey: "", lastStateKey: "" };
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
