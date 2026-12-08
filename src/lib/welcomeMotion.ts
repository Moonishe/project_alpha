/**
 * Physics-driven state & kinematics for the first-launch Liquid Glass welcome intro.
 *
 * Reuses the exact closed-form damped harmonic oscillator (`stepScalar`) from
 * `src/lib/liquidGlass/spring.ts` with fixed sub-stepping, strict finiteness guards,
 * uniform arc-length Bezier sampling of the `icon.svg` continuous `α` stroke, and
 * area-preserving velocity deformation (`sx * sy === 1`).
 */

import { stepScalar } from "./liquidGlass/spring";

export const WELCOME_SEEN_KEY = "project_alpha.welcome.seen.v1";
export const HERO_ICON_SIZE = 116;
export const DEFAULT_SLOT_SIZE = 26;
/** Shared duration (ms, at `durationScale = 1`) for the coordinated Login card entrance. */
export const WELCOME_REVEAL_TOTAL_MS = 1280;

/** Exact single-stroke Bezier path of `icon.svg` (dark, 64×64 viewBox). */
export const ALPHA_PATH_D =
  "M44.2 21.2c-2.1 8.8-7 23.8-17.4 23.8-6.4 0-10.1-4.5-8.7-11.3 1.5-7.2 6.5-12.1 12-11.2 5.3.8 7.6 6.3 10 12.7 1.9 5.1 4.2 8.2 8 6.4";

/** Exact single-stroke Bezier path of `icon-light.svg` (light, 64×64 viewBox). */
export const ALPHA_LIGHT_PATH_D =
  "M44 21.5c-2 8.6-6.9 23.7-17.2 23.7-6.4 0-10.1-4.5-8.7-11.3 1.5-7.2 6.5-12.1 12-11.2 5.3.8 7.6 6.3 10 12.7 1.9 5.1 4.3 8.3 8.1 6.4";

export type WelcomeRunMode = "full" | "fade" | "skip";
export type WelcomeGreetingPhase = "hidden" | "greek" | "morph" | "local" | "out";

export type RectBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type Point2D = {
  x: number;
  y: number;
};

export type VelocityDeform = {
  angle: number;
  sx: number;
  sy: number;
  tiltDeg: number;
};

/** Precomputed real-time phase boundaries locked once per intro launch. */
export type WelcomeTimeline = {
  durationScale: number;
  shellStart: number;
  sheenStart: number;
  glyphStart: number;
  cometStart: number;
  cometEnd: number;
  causticStart: number;
  causticEnd: number;
  greekInStart: number;
  greekInEnd: number;
  brandInStart: number;
  brandInEnd: number;
  localeLockAt: number;
  morphStart: number;
  morphEnd: number;
  morphCausticStart: number;
  morphCausticEnd: number;
  settleGlintEnd: number;
  textOutStart: number;
  textOutEnd: number;
  flightStart: number;
  revealStart: number;
  replayFadeDuration: number;
  hardCap: number;
  wallCapMs: number;
};

export type WelcomeFrameState = {
  /** Monotonic phase clock in real seconds (FPS-independent down to ~3 FPS). */
  time: number;
  /** Spring integrator clock in real seconds (tracks fixed substeps + closed-form catch-up). */
  springTime: number;
  /** Accumulated fractional substep time in real seconds. */
  accum: number;
  /** Whether the run's duration scale & timeline have been locked. */
  timelineLocked: boolean;
  /** Locked per-launch timeline (motion scaled; reading holds floored >= 0.95 s). */
  timeline: WelcomeTimeline;
  /** Stage 1: ambient liquid meniscus pool & shadow. */
  meniscusOpacity: number;
  meniscusSx: number;
  meniscusVx: number;
  meniscusSy: number;
  /** Stage 2: outer frosted squircle shell & bevel rim spring. */
  shellOpacity: number;
  shellScale: number;
  shellVel: number;
  /** Subtle synchronized breath of the `α` icon during the Liquid Glass text morph. */
  iconBreathScale: number;
  /** Stage 3: internal sheen, Fresnel highlight & `α` monogram micro-spring. */
  sheenOpacity: number;
  glyphOpacity: number;
  glyphScale: number;
  glyphVel: number;
  /** Specular comet traveling along `ALPHA_PATH_D` (64×64 coords). */
  cometX: number;
  cometY: number;
  cometOpacity: number;
  /** Diagonal caustic glass sweep across the `α` squircle (-0.35..1.35). */
  causticProgress: number;
  causticOpacity: number;
  /** Active greeting act for strict resting sharpness (`filter: none`). */
  greetingPhase: WelcomeGreetingPhase;
  /** Locks the target Windows locale greeting prior to the morph window. */
  localeLocked: boolean;
  /** Signals a fresh `[data-welcome-logo-slot]` measurement right before flight starts. */
  readyToMeasureSlot: boolean;
  /** Frosted Liquid Glass greeting capsule optics & elastic width morph (`0` Greek -> `1` local). */
  capsuleOpacity: number;
  capsuleWidthT: number;
  capsuleWidthVel: number;
  capsuleSquishY: number;
  capsuleRimGlow: number;
  /** Opening Greek greeting layer (`Γεια σου`). */
  greekOpacity: number;
  greekScale: number;
  greekVel: number;
  greekLiftPx: number;
  /** Target Windows-language greeting layer (`Привет`, `Hello`, `Καλώς ήρθες`, ...). */
  localOpacity: number;
  localScale: number;
  localVel: number;
  localLiftPx: number;
  /** Normalized morph wipe (`0` = Greek resting, `0..1` = liquid lens sweeping, `1` = local resting). */
  morphProgress: number;
  /** Bell-curve intensity strictly `0` at rest (`morphProgress === 0 || 1`), peaking at `1` mid-morph. */
  morphIntensity: number;
  /** Normalized refraction lens travel (`-0.25..1.25`) across the greeting capsule. */
  lensProgress: number;
  /** Finishing rim specular glint right after the native greeting locks into clarity. */
  settleGlintProgress: number;
  settleGlintOpacity: number;
  /** Subtle `project_alpha` caption below the greeting prior to flight. */
  wordmarkOpacity: number;
  wordmarkLiftPx: number;
  /** Stage 5: slow, fluid curved flight from center to header slot. */
  flightQ: number;
  flightVel: number;
  flightX: number;
  flightY: number;
  flightSize: number;
  /** Velocity-aligned area-preserving stretch (`sx * sy === 1`). */
  deformAngle: number;
  deformSx: number;
  deformSy: number;
  tiltDeg: number;
  /** Outer `0.5 px` RGB chromatic dispersion edge (0 once docked at 26 px). */
  rgbOpacity: number;
  /** Crossfade factor (0 = staged SVG optics, 1 = exact final `packAsset` `<img>`). */
  finalAssetOpacity: number;
  /** Tiny magnetic-snap tactile settle right as the icon lands. */
  dockImpulsed: boolean;
  dockScale: number;
  dockVel: number;
  /** Backdrop veil opacity (clears smoothly as the login card opens). */
  backdropOpacity: number;
  /** Overlay icon opacity (cross-fades seamlessly into the real 26 px `<Logo>`). */
  overlayOpacity: number;
  /** Whether the coordinated Login card entrance has been triggered. */
  revealTriggered: boolean;
  /** True when the flight settled or safety cap elapsed. */
  done: boolean;
};

