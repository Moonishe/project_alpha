/**
 * Oxigram Liquid Glass optical engine: Snell-law edge refraction maps baked
 * on a single shared offscreen canvas (CSS px, LRU-cached), paired with
 * per-element userSpaceOnUse SVG filters inside `#oxigram-lg-defs`.
 */

export type GlassOptions = {
  radius?: number;
  chromatic?: boolean;
  tier?: "capsule" | "orb" | "menu";
  disabled?: boolean;
};

type GlassTier = "realistic" | "natural" | "soft";
type ThemeMode = "dark" | "light";

type BakedMap = {
  dispUrl: string;
  mapScale: number;
  w: number;
  h: number;
  cw: number;
  ch: number;
};

type SurfaceMeta = {
  id: string;
  opts: GlassOptions;
  lastKey: string;
};

const SVG_NS = "http://www.w3.org/2000/svg";
const DEFS_SVG_ID = "oxigram-lg-defs";
const SHAPE_STEP = 8;
const MAX_CACHE_ENTRIES = 8;
const MAX_BAKE_PIXELS = 120_000;
const RESIZE_DEBOUNCE_MS = 180;
const DPI_GUARD_MIN_DPR = 1.75;
const DPI_GUARD_MAX_WIDTH = 300;
const MAX_LENS_WIDTH = 420;
const MAX_LENS_HEIGHT = 120;
/** Max RGB channel scale offset in px for subtle chromatic dispersion. */
const CHROMATIC_HALF_SPREAD = 1.1; // total R-B spread = 2.2px <= 2.5px

const dispCache = new Map<string, BakedMap>();
const registry = new Map<HTMLElement, SurfaceMeta>();
const pendingResize = new Set<HTMLElement>();

let idCounter = 0;
let sharedCanvas: HTMLCanvasElement | null = null;
let ro: ResizeObserver | null = null;
let roTimer: ReturnType<typeof setTimeout> | null = null;
let cachedCssRef: unknown = null;
let cachedSvgSupport = false;

