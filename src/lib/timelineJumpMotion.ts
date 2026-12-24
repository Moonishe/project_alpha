/** A short, interruptible timeline journey. Long distances seek behind a brief
 * viewport veil, then scroll through at most a small neighborhood. This avoids
 * mounting and decoding every virtual row between far-apart messages. */
export type TimelineJumpPort = {
  top: () => number;
  viewport: () => number;
  target: () => number | null;
  move: (top: number) => void;
  current: () => boolean;
  restricted: () => boolean;
  veil: (covered: boolean) => void;
  approach?: () => void;
  finish: (arrived: boolean) => void;
};

type FrameClock = {
  request: (callback: FrameRequestCallback) => number;
  cancel: (id: number) => void;
};

const defaultClock: FrameClock = {
  request: callback => requestAnimationFrame(callback),
  cancel: id => cancelAnimationFrame(id),
};

const COVER_MS = 90;
const FAR_VIEWPORTS = 2.5;
const LAND_VIEWPORTS = 0.75;
const MIN_MOVE_MS = 160;
const MAX_MOVE_MS = 340;

function ease(t: number) {
  // Symmetric acceleration/deceleration: no initial velocity spike.
  return t * t * (3 - 2 * t);
}

/** The owner must cancel on explicit scroll gestures and new navigation.
 * Frame callbacks also check the owner's generation and external scroll. */
export function startTimelineJump(port: TimelineJumpPort, clock = defaultClock) {
  let frame: number | null = null;
  let live = true;
  let phaseStarted: number | null = null;
  let phase: "cover" | "land" = "land";
  let origin = port.top();
  let lastApplied = origin;
  let duration = MIN_MOVE_MS;

  function done(arrived: boolean) {
    if (!live) return;
    live = false;
    if (frame !== null) clock.cancel(frame);
    frame = null;
    port.veil(false);
    port.finish(arrived);
  }

  function beginLanding(destination: number) {
    origin = port.top();
    lastApplied = origin;
    duration = Math.max(MIN_MOVE_MS, Math.min(MAX_MOVE_MS,
      160 + 150 * Math.abs(destination - origin) / Math.max(1, port.viewport())));
    phase = "land";
    phaseStarted = null;
  }

  function schedule() {
    if (live) frame = clock.request(step);
  }

  function step(now: number) {
    frame = null;
    if (!live) return;
    if (!port.current()) return done(false);
    // A native scrollbar jump or external navigation must win over the animation.
    if (Math.abs(port.top() - lastApplied) > 3) return done(false);
    const destination = port.target();
    if (destination === null) return done(false);
    if (port.restricted()) return done(true);
    phaseStarted ??= now;
    if (phase === "cover") {
      if (now - phaseStarted < COVER_MS) return schedule();
      const direction = Math.sign(destination - port.top());
      port.move(destination - direction * Math.min(Math.abs(destination - port.top()), port.viewport() * LAND_VIEWPORTS));
      beginLanding(destination);
      port.veil(false);
      return schedule();
    }
    const progress = Math.min(1, Math.max(0, (now - phaseStarted) / duration));
    if (progress === 1) return done(true);
    // The target may be a model height initially and an actual DOM rect later.
    // Recompute each frame so measurements made during the trip do not leave
    // a stale destination; final precise placement belongs to the owner.
    port.move(origin + (destination - origin) * ease(progress));
    lastApplied = port.top();
    if (progress >= 0.72) port.approach?.();
    schedule();
  }

  const destination = port.target();
  if (!port.current() || destination === null) done(false);
  else if (port.restricted() || Math.abs(destination - origin) <= 2) done(true);
  else if (Math.abs(destination - origin) > Math.max(1, port.viewport()) * FAR_VIEWPORTS) {
    phase = "cover";
    port.veil(true);
    schedule();
  } else {
    beginLanding(destination);
    schedule();
  }

  return {
    cancel: () => done(false),
    /** Anchor-height compensation is not manual scroll. Adopt that shift so
     * the animation's remaining distance stays continuous. */
    shift(appliedDelta: number) {
      if (!live || !Number.isFinite(appliedDelta) || !appliedDelta) return;
      if (Math.abs(port.top() - appliedDelta - lastApplied) > 3) {
        done(false);
        return;
      }
      origin += appliedDelta;
      lastApplied += appliedDelta;
    },
  };
}