const SUBSTEP_S = 1 / 120;
const MAX_SPRING_DT_S = 0.05;
const MAX_PHASE_DT_S = 0.35;
const MAX_SUBSTEPS = 6;
const MIN_DURATION_SCALE = 0.5;
const MAX_DURATION_SCALE = 2.0;
const MIN_READ_HOLD_S = 0.95;
const MIN_MORPH_DURATION_S = 0.85;
const SPEED_EPS = 1e-3;
const MAX_FLIGHT_STRETCH = 1.055;
const MAX_MENISCUS_STRETCH = 1.2;

/** Builds an unhurried real-time timeline (~5.65 s normal), flooring reading pauses at >= 0.95 s. */
export function buildWelcomeTimeline(durationScaleRaw = 1): WelcomeTimeline {
  const s = clamp(
    Number.isFinite(durationScaleRaw) && durationScaleRaw > 0 ? durationScaleRaw : 1,
    MIN_DURATION_SCALE,
    MAX_DURATION_SCALE,
  );
  const shellStart = 0.1 * s;
  const sheenStart = 0.3 * s;
  const glyphStart = 0.38 * s;
  const cometStart = 0.48 * s;
  const cometEnd = 1.32 * s;
  const causticStart = 0.72 * s;
  const causticEnd = 1.24 * s;
  const greekInStart = 0.66 * s;
  const greekInEnd = 1.18 * s;
  const brandInStart = 0.96 * s;
  const brandInEnd = 1.42 * s;

  const greekHold = Math.max(MIN_READ_HOLD_S, 1.04 * s);
  const morphStart = greekInEnd + greekHold;
  const localeLockAt = Math.min(1.2, Math.max(0.4, morphStart - 0.18));
  const morphDuration = Math.max(MIN_MORPH_DURATION_S, 1.12 * s);
  const morphEnd = morphStart + morphDuration;
  const morphCausticStart = morphStart + morphDuration * 0.14;
  const morphCausticEnd = morphStart + morphDuration * 0.82;
  const settleGlintEnd = morphEnd + 0.54 * s;

  const localHold = Math.max(MIN_READ_HOLD_S, 1.14 * s);
  const textOutStart = morphEnd + localHold;
  const textOutEnd = textOutStart + 0.44 * s;
  const flightStart = textOutStart + 0.12 * s;
  const revealStart = flightStart + 0.44 * s;
  const replayFadeDuration = 0.56 * s;
  const hardCap = flightStart + 1.95 * s;
  const wallCapMs = Math.min(9800, Math.round((hardCap + 1.25) * 1000));

  return {
    durationScale: s,
    shellStart,
    sheenStart,
    glyphStart,
    cometStart,
    cometEnd,
    causticStart,
    causticEnd,
    greekInStart,
    greekInEnd,
    brandInStart,
    brandInEnd,
    localeLockAt,
    morphStart,
    morphEnd,
    morphCausticStart,
    morphCausticEnd,
    settleGlintEnd,
    textOutStart,
    textOutEnd,
    flightStart,
    revealStart,
    replayFadeDuration,
    hardCap,
    wallCapMs,
  };
}

