/**
 * Adaptive Gradient 2.0 — pure OKLCH perceptual color calibration & WCAG contrast engine.
 *
 * Keeps user-authored `[start, end]` hex stops intact as source data while deriving:
 * - contrast-safe `icon` foreground stops (validated across the entire sRGB gradient,
 *   including the `.47` middle stop and any darker interior minimum),
 * - theme-balanced `glass` decorative tint stops,
 * - hue-shifted `prism` iridescent edge stops,
 * - deterministic opposite-theme partner pairs (`deriveThemePartner`).
 */

export type GradientPair = readonly [start: string, end: string];
export type GradientTheme = "dark" | "light";
export type GradientTintStrength = "adaptive" | "accent";
export type Rgb01 = readonly [r: number, g: number, b: number];
export type LuminanceInterval = readonly [minY: number, maxY: number];

export type AdaptiveGradientInput = {
  source: GradientPair;
  theme: GradientTheme;
  tint: GradientTintStrength;
  backgrounds?: readonly Rgb01[];
  backgroundIntervals?: readonly LuminanceInterval[];
};

export type EffectiveSurfaceBackgroundOptions = {
  theme: GradientTheme;
  surfaceAlpha: number;
  elevatedAlpha: number;
  glassStops?: GradientPair;
};

export type AdaptiveGradientResult = {
  source: GradientPair;
  icon: GradientPair;
  glass: GradientPair;
  prism: GradientPair;
  minimumContrast: number;
  adjusted: boolean;
  needsBacking: boolean;
};

type Oklab = { L: number; a: number; b: number };
type Oklch = { L: number; C: number; h: number };

const DEFAULT_SURFACE_BACKGROUNDS: Record<GradientTheme, readonly Rgb01[]> = {
  // Effective opaque UI surfaces (base window, raised panel, hover control).
  dark: [
    [0x12 / 255, 0x18 / 255, 0x24 / 255],
    [0x17 / 255, 0x21 / 255, 0x2b / 255],
    [0x23 / 255, 0x2e / 255, 0x40 / 255],
  ],
  light: [
    [0xff / 255, 0xff / 255, 0xff / 255],
    [0xf4 / 255, 0xf7 / 255, 0xfc / 255],
    [0xe4 / 255, 0xec / 255, 0xf7 / 255],
  ],
};

export const TRAY_SURFACE_BACKGROUNDS: Record<GradientTheme, readonly Rgb01[]> = {
  dark: [
    [0x15 / 255, 0x1b / 255, 0x26 / 255],
    [0x20 / 255, 0x28 / 255, 0x36 / 255],
  ],
  light: [
    [0xf3 / 255, 0xf6 / 255, 0xfb / 255],
    [0xe4 / 255, 0xec / 255, 0xf7 / 255],
  ],
};

function compositeOver(fg: Rgb01, bg: Rgb01, alpha: number): Rgb01 {
  const a = clamp(alpha, 0, 1);
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
  ];
}

function mixSrgb(a: Rgb01, b: Rgb01, weightB: number): Rgb01 {
  const w = clamp(weightB, 0, 1);
  return [
    a[0] * (1 - w) + b[0] * w,
    a[1] * (1 - w) + b[1] * w,
    a[2] * (1 - w) + b[2] * w,
  ];
}

/** Shared by the live surfaces and contrast preview. Ease into true opacity
 * below the first slider stop, keeping the other presets unchanged. */
export function computeGlassSurfaceAlphas(
  tier: "realistic" | "natural" | "soft",
  transparencyPct: number,
  theme: GradientTheme,
) {
  const isLight = theme === "light";
  const t = clamp(transparencyPct / 100, 0, 1);
  const opaque = Math.max(0, 1 - t * 5) ** 2;
  const alpha = (max: number, min: number) => {
    const base = max + (min - max) * t;
    return base + (1 - base) * opaque;
  };
  const realistic = tier === "realistic";
  const natural = tier === "natural";
  const surfaceMin = realistic ? (isLight ? 0.24 : 0.13) : natural ? (isLight ? 0.44 : 0.30) : (isLight ? 0.70 : 0.64);
  const surfaceMax = realistic ? (isLight ? 0.78 : 0.68) : natural ? (isLight ? 0.88 : 0.84) : (isLight ? 0.96 : 0.94);
  const panelMin = realistic ? (isLight ? 0.46 : 0.36) : natural ? (isLight ? 0.60 : 0.50) : (isLight ? 0.82 : 0.78);
  const elevatedMin = realistic ? (isLight ? 0.62 : 0.50) : natural ? (isLight ? 0.76 : 0.66) : (isLight ? 0.90 : 0.88);
  const drawerMin = realistic ? (isLight ? 0.70 : 0.60) : natural ? (isLight ? 0.82 : 0.74) : 0.90;
  return {
    surfaceAlpha: alpha(surfaceMax, surfaceMin),
    panelAlpha: alpha(0.94, panelMin),
    elevatedAlpha: alpha(0.96, elevatedMin),
    drawerAlpha: alpha(0.96, drawerMin),
  };
}

