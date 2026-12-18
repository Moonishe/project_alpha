import {
  getMotionPolicySnapshot,
  subscribeMotionPolicy,
  type MotionPolicySnapshot,
} from "./liquidGlass/motionPolicy";

/**
 * One low frequency particle loop shared by every spoiler in the document.
 * Registration is deliberately canvas based: text and media spoilers can use
 * the same compositor-friendly reveal without creating one RAF per message.
 */
export const SPOILER_FPS = 30;
const FRAME_MS = 1000 / SPOILER_FPS;
const MAX_DPR = 1.5;
const MAX_PARTICLES = 36;

type Entry = {
  canvas: HTMLCanvasElement;
  visible: boolean;
  seed: number;
  dpr: number;
  cssWidth: number;
  cssHeight: number;
};

const entries = new Map<HTMLCanvasElement, Entry>();
let raf: number | null = null;
let lastFrame = 0;
let policyStop: (() => void) | null = null;
let resizeObserver: ResizeObserver | null = null;
let policy: MotionPolicySnapshot;

function restricted(snapshot = policy ?? getMotionPolicySnapshot()): boolean {
  return snapshot.reducedMotion || snapshot.eco || snapshot.bgIdle || snapshot.hidden;
}

function resize(entry: Entry): void {
  const rect = entry.canvas.getBoundingClientRect?.();
  const width = Math.max(1, Math.round(rect?.width || entry.canvas.clientWidth || 1));
  const height = Math.max(1, Math.round(rect?.height || entry.canvas.clientHeight || 1));
  const dpr = Math.min(MAX_DPR, Math.max(1, typeof devicePixelRatio === "number" ? devicePixelRatio : 1));
  if (entry.cssWidth !== width || entry.cssHeight !== height || entry.dpr !== dpr) {
    entry.cssWidth = width;
    entry.cssHeight = height;
    entry.dpr = dpr;
    entry.canvas.width = Math.max(1, Math.round(width * dpr));
    entry.canvas.height = Math.max(1, Math.round(height * dpr));
  }
}

function draw(entry: Entry, time: number, staticFrame = false): void {
  const { cssWidth: width, cssHeight: height, dpr } = entry;
  const ctx = entry.canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, entry.canvas.width, entry.canvas.height);
  // Density follows area, with a hard cap so long messages cannot create a
  // proportional CPU cost. The logical coordinates stay independent of DPR.
  const count = Math.min(MAX_PARTICLES, Math.max(8, Math.round((width * height) / 600)));
  const phase = staticFrame ? 0 : time / 1000;
  ctx.fillStyle = staticFrame ? "rgba(255,255,255,.20)" : "rgba(255,255,255,.34)";
  for (let i = 0; i < count; i += 1) {
    const seed = entry.seed + i * 0.754877666;
    const x = ((Math.sin(seed * 12.9898) * 43758.5453) % 1 + 1) % 1 * width;
    const baseY = ((Math.sin(seed * 78.233) * 24634.6345) % 1 + 1) % 1 * height;
    const drift = staticFrame ? 0 : Math.sin(phase * 1.8 + seed) * Math.max(1, height * 0.08);
    const radius = (0.55 + ((i * 17) % 7) / 14) * dpr;
    ctx.beginPath();
    ctx.arc(x * dpr, (baseY + drift) * dpr, radius, 0, Math.PI * 2);
    ctx.fill();
  }
}

function stopTicker(): void {
  if (raf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
  raf = null;
}

function hasVisibleEntry(): boolean {
  for (const entry of entries.values()) if (entry.visible) return true;
  return false;
}

function frame(now: number): void {
  raf = null;
  if (restricted() || !hasVisibleEntry()) return;
  if (now - lastFrame < FRAME_MS) {
    schedule();
    return;
  }
  lastFrame = now;
  for (const entry of entries.values()) {
    if (entry.visible) draw(entry, now);
  }
  schedule();
}

function schedule(): void {
  if (raf !== null || !hasVisibleEntry() || restricted()) return;
  if (typeof requestAnimationFrame === "function") raf = requestAnimationFrame(frame);
}

function onPolicyChange(snapshot: MotionPolicySnapshot): void {
  policy = snapshot;
  if (restricted(snapshot)) {
    stopTicker();
    for (const entry of entries.values()) {
      if (entry.visible) draw(entry, 0, true);
    }
  } else {
    schedule();
  }
}

function ensurePolicySubscription(): void {
  if (!policyStop) {
    // A previous empty period has no listener to keep this cached snapshot
    // current. Read the policy again before subscribing for new canvases.
    policy = getMotionPolicySnapshot();
    policyStop = subscribeMotionPolicy(onPolicyChange);
  }
  if (!resizeObserver && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver((changes) => {
      for (const change of changes) {
        const entry = entries.get(change.target as HTMLCanvasElement);
        if (!entry) continue;
        resize(entry);
        if (!entry.visible) continue;
        if (restricted()) draw(entry, 0, true);
        else schedule();
      }
    });
  }
}

function releasePolicySubscription(): void {
  if (entries.size > 0 || !policyStop) return;
  policyStop();
  policyStop = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
}

export type SpoilerCanvasHandle = {
  setVisible: (visible: boolean) => void;
  dispose: () => void;
};

/** Register one canvas; callers must still set visibility from IntersectionObserver. */
export function registerSpoilerCanvas(canvas: HTMLCanvasElement): SpoilerCanvasHandle {
  let entry = entries.get(canvas);
  if (!entry) {
    entry = {
      canvas,
      visible: false,
      seed: Math.random() * 1000,
      dpr: 0,
      cssWidth: 0,
      cssHeight: 0,
    };
    entries.set(canvas, entry);
    resize(entry);
    ensurePolicySubscription();
    resizeObserver?.observe(canvas);
    draw(entry, 0, true);
  }
  let active = true;
  return {
    setVisible(visible: boolean) {
      if (!active) return;
      entry!.visible = visible;
      if (visible) {
        resize(entry!);
        draw(entry!, 0, true);
        schedule();
      } else {
        if (!hasVisibleEntry()) stopTicker();
      }
    },
    dispose() {
      if (!active) return;
      active = false;
      resizeObserver?.unobserve(canvas);
      entries.delete(canvas);
      if (!hasVisibleEntry()) stopTicker();
      releasePolicySubscription();
    },
  };
}

/** Test/diagnostic surface; no component should need to call this. */
export function getSpoilerTickerStats(): { entries: number; running: boolean; fps: number } {
  return { entries: entries.size, running: raf !== null, fps: SPOILER_FPS };
}