// Spring parameters (k, c): ζ = c / (2 * sqrt(k)) — calm, weighty Liquid Glass motion.
// Meniscus: ζ ≈ 0.68 (slow liquid tension ripple)
const MENISCUS_K = 120;
const MENISCUS_C = 14.8;
// Outer glass squircle: ζ ≈ 0.58 (restrained overshoot around 1.027)
const SHELL_K = 155;
const SHELL_C = 14.5;
// Inner `α` monogram: ζ ≈ 0.62 (weighted crystalline settle)
const GLYPH_K = 210;
const GLYPH_C = 18.0;
// Greeting text emergence & settle: ζ ≈ 0.69 (soft organic lift)
const GREET_K = 135;
const GREET_C = 16.0;
// Greeting capsule elastic width morph: ζ ≈ 0.70 (subtle liquid droplet overshoot)
const CAPSULE_K = 96;
const CAPSULE_C = 13.8;
// Flight transfer: ζ ≈ 0.91 (silky, slow-glide deceleration into the client header)
const FLIGHT_K = 48;
const FLIGHT_C = 12.6;
// Post-dock magnetic click: ζ ≈ 0.75 (tiny crisp glass lock at 26 px)
const DOCK_K = 230;
const DOCK_C = 22.8;

// 5 absolute cubic Bezier segments matching `ALPHA_PATH_D` exactly.
type CubicSeg = [Point2D, Point2D, Point2D, Point2D];
const ALPHA_SEGMENTS: readonly CubicSeg[] = [
  [{ x: 44.2, y: 21.2 }, { x: 42.1, y: 30.0 }, { x: 37.2, y: 45.0 }, { x: 26.8, y: 45.0 }],
  [{ x: 26.8, y: 45.0 }, { x: 20.4, y: 45.0 }, { x: 16.7, y: 40.5 }, { x: 18.1, y: 33.7 }],
  [{ x: 18.1, y: 33.7 }, { x: 19.6, y: 26.5 }, { x: 24.6, y: 21.6 }, { x: 30.1, y: 22.5 }],
  [{ x: 30.1, y: 22.5 }, { x: 35.4, y: 23.3 }, { x: 37.7, y: 28.8 }, { x: 40.1, y: 35.2 }],
  [{ x: 40.1, y: 35.2 }, { x: 42.0, y: 40.3 }, { x: 44.3, y: 43.4 }, { x: 48.1, y: 41.6 }],
];

function evalCubic(seg: CubicSeg, t: number): Point2D {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  const a = mt2 * mt;
  const b = 3 * mt2 * t;
  const c = 3 * mt * t2;
  const d = t2 * t;
  return {
    x: a * seg[0].x + b * seg[1].x + c * seg[2].x + d * seg[3].x,
    y: a * seg[0].y + b * seg[1].y + c * seg[2].y + d * seg[3].y,
  };
}

/** Precomputes uniform arc-length samples along `ALPHA_PATH_D` without touching DOM/SVG layout. */
function buildUniformAlphaSamples(count: number): readonly Point2D[] {
  const perSeg = 48;
  const dense: Point2D[] = [];
  const cumLen: number[] = [0];
  let acc = 0;
  for (let s = 0; s < ALPHA_SEGMENTS.length; s += 1) {
    const seg = ALPHA_SEGMENTS[s];
    const startI = s === 0 ? 0 : 1;
    for (let i = startI; i <= perSeg; i += 1) {
      const pt = evalCubic(seg, i / perSeg);
      if (dense.length > 0) {
        const prev = dense[dense.length - 1];
        acc += Math.hypot(pt.x - prev.x, pt.y - prev.y);
        cumLen.push(acc);
      }
      dense.push(pt);
    }
  }
  const total = acc || 1;
  const uniform: Point2D[] = [];
  let cursor = 0;
  for (let k = 0; k < count; k += 1) {
    const target = (k / (count - 1)) * total;
    while (cursor < cumLen.length - 2 && cumLen[cursor + 1] < target) {
      cursor += 1;
    }
    const segLen = cumLen[cursor + 1] - cumLen[cursor];
    const frac = segLen > 1e-6 ? (target - cumLen[cursor]) / segLen : 0;
    const p0 = dense[cursor];
    const p1 = dense[cursor + 1];
    uniform.push({
      x: p0.x + (p1.x - p0.x) * frac,
      y: p0.y + (p1.y - p0.y) * frac,
    });
  }
  return uniform;
}

export const ALPHA_ARC_SAMPLES: readonly Point2D[] = buildUniformAlphaSamples(96);