/**
 * Contrast-bounded local backing alpha applied to translucent icon controls when
 * arbitrary content behind glass (`#000000`..`#ffffff`) prevents a single unbacked ink.
 */
export const ICON_BACKING_ALPHA: Record<GradientTheme, number> = {
  dark: 0.84,
  light: 0.88,
};

const UNBOUNDED_BACKDROPS: readonly Rgb01[] = [
  [0, 0, 0],
  [1, 1, 1],
];

/**
 * Builds continuous WCAG relative-luminance intervals `[minY, maxY]` for translucent glass
 * surfaces composited over arbitrary `[0, 0, 0]`..`[1, 1, 1]` backdrops plus decorative glass tint.
 * Any foreground luminance inside an interval has 1:1 contrast against some intermediate backdrop.
 */
export function buildGlassBackdropIntervals(
  opts: EffectiveSurfaceBackgroundOptions,
): readonly LuminanceInterval[] {
  const isLight = opts.theme === "light";
  const glassRgb: Rgb01 = isLight ? [1, 1, 1] : [21 / 255, 28 / 255, 40 / 255];
  const elevatedRgb: Rgb01 = isLight ? [250 / 255, 252 / 255, 1] : [22 / 255, 30 / 255, 43 / 255];

  const spanOf = (
    layerRgb: Rgb01,
    alpha: number,
    tintWeights: readonly [number, number],
  ): LuminanceInterval => {
    const darkCorner = compositeOver(layerRgb, UNBOUNDED_BACKDROPS[0], alpha);
    const lightCorner = compositeOver(layerRgb, UNBOUNDED_BACKDROPS[1], alpha);
    const candidates: Rgb01[] = [darkCorner, lightCorner];
    if (opts.glassStops) {
      const g0 = parseHexToRgb01(opts.glassStops[0]);
      const g1 = parseHexToRgb01(opts.glassStops[1]);
      candidates.push(
        mixSrgb(darkCorner, g0, tintWeights[0]),
        mixSrgb(darkCorner, g1, tintWeights[1]),
        mixSrgb(lightCorner, g0, tintWeights[0]),
        mixSrgb(lightCorner, g1, tintWeights[1]),
      );
    }
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const c of candidates) {
      const y = relativeLuminance(c);
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return [minY, maxY];
  };

  return [
    spanOf(glassRgb, opts.surfaceAlpha, isLight ? [0.06, 0.05] : [0.08, 0.07]),
    spanOf(elevatedRgb, opts.elevatedAlpha, isLight ? [0.04, 0.035] : [0.05, 0.045]),
  ];
}

/**
 * Builds effective sRGB background samples for ordinary opaque theme surfaces PLUS
 * translucent glass surfaces composited over full arbitrary backdrop bounds (`#000`..`#fff`)
 * and user-configured glass transparency + decorative glass tint layers.
 */