/** Signed distance to a rounded rectangle centered at the origin with half-extents (hx, hy) and corner radius r. */
export function sdRoundedRect(px: number, py: number, hx: number, hy: number, r: number): number {
  const qx = Math.abs(px) - (hx - r);
  const qy = Math.abs(py) - (hy - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Outward unit normal of the rounded rectangle's smoothed SDF at (px, py). */
export function gradSdRoundedRect(
  px: number,
  py: number,
  hx: number,
  hy: number,
  gradRadius: number,
): [number, number] {
  const sxSign = px < 0 ? -1 : 1;
  const sySign = py < 0 ? -1 : 1;
  const gqx = Math.abs(px) - (hx - gradRadius);
  const gqy = Math.abs(py) - (hy - gradRadius);
  if (gqx > 0 || gqy > 0) {
    const mx = Math.max(gqx, 0);
    const my = Math.max(gqy, 0);
    const len = Math.hypot(mx, my) || 1;
    return [(sxSign * mx) / len, (sySign * my) / len];
  }
  return gqx > gqy ? [sxSign, 0] : [0, sySign];
}

/** Snell-law circular bevel profile blended with C2 quintic smootherstep over normalized rim depth x in [0, 1]. */
export function circleMap(x: number): number {
  const clamped = Math.max(0, Math.min(1, x));
  const circleBevel = 1 - Math.sqrt(Math.max(0, 1 - clamped * clamped));
  const smoother = clamped * clamped * clamped * (clamped * (clamped * 6 - 15) + 10);
  return Math.max(0, Math.min(1, circleBevel * 0.6 + smoother * 0.4));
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

/** Whether the runtime supports SVG backdrop-filter URLs and 2D canvas baking. */
export function supportsSvgBackdrop(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") return false;
  if (cachedCssRef === CSS) return cachedSvgSupport;
  if (
    !CSS.supports("backdrop-filter", "url(#oxigram-lg)") &&
    !CSS.supports("-webkit-backdrop-filter", "url(#oxigram-lg)")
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

function ensureDefs(): SVGDefsElement | null {
  if (typeof document === "undefined") return null;
  let svg = document.getElementById(DEFS_SVG_ID) as SVGSVGElement | null;
  if (!svg) {
    svg = document.createElementNS(SVG_NS, "svg") as SVGSVGElement;
    svg.setAttribute("id", DEFS_SVG_ID);
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    svg.style.position = "absolute";
    svg.style.width = "0";
    svg.style.height = "0";
    svg.style.overflow = "hidden";
    svg.style.pointerEvents = "none";
    const host = document.body ?? document.documentElement;
    host?.appendChild(svg);
  }
  let defs = svg.querySelector("defs") as SVGDefsElement | null;
  if (!defs) {
    defs = document.createElementNS(SVG_NS, "defs") as SVGDefsElement;
    svg.appendChild(defs);
  }
  return defs;
}

function removeFilterElement(filterId: string): void {
  if (typeof document === "undefined") return;
  const el = document.getElementById(filterId);
  if (el && el.parentNode) el.parentNode.removeChild(el);
}

/** Builds a single-pass 5x4 feColorMatrix folding saturation + brightness for the active theme. */
function colorMatrixValues(theme: ThemeMode, isRealistic: boolean): string {
  const s = theme === "light" ? (isRealistic ? 1.45 : 1.3) : isRealistic ? 1.85 : 1.55;
  const b = theme === "light" ? (isRealistic ? 0.97 : 0.98) : isRealistic ? 1.08 : 1.04;
  const rw = 0.2126;
  const gw = 0.7152;
  const bw = 0.0722;
  const m00 = ((rw + (1 - rw) * s) * b).toFixed(4);
  const m01 = ((gw - gw * s) * b).toFixed(4);
  const m02 = ((bw - bw * s) * b).toFixed(4);
  const m10 = ((rw - rw * s) * b).toFixed(4);
  const m11 = ((gw + (1 - gw) * s) * b).toFixed(4);
  const m12 = ((bw - bw * s) * b).toFixed(4);
  const m20 = ((rw - rw * s) * b).toFixed(4);
  const m21 = ((gw - gw * s) * b).toFixed(4);
  const m22 = ((bw + (1 - bw) * s) * b).toFixed(4);
  return `${m00} ${m01} ${m02} 0 0  ${m10} ${m11} ${m12} 0 0  ${m20} ${m21} ${m22} 0 0  0 0 0 1 0`;
}

/** Bakes (or returns LRU-cached) a CSS-px displacement map PNG data URL. */
export function bakeDisplacementMap(w: number, h: number, radius: number, isRealistic: boolean): BakedMap {
  const sw = quantizeDim(w);
  const sh = quantizeDim(h);
  const sr = Math.min(Math.max(2, Math.round(radius)), Math.floor(Math.min(sw, sh) * 0.5));
  const key = `${sw}x${sh}r${sr}_${isRealistic ? "real" : "nat"}`;

  const cached = dispCache.get(key);
  if (cached) {
    dispCache.delete(key);
    dispCache.set(key, cached);
    return cached;
  }

  // Scale 1.0x for <=200px in CSS px, else 0.5x; never multiplied by DPR.
  const baseScale = sw <= 200 && sh <= 200 ? 1.0 : 0.5;
  let cw = Math.max(2, Math.round(sw * baseScale));
  let ch = Math.max(2, Math.round(sh * baseScale));
  if (cw * ch > MAX_BAKE_PIXELS) {
    const capScale = Math.sqrt(MAX_BAKE_PIXELS / (cw * ch));
    cw = Math.max(2, Math.floor(cw * capScale));
    ch = Math.max(2, Math.floor(ch * capScale));
  }

  const maxShift = isRealistic ? 28 : 16;
  const mapScale = computeMapScale(isRealistic);
  const halfScale = mapScale * 0.5;

  const canvas = getSharedCanvas();
  const ctx = canvas ? (() => {
    canvas.width = cw;
    canvas.height = ch;
    return canvas.getContext("2d");
  })() : null;

  if (!canvas || !ctx) {
    shrinkSharedCanvas();
    return { dispUrl: "", mapScale, w: sw, h: sh, cw, ch };
  }

  let dispUrl = "";
  try {
    const img = ctx.createImageData(cw, ch);
    const dd = img.data;
    const hx = sw * 0.5;
    const hy = sh * 0.5;
    const band = isRealistic
      ? Math.min(24, Math.max(12, 0.7 * sr))
      : Math.min(20, Math.max(10, 0.55 * sr));
    const gradRadius = Math.min(sr * 1.5, Math.min(hx, hy));

    for (let cy = 0; cy < ch; cy++) {
      const py = ((cy + 0.5) / ch) * sh - hy;
      for (let cx = 0; cx < cw; cx++) {
        const px = ((cx + 0.5) / cw) * sw - hx;
        const idx = (cy * cw + cx) * 4;
        const distFromEdge = -sdRoundedRect(px, py, hx, hy, sr);

        let rByte = 128;
        let gByte = 128;
        if (distFromEdge > 0 && distFromEdge < band) {
          const [gx, gy] = gradSdRoundedRect(px, py, hx, hy, gradRadius);
          const bevel = circleMap(1 - distFromEdge / band);
          const shift = bevel * maxShift;
          const dx = -gx * shift;
          const dy = -gy * shift;
          rByte = Math.max(0, Math.min(255, Math.round(128 + 127 * (dx / halfScale))));
          gByte = Math.max(0, Math.min(255, Math.round(128 + 127 * (dy / halfScale))));
        }

        dd[idx] = rByte;
        dd[idx + 1] = gByte;
        dd[idx + 2] = 128;
        dd[idx + 3] = 255;
      }
    }

    ctx.putImageData(img, 0, 0);
    dispUrl = canvas.toDataURL("image/png");
  } finally {
    // Release the backing bitmap immediately after encoding to PNG.
    shrinkSharedCanvas();
  }

  const entry: BakedMap = { dispUrl, mapScale, w: sw, h: sh, cw, ch };
  if (dispCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = dispCache.keys().next().value;
    if (oldest !== undefined) dispCache.delete(oldest);
  }
  dispCache.set(key, entry);
  return entry;
}

function buildSvgFilter(
  filterId: string,
  w: number,
  h: number,
  dispUrl: string,
  mapScale: number,
  chromatic: boolean,
  isRealistic: boolean,
  theme: ThemeMode,
): void {
  const defs = ensureDefs();
  if (!defs) return;

  let filter = document.getElementById(filterId) as SVGFilterElement | null;
  if (!filter) {
    filter = document.createElementNS(SVG_NS, "filter") as SVGFilterElement;
    filter.setAttribute("id", filterId);
    filter.setAttribute("color-interpolation-filters", "sRGB");
    defs.appendChild(filter);
  }
  filter.setAttribute("filterUnits", "userSpaceOnUse");
  filter.setAttribute("primitiveUnits", "userSpaceOnUse");
  filter.setAttribute("x", "0");
  filter.setAttribute("y", "0");
  filter.setAttribute("width", String(w));
  filter.setAttribute("height", String(h));

  while (filter.firstChild) filter.removeChild(filter.firstChild);

  const color = document.createElementNS(SVG_NS, "feColorMatrix");
  color.setAttribute("type", "matrix");
  color.setAttribute("values", colorMatrixValues(theme, isRealistic));
  color.setAttribute("result", "vib");
  filter.appendChild(color);

  const blur = document.createElementNS(SVG_NS, "feGaussianBlur");
  blur.setAttribute("in", "vib");
  blur.setAttribute("stdDeviation", isRealistic ? "1.0" : "4.0");
  blur.setAttribute("edgeMode", "duplicate");
  blur.setAttribute("result", "blur");
  filter.appendChild(blur);

  const feImg = document.createElementNS(SVG_NS, "feImage");
  feImg.setAttribute("x", "0");
  feImg.setAttribute("y", "0");
  feImg.setAttribute("width", String(w));
  feImg.setAttribute("height", String(h));
  feImg.setAttribute("preserveAspectRatio", "none");
  feImg.setAttribute("href", dispUrl);
  feImg.setAttribute("result", "map");
  filter.appendChild(feImg);

  if (!chromatic) {
    const disp = document.createElementNS(SVG_NS, "feDisplacementMap");
    disp.setAttribute("in", "blur");
    disp.setAttribute("in2", "map");
    disp.setAttribute("scale", String(mapScale));
    disp.setAttribute("xChannelSelector", "R");
    disp.setAttribute("yChannelSelector", "G");
    filter.appendChild(disp);
    return;
  }

  const channels = [
    {
      scale: Math.max(1, mapScale - CHROMATIC_HALF_SPREAD),
      res: "dispR",
      ch: "chR",
      mat: "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0",
    },
    {
      scale: mapScale,
      res: "dispG",
      ch: "chG",
      mat: "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0",
    },
    {
      scale: mapScale + CHROMATIC_HALF_SPREAD,
      res: "dispB",
      ch: "chB",
      mat: "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0",
    },
  ];

  for (const c of channels) {
    const d = document.createElementNS(SVG_NS, "feDisplacementMap");
    d.setAttribute("in", "blur");
    d.setAttribute("in2", "map");
    d.setAttribute("scale", c.scale.toFixed(2));
    d.setAttribute("xChannelSelector", "R");
    d.setAttribute("yChannelSelector", "G");
    d.setAttribute("result", c.res);
    filter.appendChild(d);

    const m = document.createElementNS(SVG_NS, "feColorMatrix");
    m.setAttribute("type", "matrix");
    m.setAttribute("in", c.res);
    m.setAttribute("values", c.mat);
    m.setAttribute("result", c.ch);
    filter.appendChild(m);
  }

  const cRG = document.createElementNS(SVG_NS, "feComposite");
  cRG.setAttribute("in", "chR");
  cRG.setAttribute("in2", "chG");
  cRG.setAttribute("operator", "arithmetic");
  cRG.setAttribute("k1", "0");
  cRG.setAttribute("k2", "1");
  cRG.setAttribute("k3", "1");
  cRG.setAttribute("k4", "0");
  cRG.setAttribute("result", "chRG");
  filter.appendChild(cRG);

  const cRGB = document.createElementNS(SVG_NS, "feComposite");
  cRGB.setAttribute("in", "chRG");
  cRGB.setAttribute("in2", "chB");
  cRGB.setAttribute("operator", "arithmetic");
  cRGB.setAttribute("k1", "0");
  cRGB.setAttribute("k2", "1");
  cRGB.setAttribute("k3", "1");
  cRGB.setAttribute("k4", "0");
  filter.appendChild(cRGB);
}

function readEnvironment(): {
  eco: boolean;
  hq: boolean;
  glass: GlassTier;
  theme: ThemeMode;
} {
  if (typeof document === "undefined") {
    return { eco: false, hq: true, glass: "realistic", theme: "dark" };
  }
  const ds = document.documentElement.dataset;
  const eco = ds.eco === "true";
  const hq = ds.hq !== "false";
  const glassRaw = ds.glass;
  const glass: GlassTier =
    glassRaw === "natural" || glassRaw === "soft" ? glassRaw : "realistic";
  const theme: ThemeMode = ds.theme === "light" ? "light" : "dark";
  return { eco, hq, glass, theme };
}

function clearSurfaceFilter(node: HTMLElement, meta: SurfaceMeta): void {
  node.removeAttribute("data-lensing");
  node.style.removeProperty("--lg-filter");
  if (meta.lastKey) {
    removeFilterElement(meta.id);
    meta.lastKey = "";
  }
}

function resolveRadius(node: HTMLElement, opts: GlassOptions, w: number, h: number): number {
  if (typeof opts.radius === "number" && Number.isFinite(opts.radius)) {
    return opts.radius;
  }
  if (opts.tier === "orb") {
    return Math.min(w, h) * 0.5;
  }
  if (typeof getComputedStyle === "function") {
    const parsed = parseFloat(getComputedStyle(node).borderTopLeftRadius);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return opts.tier === "menu" ? 16 : 20;
}

function updateSurface(node: HTMLElement): void {
  const meta = registry.get(node);
  if (!meta) return;

  const { eco, hq, glass, theme } = readEnvironment();
  // Never engage SVG lensing or set backdropFilter directly in eco/low-hq/soft/disabled modes.
  if (meta.opts.disabled || eco || !hq || glass === "soft" || !supportsSvgBackdrop()) {
    clearSurfaceFilter(node, meta);
    return;
  }

  const rect = node.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) {
    clearSurfaceFilter(node, meta);
    return;
  }

  // Performance & HiDPI guard: SVG feDisplacementMap is reserved for compact
  // optical elements (<=420x120, <=300px wide on HiDPI). Wide/tall chrome bars use native GPU CSS blur.
  const dpr = (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1;
  if (
    rect.width > MAX_LENS_WIDTH ||
    rect.height > MAX_LENS_HEIGHT ||
    (dpr >= DPI_GUARD_MIN_DPR && rect.width > DPI_GUARD_MAX_WIDTH)
  ) {
    clearSurfaceFilter(node, meta);
    return;
  }

  const isRealistic = glass === "realistic";
  const useChromatic = Boolean(meta.opts.chromatic) && isRealistic;
  const radius = resolveRadius(node, meta.opts, rect.width, rect.height);
  const baked = bakeDisplacementMap(rect.width, rect.height, radius, isRealistic);

  if (!baked.dispUrl) {
    clearSurfaceFilter(node, meta);
    return;
  }

  const filterKey = `${baked.w}x${baked.h}r${Math.round(radius)}_${baked.mapScale}_${useChromatic ? 1 : 0}_${isRealistic ? 1 : 0}_${theme}`;
  if (meta.lastKey !== filterKey) {
    buildSvgFilter(
      meta.id,
      baked.w,
      baked.h,
      baked.dispUrl,
      baked.mapScale,
      useChromatic,
      isRealistic,
      theme,
    );
    node.style.setProperty("--lg-filter", `url(#${meta.id})`);
    meta.lastKey = filterKey;
  }
  node.setAttribute("data-lensing", "on");
}

function ensureResizeObserver(): ResizeObserver | null {
  if (ro || typeof ResizeObserver === "undefined") return ro;
  ro = new ResizeObserver((entries) => {
    for (const entry of entries) {
      if (registry.has(entry.target as HTMLElement)) {
        pendingResize.add(entry.target as HTMLElement);
      }
    }
    if (roTimer !== null) clearTimeout(roTimer);
    roTimer = setTimeout(() => {
      roTimer = null;
      const batch = [...pendingResize];
      pendingResize.clear();
      for (const node of batch) updateSurface(node);
    }, RESIZE_DEBOUNCE_MS);
  });
  return ro;
}

/** Svelte 5 action attaching a Liquid Glass refraction filter to a floating surface. */
export function liquidGlass(
  node: HTMLElement,
  opts: GlassOptions = {},
): { update(next?: GlassOptions): void; destroy(): void } {
  const existing = registry.get(node);
  if (existing) {
    clearSurfaceFilter(node, existing);
    registry.delete(node);
  }
  const id = `ox-lg-f-${++idCounter}`;
  const meta: SurfaceMeta = { id, opts: { ...opts }, lastKey: "" };
  registry.set(node, meta);

  ensureResizeObserver()?.observe(node);
  updateSurface(node);

  return {
    update(next: GlassOptions = {}) {
      meta.opts = { ...next };
      updateSurface(node);
    },
    destroy() {
      pendingResize.delete(node);
      ro?.unobserve(node);
      clearSurfaceFilter(node, meta);
      registry.delete(node);
      if (registry.size === 0) {
        if (roTimer !== null) {
          clearTimeout(roTimer);
          roTimer = null;
        }
        ro?.disconnect();
        ro = null;
      }
    },
  };
}

/** Re-evaluates every mounted Liquid Glass surface (e.g. after theme/tier/eco changes). */
export function refreshAllGlass(): void {
  for (const node of registry.keys()) {
    updateSurface(node);
  }
}

/** Evicts cached displacement maps, removes active SVG filters, and shrinks the shared canvas. */
export function evictAllGlass(): void {
  dispCache.clear();
  pendingResize.clear();
  if (roTimer !== null) {
    clearTimeout(roTimer);
    roTimer = null;
  }
  for (const [node, meta] of registry.entries()) {
    clearSurfaceFilter(node, meta);
  }
  shrinkSharedCanvas();
}

/** @internal Exposed for deterministic unit assertions on LRU size and canvas dimensions. */
export function _getGlassCacheSize(): number {
  return dispCache.size;
}