/** Samples the precomputed uniform arc-length `α` curve at normalized progress `u ∈ [0, 1]`. */
export function sampleAlphaArc(u: number): Point2D {
  const clamped = clamp(Number.isFinite(u) ? u : 0, 0, 1);
  const scaled = clamped * (ALPHA_ARC_SAMPLES.length - 1);
  const i0 = Math.floor(scaled);
  const i1 = Math.min(ALPHA_ARC_SAMPLES.length - 1, i0 + 1);
  const frac = scaled - i0;
  const p0 = ALPHA_ARC_SAMPLES[i0];
  const p1 = ALPHA_ARC_SAMPLES[i1];
  return {
    x: p0.x + (p1.x - p0.x) * frac,
    y: p0.y + (p1.y - p0.y) * frac,
  };
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  return Math.max(lo, Math.min(hi, value));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

let memorySeenFallback = false;
let seenWriteFailed = false;

/** Returns whether the one-time first-launch welcome intro was already finished or skipped. */
export function hasSeenWelcome(): boolean {
  try {
    return localStorage.getItem(WELCOME_SEEN_KEY) === "1" || (seenWriteFailed && memorySeenFallback);
  } catch {
    return memorySeenFallback;
  }
}

/** Persists completion/skip (never called on mount). Safe when storage is blocked. */
export function markWelcomeSeen(): void {
  memorySeenFallback = true;
  try {
    localStorage.setItem(WELCOME_SEEN_KEY, "1");
    seenWriteFailed = false;
  } catch {
    seenWriteFailed = true;
    // Storage unavailable (e.g. QuotaExceededError); memory fallback prevents repeat within this session.
  }
}

/** Determines whether the intro should run in full physics mode, eco fade, or instant skip. */
export function resolveWelcomeMode(): WelcomeRunMode {
  if (typeof document !== "undefined") {
    if (document.hidden) return "skip";
    const ds = document.documentElement.dataset;
    if (ds.reducedMotion === "true" || ds.bgIdle === "true") return "skip";
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return "skip";
    } catch {
      // Ignore matchMedia errors in synthetic environments.
    }
  }
  if (typeof document !== "undefined") {
    const ds = document.documentElement.dataset;
    if (ds.eco === "true" || ds.hq === "false") return "fade";
  }
  return "full";
}

/** Reads the validated positive duration scale (`< 1` faster, `> 1` slower) once per tick. */
export function readAnimDurationScale(): number {
  if (typeof document === "undefined") return 1;
  const speed = document.documentElement.dataset.animSpeed;
  if (speed === "fast") return 0.74;
  if (speed === "smooth") return 1.3;
  return 1;
}

/** Computes safe, exact area-preserving (`sx * sy === 1`) stretch aligned to velocity `(vx, vy)`. */
export function computeVelocityDeform(
  vx: number,
  vy: number,
  referenceLength: number,
  prevAngle: number,
  maxStretch = MAX_FLIGHT_STRETCH,
): VelocityDeform {
  const safeVx = Number.isFinite(vx) ? vx : 0;
  const safeVy = Number.isFinite(vy) ? vy : 0;
  const safePrev = Number.isFinite(prevAngle) ? prevAngle : 0;
  const ref = Number.isFinite(referenceLength) && referenceLength > 1 ? referenceLength : 240;
  const speed = Math.hypot(safeVx, safeVy);
  const angle = speed > SPEED_EPS ? Math.atan2(safeVy, safeVx) : safePrev;
  const capLog = Math.log(Math.max(1, Number.isFinite(maxStretch) ? maxStretch : MAX_FLIGHT_STRETCH));
  const q = clamp((0.024 * speed) / ref, 0, capLog);
  const sx = Math.exp(q);
  const sy = Math.exp(-q);
  const tiltDeg = clamp((safeVx / Math.max(180, ref * 1.4)) * 2.1, -2.0, 2.0);
  return { angle, sx, sy, tiltDeg };
}

/** Evaluates a graceful quadratic Bezier flight arc + analytic derivative `dP/dq`. */
export function evalFlightArc(
  from: RectBox,
  to: RectBox,
  qRaw: number,
): { x: number; y: number; dxDq: number; dyDq: number; dist: number } {
  const q = clamp(qRaw, 0, 1.04);
  const fx = from.left;
  const fy = from.top;
  const tx = to.left;
  const ty = to.top;
  const dist = Math.hypot(tx - fx, ty - fy);
  // Lift control point gently upward/outward so the glass icon arcs naturally rather than sliding rigidly.
  const lift = Math.min(38, dist * 0.11);
  const cx = (fx + tx) * 0.5 + (tx < fx ? 14 : -14) * Math.min(1, dist / 260);
  const cy = (fy + ty) * 0.5 - lift;
  const mt = 1 - q;
  return {
    x: mt * mt * fx + 2 * mt * q * cx + q * q * tx,
    y: mt * mt * fy + 2 * mt * q * cy + q * q * ty,
    dxDq: 2 * mt * (cx - fx) + 2 * q * (tx - cx),
    dyDq: 2 * mt * (cy - fy) + 2 * q * (ty - cy),
    dist,
  };
}

/**
 * Computes child-local X offsets and horizontal counter-scale inside the `scaleX(pillScaleX)`
 * clipped lens container so the lens center aligns 1:1 with `edgePct = lensProgress * 100`
 * on the unscaled `capsuleBaseW` text stack in both LTR and RTL sweep directions.
 */
export function computeLensTransform(
  lensProgress: number,
  capsuleBaseW: number,
  pillScaleX: number,
  isRtl: boolean,
): {
  waveX: number;
  dewTopX: number;
  dewBotX: number;
  invScaleX: number;
  screenOffsetX: number;
} {
  const safeProgress = Number.isFinite(lensProgress) ? lensProgress : 0;
  const safeW = Number.isFinite(capsuleBaseW) && capsuleBaseW > 0 ? capsuleBaseW : 248;
  const safeScale = Number.isFinite(pillScaleX) && pillScaleX > 0.05 ? pillScaleX : 1;
  const norm = isRtl ? 1 - safeProgress : safeProgress;
  const screenOffsetX = (norm - 0.5) * safeW;
  const invScaleX = 1 / safeScale;
  const dewDelta = isRtl ? -6 : 6;
  return {
    waveX: screenOffsetX * invScaleX,
    dewTopX: (screenOffsetX + dewDelta) * invScaleX,
    dewBotX: (screenOffsetX - dewDelta) * invScaleX,
    invScaleX,
    screenOffsetX,
  };
}