export function buildEffectiveSurfaceBackgrounds(
  opts: EffectiveSurfaceBackgroundOptions,
): readonly Rgb01[] {
  const base = DEFAULT_SURFACE_BACKGROUNDS[opts.theme];
  const isLight = opts.theme === "light";
  const glassRgb: Rgb01 = isLight ? [1, 1, 1] : [21 / 255, 28 / 255, 40 / 255];
  const elevatedRgb: Rgb01 = isLight ? [250 / 255, 252 / 255, 1] : [22 / 255, 30 / 255, 43 / 255];
  const samples: Rgb01[] = [...base];

  const surfaceBases = [base[0], ...UNBOUNDED_BACKDROPS].map((bd) =>
    compositeOver(glassRgb, bd, opts.surfaceAlpha),
  );
  const elevatedBases = [base[1], ...UNBOUNDED_BACKDROPS].map((bd) =>
    compositeOver(elevatedRgb, bd, opts.elevatedAlpha),
  );
  samples.push(...surfaceBases, ...elevatedBases);

  if (opts.glassStops) {
    const g0 = parseHexToRgb01(opts.glassStops[0]);
    const g1 = parseHexToRgb01(opts.glassStops[1]);
    for (const s of surfaceBases) {
      samples.push(
        mixSrgb(s, g0, isLight ? 0.06 : 0.08),
        mixSrgb(s, g1, isLight ? 0.05 : 0.07),
      );
    }
    for (const e of elevatedBases) {
      samples.push(
        mixSrgb(e, g0, isLight ? 0.04 : 0.05),
        mixSrgb(e, g1, isLight ? 0.035 : 0.045),
      );
    }
  }
  return samples;
}

/**
 * Builds effective sRGB background samples for accent-filled controls (idle, hover, active).
 */
export function buildAccentSurfaceBackgrounds(accentHex: string): readonly Rgb01[] {
  const accent = parseHexToRgb01(accentHex);
  const hover = mixSrgb(accent, [1, 1, 1], 0.08);
  const pressed = mixSrgb(accent, [0, 0, 0], 0.1);
  return [accent, hover, pressed];
}

const PARTNER_ANCHOR: Record<GradientTheme, number> = { dark: 0.80, light: 0.43 };
const PARTNER_RANGE: Record<GradientTheme, readonly [number, number]> = {
  dark: [0.68, 0.90],
  light: [0.30, 0.55],
};

const PRIMARY_CONTRAST_TARGET = 4.5;
const FALLBACK_CONTRAST_TARGET = 3.0;
const ACHROMATIC_EPS = 1e-4;
const CACHE_LIMIT = 48;
const resultCache = new Map<string, AdaptiveGradientResult>();

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function parseHexToRgb01(hex: string): Rgb01 {
  const clean = hex.trim().replace(/^#/, "");
  const full =
    clean.length === 3
      ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
      : clean;
  if (!/^[0-9a-f]{6}$/i.test(full)) return [0.91, 0.93, 0.98];
  const n = Number.parseInt(full, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function rgb01ToHex([r, g, b]: Rgb01): string {
  const toByte = (c: number) => clamp(Math.round(c * 255), 0, 255).toString(16).padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function srgbToLinearDeriv(c: number): number {
  return c <= 0.04045 ? 1 / 12.92 : (2.4 / 1.055) * Math.pow((c + 0.055) / 1.055, 1.4);
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

export function relativeLuminance([r, g, b]: Rgb01): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatio(a: Rgb01, b: Rgb01): number {
  const ya = relativeLuminance(a);
  const yb = relativeLuminance(b);
  return (Math.max(ya, yb) + 0.05) / (Math.min(ya, yb) + 0.05);
}

function rgb01ToOklab([r, g, b]: Rgb01): Oklab {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  return {
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}

function oklabToLinearRgb({ L, a, b }: Oklab): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

function inLinearSrgbGamut([r, g, b]: readonly [number, number, number]): boolean {
  const eps = 1e-6;
  return r >= -eps && r <= 1 + eps && g >= -eps && g <= 1 + eps && b >= -eps && b <= 1 + eps;
}

function oklabToOklch({ L, a, b }: Oklab): Oklch {
  const C = Math.hypot(a, b);
  const h = C < ACHROMATIC_EPS ? 0 : (Math.atan2(b, a) * 180) / Math.PI;
  return { L, C: C < ACHROMATIC_EPS ? 0 : C, h: h < 0 ? h + 360 : h };
}

function oklchToOklab({ L, C, h }: Oklch): Oklab {
  if (C < ACHROMATIC_EPS) return { L, a: 0, b: 0 };
  const rad = (h * Math.PI) / 180;
  return { L, a: C * Math.cos(rad), b: C * Math.sin(rad) };
}

/** Fixed-hue gamut mapping to sRGB using 20 deterministic bisection iterations. */
function gamutMapOklchToRgb01(lch: Oklch): Rgb01 {
  const L = clamp(lch.L, 0, 1);
  if (L <= 0) return [0, 0, 0];
  if (L >= 1) return [1, 1, 1];
  if (lch.C < ACHROMATIC_EPS) {
    const lin = oklabToLinearRgb({ L, a: 0, b: 0 });
    return [
      clamp(linearToSrgb(clamp(lin[0], 0, 1)), 0, 1),
      clamp(linearToSrgb(clamp(lin[1], 0, 1)), 0, 1),
      clamp(linearToSrgb(clamp(lin[2], 0, 1)), 0, 1),
    ];
  }

  const direct = oklabToLinearRgb(oklchToOklab({ L, C: lch.C, h: lch.h }));
  if (inLinearSrgbGamut(direct)) {
    return [
      clamp(linearToSrgb(clamp(direct[0], 0, 1)), 0, 1),
      clamp(linearToSrgb(clamp(direct[1], 0, 1)), 0, 1),
      clamp(linearToSrgb(clamp(direct[2], 0, 1)), 0, 1),
    ];
  }

  let lo = 0;
  let hi = lch.C;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) * 0.5;
    if (inLinearSrgbGamut(oklabToLinearRgb(oklchToOklab({ L, C: mid, h: lch.h })))) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const lin = oklabToLinearRgb(oklchToOklab({ L, C: lo, h: lch.h }));
  return [
    clamp(linearToSrgb(clamp(lin[0], 0, 1)), 0, 1),
    clamp(linearToSrgb(clamp(lin[1], 0, 1)), 0, 1),
    clamp(linearToSrgb(clamp(lin[2], 0, 1)), 0, 1),
  ];
}

/**
 * Exact minimum contrast of an sRGB-interpolated segment `[c0, c1]` against a background
 * luminance interval `[bgYMin, bgYMax]` (a single discrete swatch has `bgYMin === bgYMax`).
 * Because `Y(t)` is convex in encoded sRGB interpolation, its max is at an endpoint and its
 * unique interior minimum (if any) is found via 32-step derivative bisection.
 */
function segmentMinContrastInterval(c0: Rgb01, c1: Rgb01, bgYMin: number, bgYMax: number): number {
  const y0 = relativeLuminance(c0);
  const y1 = relativeLuminance(c1);
  const yMax = Math.max(y0, y1);
  let yMin = Math.min(y0, y1);

  const dr = c1[0] - c0[0];
  const dg = c1[1] - c0[1];
  const db = c1[2] - c0[2];
  const deriv = (t: number) =>
    0.2126 * srgbToLinearDeriv(c0[0] + t * dr) * dr +
    0.7152 * srgbToLinearDeriv(c0[1] + t * dg) * dg +
    0.0722 * srgbToLinearDeriv(c0[2] + t * db) * db;

  const d0 = deriv(0);
  const d1 = deriv(1);
  if (d0 < 0 && d1 > 0) {
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 32; i++) {
      const mid = (lo + hi) * 0.5;
      if (deriv(mid) < 0) lo = mid;
      else hi = mid;
    }
    const tStar = (lo + hi) * 0.5;
    const yStar = relativeLuminance([c0[0] + tStar * dr, c0[1] + tStar * dg, c0[2] + tStar * db]);
    if (yStar < yMin) yMin = yStar;
  }

  if (yMin >= bgYMax) return (yMin + 0.05) / (bgYMax + 0.05);
  if (yMax <= bgYMin) return (bgYMin + 0.05) / (yMax + 0.05);
  return 1;
}

/**
 * Evaluates the exact minimum contrast of the emitted 3-stop sRGB gradient
 * (`peak 0% -> mid (45% toward shade in sRGB) 47% -> shade 100%`) across all discrete
 * backgrounds and continuous background luminance intervals, using the unquantized
 * fractional midpoint matching CSS `color-mix(in srgb, ...)`.
 */
export function gradientMinContrast(
  startHex: string,
  endHex: string,
  backgrounds: readonly Rgb01[],
  backgroundIntervals: readonly LuminanceInterval[] = [],
): number {
  const c0 = parseHexToRgb01(startHex);
  const c1 = parseHexToRgb01(endHex);
  // Matches CSS `color-mix(in srgb, var(--ox-peak), var(--ox-shade) 45%)` without 8-bit rounding.
  const mid: Rgb01 = [
    c0[0] * 0.55 + c1[0] * 0.45,
    c0[1] * 0.55 + c1[1] * 0.45,
    c0[2] * 0.55 + c1[2] * 0.45,
  ];
  let minCr = Number.POSITIVE_INFINITY;
  for (const bg of backgrounds) {
    const bgY = relativeLuminance(bg);
    const cr = Math.min(
      segmentMinContrastInterval(c0, mid, bgY, bgY),
      segmentMinContrastInterval(mid, c1, bgY, bgY),
    );
    if (cr < minCr) minCr = cr;
  }
  for (const [loY, hiY] of backgroundIntervals) {
    const bgYMin = Math.min(loY, hiY);
    const bgYMax = Math.max(loY, hiY);
    const cr = Math.min(
      segmentMinContrastInterval(c0, mid, bgYMin, bgYMax),
      segmentMinContrastInterval(mid, c1, bgYMin, bgYMax),
    );
    if (cr < minCr) minCr = cr;
  }
  return Number.isFinite(minCr) ? minCr : 1;
}

function shiftPair(base: readonly [Oklch, Oklch], deltaL: number): readonly [string, string] {
  const a = rgb01ToHex(gamutMapOklchToRgb01({ L: clamp(base[0].L + deltaL, 0, 1), C: base[0].C, h: base[0].h }));
  const b = rgb01ToHex(gamutMapOklchToRgb01({ L: clamp(base[1].L + deltaL, 0, 1), C: base[1].C, h: base[1].h }));
  return [a, b];
}

function pairOklabDistSq(orig: readonly [Oklab, Oklab], candHex: GradientPair): number {
  const c0 = rgb01ToOklab(parseHexToRgb01(candHex[0]));
  const c1 = rgb01ToOklab(parseHexToRgb01(candHex[1]));
  return (
    (c0.L - orig[0].L) ** 2 +
    (c0.a - orig[0].a) ** 2 +
    (c0.b - orig[0].b) ** 2 +
    (c1.L - orig[1].L) ** 2 +
    (c1.a - orig[1].a) ** 2 +
    (c1.b - orig[1].b) ** 2
  );
}

function searchDirection(
  baseLch: readonly [Oklch, Oklch],
  dir: 1 | -1,
  targetCr: number,
  backgrounds: readonly Rgb01[],
  backgroundIntervals: readonly LuminanceInterval[],
): { pair: GradientPair; minCr: number } | null {
  const steps = 128;
  let prevDelta = 0;
  for (let k = 1; k <= steps; k++) {
    const delta = (dir * k) / steps;
    const cand = shiftPair(baseLch, delta);
    const cr = gradientMinContrast(cand[0], cand[1], backgrounds, backgroundIntervals);
    if (cr >= targetCr) {
      let lo = prevDelta;
      let hi = delta;
      let bestPair: GradientPair = cand;
      let bestCr = cr;
      for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) * 0.5;
        const midCand = shiftPair(baseLch, mid);
        const midCr = gradientMinContrast(midCand[0], midCand[1], backgrounds, backgroundIntervals);
        if (midCr >= targetCr) {
          hi = mid;
          bestPair = midCand;
          bestCr = midCr;
        } else {
          lo = mid;
        }
      }
      return { pair: bestPair, minCr: bestCr };
    }
    prevDelta = delta;
  }
  return null;
}

function calibratePair(
  baseLch: readonly [Oklch, Oklch],
  baseLab: readonly [Oklab, Oklab],
  theme: GradientTheme,
  backgrounds: readonly Rgb01[],
  backgroundIntervals: readonly LuminanceInterval[],
  targetCr: number,
): { pair: GradientPair; minCr: number } | null {
  const up = searchDirection(baseLch, 1, targetCr, backgrounds, backgroundIntervals);
  const down = searchDirection(baseLch, -1, targetCr, backgrounds, backgroundIntervals);
  if (up && down) {
    const dUp = pairOklabDistSq(baseLab, up.pair);
    const dDown = pairOklabDistSq(baseLab, down.pair);
    if (Math.abs(dUp - dDown) < 1e-6) {
      return theme === "dark" ? up : down;
    }
    return dUp < dDown ? up : down;
  }
  return up ?? down;
}

function deriveGlassStops(sourceLch: readonly [Oklch, Oklch], theme: GradientTheme): GradientPair {
  const lo = theme === "dark" ? 0.68 : 0.38;
  const hi = theme === "dark" ? 0.84 : 0.58;
  return [
    rgb01ToHex(gamutMapOklchToRgb01({ L: clamp(sourceLch[0].L, lo, hi), C: sourceLch[0].C, h: sourceLch[0].h })),
    rgb01ToHex(gamutMapOklchToRgb01({ L: clamp(sourceLch[1].L, lo, hi), C: sourceLch[1].C, h: sourceLch[1].h })),
  ];
}

function derivePrismStops(sourceLch: readonly [Oklch, Oklch], theme: GradientTheme): GradientPair {
  const Lp = theme === "dark" ? 0.86 : 0.42;
  const shift = (c: Oklch, hueOffset: number): string => {
    const C = c.C < ACHROMATIC_EPS ? 0 : Math.min(c.C, 0.14);
    const h = C === 0 ? 0 : (c.h + hueOffset + 360) % 360;
    return rgb01ToHex(gamutMapOklchToRgb01({ L: Lp, C, h }));
  };
  return [shift(sourceLch[0], -8), shift(sourceLch[1], 8)];
}

/**
 * Exact analytic search for a neutral sRGB gray satisfying `targetCr` against every discrete
 * background and every continuous background luminance interval `[bgYMin, bgYMax]`.
 */
function findFeasibleNeutralFallback(
  backgrounds: readonly Rgb01[],
  backgroundIntervals: readonly LuminanceInterval[],
  targetCr: number,
  preferredY: number,
): { pair: GradientPair; minCr: number } | null {
  const constraints: Array<LuminanceInterval> = [
    ...backgrounds.map((bg): LuminanceInterval => {
      const y = relativeLuminance(bg);
      return [y, y];
    }),
    ...backgroundIntervals.map(([a, b]): LuminanceInterval => [Math.min(a, b), Math.max(a, b)]),
  ];

  let intervals: Array<[number, number]> = [[0, 1]];
  for (const [bgYMin, bgYMax] of constraints) {
    const darkHi = (bgYMin + 0.05) / targetCr - 0.05;
    const lightLo = targetCr * (bgYMax + 0.05) - 0.05;
    const allowed: Array<[number, number]> = [];
    if (darkHi >= 0) allowed.push([0, Math.min(1, darkHi)]);
    if (lightLo <= 1) allowed.push([Math.max(0, lightLo), 1]);
    const next: Array<[number, number]> = [];
    for (const [a0, a1] of intervals) {
      for (const [b0, b1] of allowed) {
        const lo = Math.max(a0, b0);
        const hi = Math.min(a1, b1);
        if (lo <= hi + 1e-12) next.push([lo, Math.max(lo, hi)]);
      }
    }
    intervals = next;
    if (intervals.length === 0) return null;
  }

  let bestHex: string | null = null;
  let bestCr = -1;
  let bestDist = Number.POSITIVE_INFINITY;

  for (const [yLo, yHi] of intervals) {
    const byteLo = clamp(Math.floor(linearToSrgb(clamp(yLo, 0, 1)) * 255), 0, 255);
    const byteHi = clamp(Math.ceil(linearToSrgb(clamp(yHi, 0, 1)) * 255), 0, 255);
    for (let b = byteLo; b <= byteHi; b++) {
      const hex = rgb01ToHex([b / 255, b / 255, b / 255]);
      const cr = gradientMinContrast(hex, hex, backgrounds, backgroundIntervals);
      if (cr >= targetCr) {
        const y = relativeLuminance([b / 255, b / 255, b / 255]);
        const dist = Math.abs(y - preferredY);
        if (dist < bestDist - 1e-9 || (Math.abs(dist - bestDist) <= 1e-9 && cr > bestCr)) {
          bestHex = hex;
          bestCr = cr;
          bestDist = dist;
        }
      }
    }
  }

  return bestHex ? { pair: [bestHex, bestHex], minCr: bestCr } : null;
}

/**
 * Resolves calibrated icon, glass-tint, and prism-edge gradient pairs for the given theme & tint mode.
 * Preserves `source` untouched; caches deterministic results in a bounded map.
 */
export function resolveAdaptiveGradient(input: AdaptiveGradientInput): AdaptiveGradientResult {
  const s0 = rgb01ToHex(parseHexToRgb01(input.source[0]));
  const s1 = rgb01ToHex(parseHexToRgb01(input.source[1]));
  const bgs = input.backgrounds && input.backgrounds.length > 0 ? input.backgrounds : DEFAULT_SURFACE_BACKGROUNDS[input.theme];
  const bgIntervals = input.backgroundIntervals ?? [];
  const bgKey = input.backgrounds
    ? bgs.map((b) => `${b[0]},${b[1]},${b[2]}`).join(";")
    : "default";
  const ivKey = bgIntervals.length > 0 ? bgIntervals.map((iv) => `${iv[0]},${iv[1]}`).join(";") : "";
  const cacheKey = `${s0}|${s1}|${input.theme}|${input.tint}|${bgKey}|${ivKey}`;
  const cached = resultCache.get(cacheKey);
  if (cached) return cached;

  const srcRgb0 = parseHexToRgb01(s0);
  const srcRgb1 = parseHexToRgb01(s1);
  const srcLab0 = rgb01ToOklab(srcRgb0);
  const srcLab1 = rgb01ToOklab(srcRgb1);
  const srcLch0 = oklabToOklch(srcLab0);
  const srcLch1 = oklabToOklch(srcLab1);

  const chromaScale = input.tint === "adaptive" ? 0.75 : 1.0;
  const candLch: readonly [Oklch, Oklch] = [
    { L: srcLch0.L, C: srcLch0.C * chromaScale, h: srcLch0.h },
    { L: srcLch1.L, C: srcLch1.C * chromaScale, h: srcLch1.h },
  ];
  const candStart = rgb01ToHex(gamutMapOklchToRgb01(candLch[0]));
  const candEnd = rgb01ToHex(gamutMapOklchToRgb01(candLch[1]));
  const candLab: readonly [Oklab, Oklab] = [
    rgb01ToOklab(parseHexToRgb01(candStart)),
    rgb01ToOklab(parseHexToRgb01(candEnd)),
  ];

  const baseCr = gradientMinContrast(candStart, candEnd, bgs, bgIntervals);
  let iconPair: GradientPair = [candStart, candEnd];
  let minimumContrast = baseCr;
  let adjusted = false;
  let needsBacking = false;

  if (baseCr < PRIMARY_CONTRAST_TARGET) {
    const preferredY =
      (relativeLuminance(parseHexToRgb01(candStart)) + relativeLuminance(parseHexToRgb01(candEnd))) * 0.5;
    const primary = calibratePair(candLch, candLab, input.theme, bgs, bgIntervals, PRIMARY_CONTRAST_TARGET);
    if (primary) {
      iconPair = primary.pair;
      minimumContrast = primary.minCr;
      adjusted = iconPair[0] !== candStart || iconPair[1] !== candEnd;
    } else {
      const analyticPrimary = findFeasibleNeutralFallback(bgs, bgIntervals, PRIMARY_CONTRAST_TARGET, preferredY);
      if (analyticPrimary) {
        iconPair = analyticPrimary.pair;
        minimumContrast = analyticPrimary.minCr;
        adjusted = iconPair[0] !== candStart || iconPair[1] !== candEnd;
      } else if (baseCr >= FALLBACK_CONTRAST_TARGET) {
        // Unchanged candidate already meets the 3:1 fallback floor when 4.5:1 is unreachable.
        iconPair = [candStart, candEnd];
        minimumContrast = baseCr;
        adjusted = false;
      } else {
        const fallback = calibratePair(candLch, candLab, input.theme, bgs, bgIntervals, FALLBACK_CONTRAST_TARGET);
        if (fallback) {
          iconPair = fallback.pair;
          minimumContrast = fallback.minCr;
          adjusted = iconPair[0] !== candStart || iconPair[1] !== candEnd;
        } else {
          const analyticNeutral = findFeasibleNeutralFallback(bgs, bgIntervals, FALLBACK_CONTRAST_TARGET, preferredY);
          if (analyticNeutral) {
            iconPair = analyticNeutral.pair;
            minimumContrast = analyticNeutral.minCr;
            adjusted = iconPair[0] !== candStart || iconPair[1] !== candEnd;
          } else {
            needsBacking = true;
            // Fallback to high-contrast neutral theme ink if arbitrary backgrounds conflict.
            const safeFallback: GradientPair = input.theme === "dark" ? ["#eef4ff", "#c7daf8"] : ["#1e2b3d", "#2c466b"];
            const safeCr = gradientMinContrast(safeFallback[0], safeFallback[1], bgs, bgIntervals);
            if (safeCr > minimumContrast) {
              iconPair = safeFallback;
              minimumContrast = safeCr;
              adjusted = true;
            }
          }
        }
      }
    }
  }

  const result: AdaptiveGradientResult = {
    source: [s0, s1],
    icon: iconPair,
    glass: deriveGlassStops([srcLch0, srcLch1], input.theme),
    prism: derivePrismStops([srcLch0, srcLch1], input.theme),
    minimumContrast,
    adjusted,
    needsBacking,
  };

  if (resultCache.size >= CACHE_LIMIT) {
    const oldest = resultCache.keys().next().value;
    if (oldest !== undefined) resultCache.delete(oldest);
  }
  resultCache.set(cacheKey, result);
  return result;
}

/**
 * Resolves a gradient against ordinary discrete theme surfaces PLUS continuous luminance
 * intervals representing translucent glass over arbitrary `#000`..`#fff` content.
 * When translucency causes the continuous backdrop interval to prevent a single unbacked
 * ink, sets `useBacking: true` and re-calibrates against the contrast-bounded
 * `ICON_BACKING_ALPHA` backing intervals.
 */
export function resolveAdaptiveGradientForGlass(input: {
  source: GradientPair;
  theme: GradientTheme;
  tint: GradientTintStrength;
  surfaceAlpha: number;
  elevatedAlpha: number;
}): AdaptiveGradientResult & { useBacking: boolean } {
  const prelim = resolveAdaptiveGradient({
    source: input.source,
    theme: input.theme,
    tint: input.tint,
  });
  const unbackedIntervals = buildGlassBackdropIntervals({
    theme: input.theme,
    surfaceAlpha: input.surfaceAlpha,
    elevatedAlpha: input.elevatedAlpha,
    glassStops: prelim.glass,
  });
  const unbacked = resolveAdaptiveGradient({
    source: input.source,
    theme: input.theme,
    tint: input.tint,
    backgrounds: DEFAULT_SURFACE_BACKGROUNDS[input.theme],
    backgroundIntervals: unbackedIntervals,
  });
  if (!unbacked.needsBacking) {
    return { ...unbacked, useBacking: false };
  }
  const backingAlpha = ICON_BACKING_ALPHA[input.theme];
  const backedIntervals = buildGlassBackdropIntervals({
    theme: input.theme,
    surfaceAlpha: Math.max(input.surfaceAlpha, backingAlpha),
    elevatedAlpha: Math.max(input.elevatedAlpha, backingAlpha),
    glassStops: prelim.glass,
  });
  const backed = resolveAdaptiveGradient({
    source: input.source,
    theme: input.theme,
    tint: input.tint,
    backgrounds: DEFAULT_SURFACE_BACKGROUNDS[input.theme],
    backgroundIntervals: backedIntervals,
  });
  return { ...backed, useBacking: true };
}

/**
 * Generates a balanced opposite-theme partner pair from an authored gradient,
 * preserving hue and stop ordering without accumulating repeated transforms.
 */
export function deriveThemePartner(
  source: GradientPair,
  from: GradientTheme,
  to: GradientTheme,
): GradientPair {
  if (from === to) {
    return [rgb01ToHex(parseHexToRgb01(source[0])), rgb01ToHex(parseHexToRgb01(source[1]))];
  }
  const shift = PARTNER_ANCHOR[to] - PARTNER_ANCHOR[from];
  const [minL, maxL] = PARTNER_RANGE[to];
  const mapStop = (hex: string): string => {
    const lch = oklabToOklch(rgb01ToOklab(parseHexToRgb01(hex)));
    const nextL = clamp(lch.L + shift, minL, maxL);
    return rgb01ToHex(gamutMapOklchToRgb01({ L: nextL, C: lch.C, h: lch.h }));
  };
  return [mapStop(source[0]), mapStop(source[1])];
}