/** Creates the initial centered frame state (`dt = 0` on frame 1). */
export function createWelcomePhysics(from: RectBox, durationScale = 1): WelcomeFrameState {
  const p0 = sampleAlphaArc(0);
  return {
    time: 0,
    springTime: 0,
    accum: 0,
    timelineLocked: false,
    timeline: buildWelcomeTimeline(durationScale),
    meniscusOpacity: 0,
    meniscusSx: 0.86,
    meniscusVx: 0.32,
    meniscusSy: 1 / 0.86,
    shellOpacity: 0,
    shellScale: 0.75,
    shellVel: 0.58,
    iconBreathScale: 1,
    sheenOpacity: 0,
    glyphOpacity: 0,
    glyphScale: 0.82,
    glyphVel: 0.36,
    cometX: p0.x,
    cometY: p0.y,
    cometOpacity: 0,
    causticProgress: -0.35,
    causticOpacity: 0,
    greetingPhase: "hidden",
    localeLocked: false,
    readyToMeasureSlot: false,
    capsuleOpacity: 0,
    capsuleWidthT: 0,
    capsuleWidthVel: 0,
    capsuleSquishY: 1,
    capsuleRimGlow: 0,
    greekOpacity: 0,
    greekScale: 0.94,
    greekVel: 0.14,
    greekLiftPx: 11,
    localOpacity: 0,
    localScale: 0.955,
    localVel: 0,
    localLiftPx: 6,
    morphProgress: 0,
    morphIntensity: 0,
    lensProgress: -0.25,
    settleGlintProgress: -0.3,
    settleGlintOpacity: 0,
    wordmarkOpacity: 0,
    wordmarkLiftPx: 8,
    flightQ: 0,
    flightVel: 0.14,
    flightX: from.left,
    flightY: from.top,
    flightSize: from.width,
    deformAngle: 0,
    deformSx: 1,
    deformSy: 1,
    tiltDeg: 0,
    rgbOpacity: 0,
    finalAssetOpacity: 0,
    dockImpulsed: false,
    dockScale: 1,
    dockVel: 0,
    backdropOpacity: 1,
    overlayOpacity: 1,
    revealTriggered: false,
    done: false,
  };
}

/**
 * Advances the welcome intro by `dtRealSeconds`.
 *
 * The phase clock (`state.time`) tracks real elapsed time up to `0.35 s`/frame so slow
 * 10–15 FPS sessions and transient 300 ms hitches stay synchronized with the wall watchdog
 * without cutting off mid-greeting, while giant timestamp/tab spikes stay safely bounded.
 * Springs use fixed `1/120 s` substeps up to `50 ms`/frame (`MAX_SUBSTEPS = 6`) plus an
 * unconditionally stable closed-form analytical catch-up (`stepScalar`) for frames `> 50 ms`.
 */
export function stepWelcomePhysics(
  state: WelcomeFrameState,
  dtRealSeconds: number,
  durationScaleRaw: number,
  from: RectBox,
  to: RectBox,
  replayWithoutTarget = false,
): WelcomeFrameState {
  if (state.done) return state;

  if (!state.timelineLocked) {
    state.timeline = buildWelcomeTimeline(durationScaleRaw);
    state.timelineLocked = true;
  }

  const rawDt = Number.isFinite(dtRealSeconds) && dtRealSeconds > 0 ? dtRealSeconds : 0;
  const phaseDt = clamp(rawDt, 0, MAX_PHASE_DT_S);
  state.time += phaseDt;

  const springDt = clamp(rawDt, 0, MAX_SPRING_DT_S);
  state.accum = Math.min(state.accum + springDt, SUBSTEP_S * MAX_SUBSTEPS);
  let steps = 0;
  while (state.accum >= SUBSTEP_S - 1e-9 && steps < MAX_SUBSTEPS) {
    integrateSubstep(state, SUBSTEP_S);
    state.accum = Math.max(0, state.accum - SUBSTEP_S);
    steps += 1;
  }
  const catchupDt = state.time - (state.springTime + state.accum);
  if (catchupDt > 1e-6) {
    integrateSubstep(state, catchupDt);
  }

  deriveVisuals(state, from, to, replayWithoutTarget);
  return state;
}

function activeSlice(tNext: number, dtReal: number, start: number): number {
  return tNext > start ? Math.min(dtReal, tNext - start) : 0;
}

function integrateSubstep(state: WelcomeFrameState, dtReal: number): void {
  const tNext = state.springTime + dtReal;
  state.springTime = tNext;
  const tl = state.timeline;
  const invScale = 1 / tl.durationScale;

  [state.meniscusSx, state.meniscusVx] = stepScalar(
    state.meniscusSx,
    state.meniscusVx,
    1,
    dtReal * invScale,
    MENISCUS_K,
    MENISCUS_C,
  );
  state.meniscusSx = clamp(state.meniscusSx, 1 / MAX_MENISCUS_STRETCH, MAX_MENISCUS_STRETCH);
  state.meniscusSy = 1 / state.meniscusSx;

  const shellDt = activeSlice(tNext, dtReal, tl.shellStart);
  if (shellDt > 0) {
    [state.shellScale, state.shellVel] = stepScalar(
      state.shellScale,
      state.shellVel,
      1,
      shellDt * invScale,
      SHELL_K,
      SHELL_C,
    );
    state.shellScale = clamp(state.shellScale, 0.5, 1.18);
  }

  const glyphDt = activeSlice(tNext, dtReal, tl.glyphStart);
  if (glyphDt > 0) {
    [state.glyphScale, state.glyphVel] = stepScalar(
      state.glyphScale,
      state.glyphVel,
      1,
      glyphDt * invScale,
      GLYPH_K,
      GLYPH_C,
    );
    state.glyphScale = clamp(state.glyphScale, 0.5, 1.18);
  }

  const greekDt = activeSlice(tNext, dtReal, tl.greekInStart);
  if (greekDt > 0) {
    [state.greekScale, state.greekVel] = stepScalar(
      state.greekScale,
      state.greekVel,
      1,
      greekDt * invScale,
      GREET_K,
      GREET_C,
    );
    state.greekScale = clamp(state.greekScale, 0.88, 1.06);
  }

  const capsuleDt = activeSlice(tNext, dtReal, tl.morphStart);
  if (capsuleDt > 0) {
    [state.capsuleWidthT, state.capsuleWidthVel] = stepScalar(
      state.capsuleWidthT,
      state.capsuleWidthVel,
      1,
      capsuleDt * invScale,
      CAPSULE_K,
      CAPSULE_C,
    );
    state.capsuleWidthT = clamp(state.capsuleWidthT, -0.06, 1.08);
  }

  const localStart = tl.morphStart + (tl.morphEnd - tl.morphStart) * 0.22;
  const localDt = activeSlice(tNext, dtReal, localStart);
  if (localDt > 0) {
    [state.localScale, state.localVel] = stepScalar(
      state.localScale,
      state.localVel,
      1,
      localDt * invScale,
      GREET_K,
      GREET_C,
    );
    state.localScale = clamp(state.localScale, 0.88, 1.06);
  }

  const flightDt = activeSlice(tNext, dtReal, tl.flightStart);
  if (flightDt > 0) {
    [state.flightQ, state.flightVel] = stepScalar(
      state.flightQ,
      state.flightVel,
      1,
      flightDt * invScale,
      FLIGHT_K,
      FLIGHT_C,
    );
    state.flightQ = clamp(state.flightQ, 0, 1.03);

    if (!state.dockImpulsed && state.flightQ >= 0.96) {
      state.dockImpulsed = true;
      state.dockVel -= 0.34;
    }
  }

  if (state.dockImpulsed) {
    [state.dockScale, state.dockVel] = stepScalar(
      state.dockScale,
      state.dockVel,
      1,
      dtReal * invScale,
      DOCK_K,
      DOCK_C,
    );
    state.dockScale = clamp(state.dockScale, 0.88, 1.08);
  }
}

function deriveVisuals(
  state: WelcomeFrameState,
  from: RectBox,
  to: RectBox,
  replayWithoutTarget: boolean,
): void {
  const t = state.time;
  const tl = state.timeline;
  const s = tl.durationScale;

  if (!state.localeLocked && t >= tl.localeLockAt) {
    state.localeLocked = true;
  }
  if (!state.readyToMeasureSlot && t >= tl.flightStart - 0.03) {
    state.readyToMeasureSlot = true;
  }

  // Stage 1: ambient liquid glass meniscus pool
  const meniscusFadeOut = 1 - smoothstep(tl.flightStart, tl.flightStart + 0.56 * s, t);
  state.meniscusOpacity = smoothstep(0, 0.38 * s, t) * meniscusFadeOut;

  // Stage 2: outer frosted squircle shell
  state.shellOpacity = smoothstep(tl.shellStart, tl.shellStart + 0.34 * s, t);

  // Stage 3: internal sheen, alpha monogram, specular comet & dual caustic sweep
  state.sheenOpacity = smoothstep(tl.sheenStart, tl.sheenStart + 0.38 * s, t);
  state.glyphOpacity = smoothstep(tl.glyphStart, tl.glyphStart + 0.34 * s, t);

  const cometU = (t - tl.cometStart) / Math.max(0.001, tl.cometEnd - tl.cometStart);
  if (cometU > 0 && cometU < 1) {
    const easedU = cometU * cometU * (3 - 2 * cometU);
    const pt = sampleAlphaArc(easedU);
    state.cometX = pt.x;
    state.cometY = pt.y;
    state.cometOpacity = Math.sin(cometU * Math.PI);
  } else {
    state.cometOpacity = 0;
  }

  const c1 = (t - tl.causticStart) / Math.max(0.001, tl.causticEnd - tl.causticStart);
  const c2 = (t - tl.morphCausticStart) / Math.max(0.001, tl.morphCausticEnd - tl.morphCausticStart);
  if (c1 > 0 && c1 < 1) {
    state.causticProgress = -0.35 + c1 * 1.7;
    state.causticOpacity = Math.sin(c1 * Math.PI);
  } else if (c2 > 0 && c2 < 1) {
    // Synchronized softer caustic echo across the `α` tile during the greeting morph.
    state.causticProgress = -0.35 + c2 * 1.7;
    state.causticOpacity = Math.sin(c2 * Math.PI) * 0.56;
  } else {
    state.causticOpacity = 0;
  }

  // Acts 2–4: Greek greeting (`Γεια σου`) -> Liquid Glass lens morph -> Windows locale greeting
  const greekIn = smoothstep(tl.greekInStart, tl.greekInEnd, t);
  const textFadeOut = 1 - smoothstep(tl.textOutStart, tl.textOutEnd, t);

  if (t <= tl.greekInStart) {
    state.greetingPhase = "hidden";
    state.morphProgress = 0;
    state.morphIntensity = 0;
    state.lensProgress = -0.25;
    state.greekOpacity = 0;
    state.greekLiftPx = 11;
    state.localOpacity = 0;
    state.localLiftPx = 6;
    state.capsuleOpacity = 0;
    state.capsuleSquishY = 1;
    state.capsuleRimGlow = 0;
    state.iconBreathScale = 1;
  } else if (t < tl.morphStart) {
    state.greetingPhase = "greek";
    state.morphProgress = 0;
    state.morphIntensity = 0;
    state.lensProgress = -0.25;
    state.greekOpacity = greekIn;
    state.greekLiftPx = (1 - greekIn) * 11;
    state.localOpacity = 0;
    state.localLiftPx = 6;
    state.capsuleOpacity = greekIn * 0.58;
    state.capsuleSquishY = 1;
    state.capsuleRimGlow = greekIn * 0.24;
    state.iconBreathScale = 1;
  } else if (t < tl.morphEnd) {
    state.greetingPhase = "morph";
    const rawU = clamp((t - tl.morphStart) / Math.max(0.001, tl.morphEnd - tl.morphStart), 0, 1);
    // Quintic smootherstep for unhurried start, lush mid-wave refraction, and silky settle.
    const smoothU = rawU * rawU * rawU * (rawU * (rawU * 6 - 15) + 10);
    const bell = Math.pow(Math.sin(rawU * Math.PI), 0.85);
    state.morphProgress = smoothU;
    state.morphIntensity = bell;
    state.lensProgress = -0.24 + smoothU * 1.48;
    // Keep both layers visible while the directional optical mask reveals local behind the lens.
    state.greekOpacity = 1 - smoothstep(0.76, 0.99, smoothU);
    state.greekLiftPx = -smoothU * 1.5;
    state.localOpacity = smoothstep(0.01, 0.24, smoothU);
    state.localLiftPx = (1 - smoothstep(0.06, 0.78, smoothU)) * 2.2;
    state.capsuleOpacity = 0.58 + 0.42 * bell;
    // Subtle area-preserving vertical droplet squish coupled to capsule velocity & morph peak.
    const squishFactor = clamp(Math.abs(state.capsuleWidthVel) * 0.032 + bell * 0.026, 0, 0.048);
    state.capsuleSquishY = 1 - squishFactor * Math.sin(rawU * Math.PI * 2) * 0.55 + bell * 0.028;
    state.capsuleRimGlow = 0.24 + 0.76 * bell;
    // Coordinated gentle liquid-glass breath on the `α` icon right at morph peak.
    state.iconBreathScale = 1 + 0.032 * Math.sin(rawU * Math.PI);
  } else if (t < tl.textOutStart) {
    state.greetingPhase = "local";
    state.morphProgress = 1;
    state.morphIntensity = 0;
    state.lensProgress = 1.25;
    state.greekOpacity = 0;
    state.greekLiftPx = 0;
    state.localOpacity = 1;
    state.localLiftPx = 0;
    const relax = smoothstep(tl.morphEnd, tl.morphEnd + 0.38 * s, t);
    state.capsuleOpacity = 0.66 - relax * 0.1;
    state.capsuleSquishY = 1;
    state.capsuleRimGlow = 0.38 - relax * 0.14;
    state.iconBreathScale = 1;
  } else {
    state.greetingPhase = "out";
    state.morphProgress = 1;
    state.morphIntensity = 0;
    state.lensProgress = 1.25;
    state.greekOpacity = 0;
    state.greekLiftPx = 0;
    state.localOpacity = textFadeOut;
    state.localLiftPx = -(1 - textFadeOut) * 9;
    state.capsuleOpacity = 0.56 * textFadeOut;
    state.capsuleSquishY = 1;
    state.capsuleRimGlow = 0.24 * textFadeOut;
    state.iconBreathScale = 1;
  }

  // Delicate finishing specular glint along the capsule rim right after local greeting settles
  const glintU = (t - tl.morphEnd) / Math.max(0.001, tl.settleGlintEnd - tl.morphEnd);
  if (glintU > 0 && glintU < 1) {
    state.settleGlintProgress = -0.3 + glintU * 1.6;
    state.settleGlintOpacity = Math.sin(glintU * Math.PI) * 0.62 * textFadeOut;
  } else {
    state.settleGlintOpacity = 0;
  }

  // Subtle `project_alpha` caption below the greeting prior to flight
  const wmIn = smoothstep(tl.brandInStart, tl.brandInEnd, t);
  state.wordmarkOpacity = wmIn * textFadeOut;
  state.wordmarkLiftPx = (1 - wmIn) * 8 - (1 - textFadeOut) * 6;

  // Stage 5: slow curved physics flight into header logo slot
  const q = clamp(state.flightQ, 0, 1);
  const arc = evalFlightArc(from, to, state.flightQ);
  state.flightX = arc.x;
  state.flightY = arc.y;
  state.flightSize = from.width + (to.width - from.width) * q;

  // Velocity in CSS px/s along the arc (scaled into real velocity)
  const vx = (arc.dxDq * state.flightVel) / s;
  const vy = (arc.dyDq * state.flightVel) / s;
  const deform = computeVelocityDeform(
    vx,
    vy,
    Math.max(160, arc.dist),
    state.deformAngle,
  );
  // Damp stretch smoothly to identity as icon arrives at the slot
  const arriveFade = 1 - smoothstep(0.76, 0.985, q);
  state.deformAngle = deform.angle;
  state.deformSx = 1 + (deform.sx - 1) * arriveFade;
  state.deformSy = 1 / state.deformSx;
  state.tiltDeg = deform.tiltDeg * arriveFade;

  // Delicate outer 0.5 px RGB chromatic edge vanishes smoothly before landing at 26 px
  state.rgbOpacity = state.shellOpacity * (1 - smoothstep(0.06, 0.78, q));
  // Crossfade staged vector optics into the exact final `packAsset` image before docking
  state.finalAssetOpacity = smoothstep(0.58, 0.92, q);

  // Backdrop dissolves smoothly to unveil the animating Login card
  state.backdropOpacity = 1 - smoothstep(tl.flightStart + 0.08 * s, tl.flightStart + 0.78 * s, t);

  if (!state.revealTriggered && t >= tl.revealStart) {
    state.revealTriggered = true;
  }

  const flightSettled =
    t >= tl.flightStart + 0.45 * s &&
    Math.abs(1 - state.flightQ) < 0.004 &&
    Math.abs(state.flightVel) < 0.025 &&
    Math.abs(1 - state.dockScale) < 0.003 &&
    Math.abs(state.dockVel) < 0.03;

  if (replayWithoutTarget) {
    // Play both greetings completely; then hold icon centered and dissolve gracefully.
    state.flightX = from.left;
    state.flightY = from.top;
    state.flightSize = from.width;
    state.deformSx = 1;
    state.deformSy = 1;
    state.tiltDeg = 0;
    state.finalAssetOpacity = 0;
    state.overlayOpacity = 1 - smoothstep(tl.flightStart, tl.flightStart + tl.replayFadeDuration, t);
    state.backdropOpacity = state.overlayOpacity;
    if (t >= tl.flightStart + tl.replayFadeDuration + 0.04 || t >= tl.hardCap) {
      state.overlayOpacity = 0;
      state.backdropOpacity = 0;
      state.capsuleOpacity = 0;
      state.localOpacity = 0;
      state.greekOpacity = 0;
      state.wordmarkOpacity = 0;
      state.revealTriggered = true;
      state.done = true;
    }
    return;
  }

  state.overlayOpacity = 1;

  if (flightSettled || t >= tl.hardCap) {
    state.flightQ = 1;
    state.flightVel = 0;
    state.flightX = to.left;
    state.flightY = to.top;
    state.flightSize = to.width;
    state.deformSx = 1;
    state.deformSy = 1;
    state.tiltDeg = 0;
    state.iconBreathScale = 1;
    state.rgbOpacity = 0;
    state.finalAssetOpacity = 1;
    state.dockScale = 1;
    state.dockVel = 0;
    state.capsuleOpacity = 0;
    state.greekOpacity = 0;
    state.localOpacity = 0;
    state.morphProgress = 1;
    state.morphIntensity = 0;
    state.wordmarkOpacity = 0;
    state.backdropOpacity = 0;
    state.overlayOpacity = 0;
    state.revealTriggered = true;
    state.done = true;
  }
}

/** Computes a centered hero box lifted gently to frame the Liquid Glass greeting below. */
export function centeredHeroBox(viewportW: number, viewportH: number): RectBox {
  const safeW = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 960;
  const safeH = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 680;
  const size = Math.min(HERO_ICON_SIZE, Math.max(72, Math.round(Math.min(safeW, safeH) * 0.2)));
  const verticalLift = Math.min(58, Math.max(24, Math.round(safeH * 0.085)));
  return {
    left: (safeW - size) * 0.5,
    top: Math.max(28, (safeH - size) * 0.5 - verticalLift),
    width: size,
    height: size,
  };
}

/** Measures the real `[data-welcome-logo-slot]` in a single batch; falls back gracefully when absent. */
export function measureLogoSlot(
  viewportW: number,
  viewportH: number,
): { box: RectBox; found: boolean; element: HTMLElement | null } {
  if (typeof document !== "undefined") {
    const el = document.querySelector<HTMLElement>("[data-welcome-logo-slot]");
    if (el && typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      if (r.width >= 8 && r.height >= 8) {
        return {
          box: { left: r.left, top: r.top, width: r.width, height: r.height },
          found: true,
          element: el,
        };
      }
    }
  }
  const safeW = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 960;
  const safeH = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 680;
  return {
    box: {
      left: Math.max(24, safeW * 0.14),
      top: Math.max(24, safeH * 0.14),
      width: DEFAULT_SLOT_SIZE,
      height: DEFAULT_SLOT_SIZE,
    },
    found: false,
    element: null,
  };
}
