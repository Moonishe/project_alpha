import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPillSpring, overscroll, pauseAllSprings, rubberBandOffset, squish, stepScalar } from "../index";
import { resolveOverscrollPhysics } from "../overscroll";

type Listener = (event: unknown) => void;

function makeMockElement(rect = { left: 0, top: 0, width: 100, height: 32 }) {
  const listeners = new Map<string, Set<Listener>>();
  const el = {
    dataset: {} as Record<string, string>,
    style: {
      transform: "",
      opacity: "",
      width: "",
      height: "",
      transformOrigin: "",
      willChange: "",
    },
    scrollLeft: 0,
    scrollTop: 0,
    clientLeft: 0,
    clientTop: 0,
    offsetParent: null as unknown,
    offsetLeft: rect.left,
    offsetTop: rect.top,
    offsetWidth: rect.width,
    offsetHeight: rect.height,
    getBoundingClientRect: () => ({ ...rect }),
    setPointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => true),
    releasePointerCapture: vi.fn(),
    addEventListener(type: string, fn: Listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: Listener) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event: Record<string, unknown> = {}) {
      for (const fn of listeners.get(type) ?? []) {
        fn({ type, button: 0, pointerId: 1, pointerType: "mouse", clientX: 0, clientY: 0, ...event });
      }
    },
    _setRect(next: Partial<typeof rect>) {
      Object.assign(rect, next);
    },
  };
  return el;
}

describe("liquidGlass spring physics", () => {
  let reducedMotion = false;
  let rafCount = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    reducedMotion = false;
    rafCount = 0;

    vi.stubGlobal("document", { documentElement: { dataset: { eco: "false" } } });
    vi.stubGlobal("window", {
      matchMedia: (q: string) => ({
        matches: q.includes("prefers-reduced-motion") ? reducedMotion : false,
      }),
    });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCount += 1;
      return setTimeout(() => cb(performance.now()), 16) as unknown as number;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
    });
  });

  afterEach(() => {
    pauseAllSprings();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("squishes on pointerdown, supports dragPull, bounces back on pointerup, and auto-stops rAF", () => {
    const node = makeMockElement();
    const handle = squish(node as unknown as HTMLElement, { dragPull: true, scale: 0.92 });

    node.dispatch("pointerdown", { clientX: 10, clientY: 10 });
    expect(node.dataset.pressed).toBe("true");
    vi.advanceTimersByTime(16);
    expect(node.style.transform).toContain("scale(");

    node.dispatch("pointermove", { clientX: 50, clientY: 10 });
    vi.advanceTimersByTime(32);
    expect(node.style.transform).toContain("translate3d(");

    node.dispatch("pointerup", { clientX: 50, clientY: 10 });
    expect(node.dataset.pressed).toBeUndefined();
    vi.advanceTimersByTime(2000);
    // Settled cleanly to rest and stopped scheduling frames.
    expect(node.style.transform).toBe("");
    const settledCount = rafCount;
    vi.advanceTimersByTime(500);
    expect(rafCount).toBe(settledCount);

    handle.destroy();
  });

  it("resets cleanly on pointercancel and mid-press lostpointercapture", () => {
    const node = makeMockElement();
    const handle = squish(node as unknown as HTMLElement, { dragPull: true });

    node.dispatch("pointerdown", { clientX: 0, clientY: 0 });
    expect(node.dataset.pressed).toBe("true");
    vi.advanceTimersByTime(32);
    expect(node.style.transform).not.toBe("");

    node.dispatch("pointercancel");
    expect(node.style.transform).toBe("");
    expect(node.dataset.pressed).toBeUndefined();

    node.dispatch("pointerdown", { clientX: 0, clientY: 0 });
    expect(node.dataset.pressed).toBe("true");
    vi.advanceTimersByTime(32);
    expect(node.style.transform).not.toBe("");

    node.dispatch("lostpointercapture");
    expect(node.style.transform).toBe("");
    expect(node.dataset.pressed).toBeUndefined();

    handle.destroy();
  });

  it("resets squish cleanly on pointerleave when dragPull is false", () => {
    const node = makeMockElement();
    const handle = squish(node as unknown as HTMLElement, { dragPull: false });

    node.dispatch("pointerdown", { clientX: 4, clientY: 4 });
    expect(node.dataset.pressed).toBe("true");
    vi.advanceTimersByTime(16);
    expect(node.style.transform).not.toBe("");

    node.dispatch("pointerleave");
    expect(node.dataset.pressed).toBeUndefined();
    vi.advanceTimersByTime(2000);
    expect(node.style.transform).toBe("");

    handle.destroy();
  });

  it("drives horizontal and vertical pill springs using compositor transforms only", () => {
    const container = makeMockElement({ left: 0, top: 0, width: 300, height: 40 });
    const pill = makeMockElement({ left: 0, top: 0, width: 0, height: 0 });
    const tab1 = makeMockElement({ left: 8, top: 4, width: 80, height: 32 });
    const tab2 = makeMockElement({ left: 100, top: 4, width: 120, height: 32 });

    const xSpring = createPillSpring(
      container as unknown as HTMLElement,
      pill as unknown as HTMLElement,
      "x",
    );
    xSpring.sync(tab1 as unknown as HTMLElement);
    expect(pill.style.transform).toContain("translate3d(8.00px, 4.00px, 0)");

    xSpring.sync(tab2 as unknown as HTMLElement);
    vi.advanceTimersByTime(32);
    expect(pill.style.transform).toContain("scaleX(");
    vi.advanceTimersByTime(2000);
    expect(pill.style.transform).toContain("translate3d(100.00px, 4.00px, 0)");
    xSpring.destroy();

    // Vertical ("y") side folder rail
    const rail = makeMockElement({ left: 0, top: 0, width: 64, height: 400 });
    const vPill = makeMockElement({ left: 0, top: 0, width: 0, height: 0 });
    const f1 = makeMockElement({ left: 6, top: 10, width: 52, height: 44 });
    const f2 = makeMockElement({ left: 6, top: 70, width: 52, height: 56 });

    const ySpring = createPillSpring(
      rail as unknown as HTMLElement,
      vPill as unknown as HTMLElement,
      "y",
    );
    ySpring.sync(f1 as unknown as HTMLElement);
    expect(vPill.style.transform).toContain("translate3d(6.00px, 10.00px, 0)");

    ySpring.sync(f2 as unknown as HTMLElement);
    vi.advanceTimersByTime(32);
    expect(vPill.style.transform).toContain("scaleY(");
    vi.advanceTimersByTime(2000);
    expect(vPill.style.transform).toContain("translate3d(6.00px, 70.00px, 0)");
    ySpring.destroy();
  });

  it("respects prefers-reduced-motion and pauseAllSprings()", () => {
    reducedMotion = true;
    const node = makeMockElement();
    const handle = squish(node as unknown as HTMLElement);
    node.dispatch("pointerdown");
    expect(rafCount).toBe(0);
    handle.destroy();

    reducedMotion = false;
    const node2 = makeMockElement();
    const handle2 = squish(node2 as unknown as HTMLElement);
    node2.dispatch("pointerdown");
    vi.advanceTimersByTime(16);
    expect(node2.style.transform).not.toBe("");

    pauseAllSprings();
    expect(node2.style.transform).toBe("");
    const countAfterPause = rafCount;
    vi.advanceTimersByTime(200);
    expect(rafCount).toBe(countAfterPause);
    handle2.destroy();
  });

  it("supports setDragOffset and clearDragOffset with clamped liquid stretch and spring snap-back", () => {
    const container = makeMockElement({ left: 0, top: 0, width: 300, height: 40 });
    const pill = makeMockElement({ left: 0, top: 0, width: 0, height: 0 });
    const tab1 = makeMockElement({ left: 10, top: 4, width: 80, height: 32 });

    const xSpring = createPillSpring(
      container as unknown as HTMLElement,
      pill as unknown as HTMLElement,
      "x",
    );
    xSpring.sync(tab1 as unknown as HTMLElement);
    expect(pill.style.transform).toBe("translate3d(10.00px, 4.00px, 0)");

    // Stretch clamped to 1.22 and volume-preserving cross squash 1/sqrt(1.22) ≈ 0.9054
    xSpring.setDragOffset(24, 1.4);
    expect(pill.style.transform).toContain("scaleX(1.2200)");
    expect(pill.style.transform).toContain("scaleY(0.9054)");

    // Release snaps cleanly back to tab1 rest position
    xSpring.clearDragOffset();
    vi.advanceTimersByTime(2000);
    expect(pill.style.transform).toBe("translate3d(10.00px, 4.00px, 0)");
    xSpring.destroy();

    // Vertical ("y") axis drag scrubbing
    const rail = makeMockElement({ left: 0, top: 0, width: 64, height: 400 });
    const vPill = makeMockElement({ left: 0, top: 0, width: 0, height: 0 });
    const f1 = makeMockElement({ left: 6, top: 20, width: 52, height: 44 });

    const ySpring = createPillSpring(
      rail as unknown as HTMLElement,
      vPill as unknown as HTMLElement,
      "y",
    );
    ySpring.sync(f1 as unknown as HTMLElement);
    ySpring.setDragOffset(18, 1.16);
    expect(vPill.style.transform).toContain("scaleY(1.1600)");
    expect(vPill.style.transform).toContain("scaleX(0.9285)");

    ySpring.clearDragOffset();
    vi.advanceTimersByTime(2000);
    expect(vPill.style.transform).toBe("translate3d(6.00px, 20.00px, 0)");
    ySpring.destroy();
  });

  it("applies directional volume-preserving jelly stretch on horizontal vs vertical drag", () => {
    const parseScales = (transform: string): { sx: number; sy: number } => {
      const sxMatch = transform.match(/scaleX\(([\d.]+)\)/);
      const syMatch = transform.match(/scaleY\(([\d.]+)\)/);
      if (!sxMatch || !syMatch) {
        throw new Error(`Expected scaleX/scaleY in "${transform}"`);
      }
      return { sx: Number(sxMatch[1]), sy: Number(syMatch[1]) };
    };

    // Horizontal pull: scaleX stretches (> 1, target up to 1.07) while scaleY squashes toward 0.94
    const nodeH = makeMockElement();
    const hHandle = squish(nodeH as unknown as HTMLElement, { dragPull: true });
    nodeH.dispatch("pointerdown", { clientX: 0, clientY: 0 });
    nodeH.dispatch("pointermove", { clientX: 120, clientY: 0 });
    vi.advanceTimersByTime(1000);
    const hScales = parseScales(nodeH.style.transform);
    expect(hScales.sx).toBeGreaterThan(1.02);
    expect(hScales.sx).toBeLessThanOrEqual(1.071);
    expect(hScales.sy).toBeLessThan(0.98);
    expect(hScales.sy).toBeGreaterThanOrEqual(0.939);
    nodeH.dispatch("pointerup", { clientX: 120, clientY: 0 });
    vi.advanceTimersByTime(2000);
    expect(nodeH.style.transform).toBe("");
    hHandle.destroy();

    // Vertical pull: scaleY stretches (> 1, target up to 1.07) while scaleX squashes toward 0.94
    const nodeV = makeMockElement();
    const vHandle = squish(nodeV as unknown as HTMLElement, { dragPull: true });
    nodeV.dispatch("pointerdown", { clientX: 0, clientY: 0 });
    nodeV.dispatch("pointermove", { clientX: 0, clientY: 120 });
    vi.advanceTimersByTime(1000);
    const vScales = parseScales(nodeV.style.transform);
    expect(vScales.sy).toBeGreaterThan(1.02);
    expect(vScales.sy).toBeLessThanOrEqual(1.071);
    expect(vScales.sx).toBeLessThan(0.98);
    expect(vScales.sx).toBeGreaterThanOrEqual(0.939);
    nodeV.dispatch("pointerup", { clientX: 0, clientY: 120 });
    vi.advanceTimersByTime(2000);
    expect(nodeV.style.transform).toBe("");
    vHandle.destroy();
  });

  it("ignores active squish/overshoot CSS transforms via offsetParent layout geometry", () => {
    const rail = makeMockElement({ left: 40, top: 20, width: 216, height: 420 });
    const pill = makeMockElement({ left: 0, top: 0, width: 0, height: 0 });
    const tab1 = makeMockElement({ left: 10, top: 12, width: 196, height: 38 });
    const tab2 = makeMockElement({ left: 10, top: 54, width: 196, height: 38 });
    tab1.offsetParent = rail;
    tab2.offsetParent = rail;
    // Simulate Settings rail scrolled + tab2 shrunk by squish scale(0.94) at click time
    rail.scrollTop = 18;
    tab1.getBoundingClientRect = () => ({ left: 50, top: 14, width: 196, height: 38 });
    tab2.getBoundingClientRect = () => ({ left: 55.88, top: 57.14, width: 184.24, height: 35.72 });

    const ySpring = createPillSpring(
      rail as unknown as HTMLElement,
      pill as unknown as HTMLElement,
      "y",
    );
    ySpring.sync(tab1 as unknown as HTMLElement, true);
    expect(pill.style.width).toBe("196px");
    expect(pill.style.height).toBe("38px");
    expect(pill.style.transform).toBe("translate3d(10.00px, 12.00px, 0)");

    ySpring.sync(tab2 as unknown as HTMLElement);
    vi.advanceTimersByTime(2000);
    expect(pill.style.width).toBe("196px");
    expect(pill.style.height).toBe("38px");
    expect(pill.style.transform).toBe("translate3d(10.00px, 54.00px, 0)");
    ySpring.destroy();

    // Horizontal axis with overshoot rect distortion (> 100%)
    const bar = makeMockElement({ left: 10, top: 10, width: 320, height: 44 });
    const hPill = makeMockElement({ left: 0, top: 0, width: 0, height: 0 });
    const h1 = makeMockElement({ left: 8, top: 4, width: 88, height: 34 });
    const h2 = makeMockElement({ left: 104, top: 4, width: 96, height: 34 });
    h1.offsetParent = bar;
    h2.offsetParent = bar;
    h2.getBoundingClientRect = () => ({ left: 112, top: 13, width: 102, height: 36 });

    const xSpring = createPillSpring(
      bar as unknown as HTMLElement,
      hPill as unknown as HTMLElement,
      "x",
    );
    xSpring.sync(h1 as unknown as HTMLElement, true);
    xSpring.sync(h2 as unknown as HTMLElement);
    vi.advanceTimersByTime(2000);
    expect(hPill.style.width).toBe("96px");
    expect(hPill.style.height).toBe("34px");
    expect(hPill.style.transform).toBe("translate3d(104.00px, 4.00px, 0)");
    xSpring.destroy();
  });

  it("supports setLift, throwWithVelocity, and motion trail that fades out to zero idle rAF", () => {
    const rail = makeMockElement({ left: 0, top: 0, width: 320, height: 44 });
    const pill = makeMockElement({ left: 0, top: 0, width: 0, height: 0 });
    const trail = makeMockElement({ left: 0, top: 0, width: 0, height: 0 });
    const tab1 = makeMockElement({ left: 8, top: 4, width: 80, height: 34 });
    const tab2 = makeMockElement({ left: 110, top: 4, width: 100, height: 34 });

    const spring = createPillSpring(
      rail as unknown as HTMLElement,
      pill as unknown as HTMLElement,
      "x",
      { trail: trail as unknown as HTMLElement },
    );
    expect(trail.style.opacity).toBe("0");

    spring.sync(tab1 as unknown as HTMLElement, true);
    spring.setLift(true);
    expect(pill.dataset.lifted).toBe("true");
    vi.advanceTimersByTime(100);
    expect(pill.style.transform).toContain("scaleX(");

    spring.setLift(false);
    expect(pill.dataset.lifted).toBeUndefined();
    spring.sync(tab2 as unknown as HTMLElement);
    spring.throwWithVelocity(600);
    vi.advanceTimersByTime(48);
    expect(Number(trail.style.opacity)).toBeGreaterThan(0);

    vi.advanceTimersByTime(2000);
    expect(trail.style.opacity).toBe("0");
    const countAfterSettle = rafCount;
    vi.advanceTimersByTime(400);
    expect(rafCount).toBe(countAfterSettle);
    spring.destroy();
  });

  it("steps analytical damped oscillator cleanly even with huge dt and clamps rubber-band overscroll", () => {
    const [valUnder, velUnder] = stepScalar(0, 100, 10, 0.5, 320, 22);
    expect(Number.isFinite(valUnder)).toBe(true);
    expect(Number.isFinite(velUnder)).toBe(true);
    expect(Math.abs(valUnder - 10)).toBeLessThan(0.2);

    const [valCrit] = stepScalar(0, 0, 50, 0.25, 100, 20);
    expect(valCrit).toBeCloseTo(50 * (1 - 3.5 * Math.exp(-2.5)), 4);

    expect(rubberBandOffset(0, 68)).toBe(0);
    expect(rubberBandOffset(1000, 68)).toBeLessThan(68);
    expect(rubberBandOffset(-1000, 68)).toBeCloseTo(-rubberBandOffset(1000, 68), 6);

    const content = makeMockElement({ left: 0, top: 0, width: 300, height: 600 });
    const scroller = {
      ...makeMockElement({ left: 0, top: 0, width: 300, height: 300 }),
      scrollTop: 300,
      scrollHeight: 600,
      clientHeight: 300,
    };
    const handle = overscroll(content as unknown as HTMLElement, {
      scroller: scroller as unknown as HTMLElement,
      maxPull: 60,
    });
    scroller.dispatch("wheel", { deltaX: 0, deltaY: 120, ctrlKey: false, metaKey: false });
    vi.advanceTimersByTime(16);
    expect(content.style.transform).toContain("translate3d(0, -");
    vi.advanceTimersByTime(1200);
    expect(content.style.transform).toBe("");
    expect(content.style.transformOrigin).toBe("");
    handle.destroy();
  });

  it("rests at the bottom while the wheel keeps pulling against the overscroll limit", () => {
    const content = makeMockElement();
    const scroller = { ...makeMockElement(), scrollTop: 300, scrollHeight: 600, clientHeight: 300 };
    const pull = overscroll(content as unknown as HTMLElement, { scroller: scroller as unknown as HTMLElement });
    const wheel = () => scroller.dispatch("wheel", { deltaX: 0, deltaY: 2000, ctrlKey: false, metaKey: false });
    for (let i = 0; i < 80; i++) {
      wheel();
      vi.advanceTimersByTime(16);
    }
    expect(content.style.transform).toContain("translate3d(0, -");
    const settledFrames = rafCount;
    for (let i = 0; i < 5; i++) {
      wheel();
      vi.advanceTimersByTime(16);
    }
    expect(rafCount).toBe(settledFrames);

    vi.advanceTimersByTime(1200);
    expect(content.style.transform).toBe("");
    pull.destroy();
  });

  it("resolves overscroll physics across presets and bounce/zoom flags", () => {
    const def = resolveOverscrollPhysics("default", true, true);
    expect(def.intensity).toBe(1.0);
    expect(def.fling).toBe(1.0);
    expect(def.omega).toBe(19.5);
    expect(def.zeta).toBe(0.72);
    expect(def.stiffness).toBeCloseTo(19.5 * 19.5, 6);
    expect(def.damping).toBeCloseTo(2 * 0.72 * 19.5, 6);
    expect(def.zoom).toBe(1.0);
    expect(def.maxPull).toBe(68);

    const defNoBounce = resolveOverscrollPhysics("default", false, false);
    expect(defNoBounce.zeta).toBe(1.0);
    expect(defNoBounce.damping).toBeCloseTo(2 * 1.0 * 19.5, 6);
    expect(defNoBounce.zoom).toBe(0);

    const min = resolveOverscrollPhysics("minimal", true, true);
    expect(min.intensity).toBe(0.6);
    expect(min.fling).toBe(0.6);
    expect(min.omega).toBe(23.0);
    expect(min.zeta).toBe(0.85);
    expect(min.stiffness).toBeCloseTo(23.0 * 23.0, 6);
    expect(min.damping).toBeCloseTo(2 * 0.85 * 23.0, 6);
    expect(min.zoom).toBe(0.45);
    expect(min.maxPull).toBe(44);
    expect(resolveOverscrollPhysics("minimal", false, true).zeta).toBe(1.0);

    const strong = resolveOverscrollPhysics("strong", true, true);
    expect(strong.intensity).toBe(1.4);
    expect(strong.fling).toBe(1.35);
    expect(strong.omega).toBe(16.0);
    expect(strong.zeta).toBe(0.58);
    expect(strong.stiffness).toBeCloseTo(16.0 * 16.0, 6);
    expect(strong.damping).toBeCloseTo(2 * 0.58 * 16.0, 6);
    expect(strong.zoom).toBe(1.5);
    expect(strong.maxPull).toBe(86);
    expect(resolveOverscrollPhysics("strong", false, true).zeta).toBe(1.0);

    const off = resolveOverscrollPhysics("off", true, true);
    expect(off.intensity).toBe(0);
    expect(off.fling).toBe(0);
    expect(off.omega).toBe(23.0);
    expect(off.zeta).toBe(1.0);
    expect(off.stiffness).toBeCloseTo(23.0 * 23.0, 6);
    expect(off.damping).toBeCloseTo(2 * 1.0 * 23.0, 6);
    expect(off.zoom).toBe(0);
    expect(off.maxPull).toBe(0);
  });

  it("overscroll with preset 'off' does not transform on wheel or touch", () => {
    const content = makeMockElement({ left: 0, top: 0, width: 300, height: 600 });
    const scroller = {
      ...makeMockElement({ left: 0, top: 0, width: 300, height: 300 }),
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 300,
    };
    const handle = overscroll(content as unknown as HTMLElement, {
      scroller: scroller as unknown as HTMLElement,
      preset: "off",
    });

    scroller.dispatch("wheel", { deltaX: 0, deltaY: -120, ctrlKey: false, metaKey: false });
    vi.advanceTimersByTime(32);
    expect(content.style.transform).toBe("");
    expect(content.style.transformOrigin).toBe("");

    scroller.dispatch("touchstart", { touches: [{ clientY: 100 }] });
    scroller.dispatch("touchmove", { touches: [{ clientY: 160 }] });
    expect(content.style.transform).toBe("");
    expect(content.style.transformOrigin).toBe("");

    handle.destroy();
  });

  it("overscroll with zoom applies edge-anchored scale and transformOrigin, clearing both on settle and destroy", () => {
    const content = makeMockElement({ left: 0, top: 0, width: 300, height: 600 });
    const scroller = {
      ...makeMockElement({ left: 0, top: 0, width: 300, height: 300 }),
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 300,
    };
    const handle = overscroll(content as unknown as HTMLElement, {
      scroller: scroller as unknown as HTMLElement,
      preset: "default",
      zoom: true,
    });

    // Top edge pull -> positive offset, top anchor (50% 0%), scale(...)
    scroller.dispatch("wheel", { deltaX: 0, deltaY: -140, ctrlKey: false, metaKey: false });
    vi.advanceTimersByTime(16);
    expect(content.style.transform).toContain("translate3d(0, ");
    expect(content.style.transform).toContain("scale(");
    expect(content.style.transformOrigin).toBe("50% 0%");

    vi.advanceTimersByTime(1400);
    expect(content.style.transform).toBe("");
    expect(content.style.transformOrigin).toBe("");

    // Bottom edge touch pull -> negative offset, bottom anchor (50% 100%), scale(...)
    scroller.scrollTop = 300;
    scroller.dispatch("touchstart", { touches: [{ clientY: 200 }] });
    scroller.dispatch("touchmove", { touches: [{ clientY: 130 }] });
    expect(content.style.transform).toContain("translate3d(0, -");
    expect(content.style.transform).toContain("scale(");
    expect(content.style.transformOrigin).toBe("50% 100%");

    // Destroying mid-pull clears both transform and transformOrigin.
    handle.destroy();
    expect(content.style.transform).toBe("");
    expect(content.style.transformOrigin).toBe("");
  });

  it("overscroll edge-hit scroll fling injects velocity impulse on wheel/touch and settles back to rest", () => {
    const content = makeMockElement({ left: 0, top: 0, width: 300, height: 900 });
    const scroller = {
      ...makeMockElement({ left: 0, top: 0, width: 300, height: 300 }),
      scrollTop: 220,
      scrollHeight: 900,
      clientHeight: 300,
    };
    const handle = overscroll(content as unknown as HTMLElement, {
      scroller: scroller as unknown as HTMLElement,
      preset: "default",
      bounce: true,
      zoom: true,
    });

    // Fast upward wheel fling hitting top edge (220 -> 0 in 20ms => -11000 px/s)
    scroller.dispatch("wheel", { deltaX: 0, deltaY: -120, ctrlKey: false, metaKey: false });
    scroller.scrollTop = 0;
    vi.advanceTimersByTime(20);
    scroller.dispatch("scroll");
    vi.advanceTimersByTime(16);
    expect(content.style.transform).toContain("translate3d(0, ");
    expect(content.style.transform).not.toContain("translate3d(0, -");
    expect(content.style.transformOrigin).toBe("50% 0%");

    vi.advanceTimersByTime(1400);
    expect(content.style.transform).toBe("");
    expect(content.style.transformOrigin).toBe("");

    // Re-dispatching scroll while resting at top edge must not re-trigger fling.
    vi.advanceTimersByTime(200);
    scroller.dispatch("scroll");
    vi.advanceTimersByTime(32);
    expect(content.style.transform).toBe("");
    expect(content.style.transformOrigin).toBe("");

    // Fast downward wheel fling hitting bottom edge (0 -> 600 in 20ms)
    scroller.dispatch("wheel", { deltaX: 0, deltaY: 120, ctrlKey: false, metaKey: false });
    scroller.scrollTop = 600;
    vi.advanceTimersByTime(20);
    scroller.dispatch("scroll");
    vi.advanceTimersByTime(16);
    expect(content.style.transform).toContain("translate3d(0, -");
    expect(content.style.transformOrigin).toBe("50% 100%");

    vi.advanceTimersByTime(1400);
    expect(content.style.transform).toBe("");
    expect(content.style.transformOrigin).toBe("");

    // Touch momentum fling hitting top edge
    scroller.scrollTop = 300;
    scroller.dispatch("scroll");
    vi.advanceTimersByTime(20);
    scroller.dispatch("touchstart", { touches: [{ clientY: 100 }] });
    scroller.dispatch("touchmove", { touches: [{ clientY: 180 }] });
    scroller.dispatch("touchend");
    scroller.scrollTop = 0;
    vi.advanceTimersByTime(20);
    scroller.dispatch("scroll");
    vi.advanceTimersByTime(16);
    expect(content.style.transform).toContain("translate3d(0, ");
    expect(content.style.transformOrigin).toBe("50% 0%");

    vi.advanceTimersByTime(1400);
    expect(content.style.transform).toBe("");
    handle.destroy();
  });

  it("ignores programmatic and keyboard boundary jumps without overscroll bounce (R11-1)", () => {
    const content = makeMockElement({ left: 0, top: 0, width: 300, height: 900 });
    const scroller = {
      ...makeMockElement({ left: 0, top: 0, width: 300, height: 300 }),
      scrollTop: 220,
      scrollHeight: 900,
      clientHeight: 300,
    };
    const handle = overscroll(content as unknown as HTMLElement, {
      scroller: scroller as unknown as HTMLElement,
      preset: "default",
      bounce: true,
      zoom: true,
    });

    // Programmatic jump straight to top without wheel/touch must NOT bounce.
    scroller.scrollTop = 0;
    vi.advanceTimersByTime(20);
    scroller.dispatch("scroll");
    vi.advanceTimersByTime(32);
    expect(content.style.transform).toBe("");
    expect(content.style.transformOrigin).toBe("");

    // Programmatic jump straight to bottom must NOT bounce.
    scroller.scrollTop = 600;
    vi.advanceTimersByTime(20);
    scroller.dispatch("scroll");
    vi.advanceTimersByTime(32);
    expect(content.style.transform).toBe("");

    // Even immediately after a wheel event, a keyboard Home/End jump cancels fling inference.
    scroller.scrollTop = 240;
    scroller.dispatch("scroll");
    vi.advanceTimersByTime(20);
    scroller.dispatch("wheel", { deltaX: 0, deltaY: -80, ctrlKey: false, metaKey: false });
    scroller.dispatch("keydown", { key: "Home" });
    scroller.scrollTop = 0;
    vi.advanceTimersByTime(16);
    scroller.dispatch("scroll");
    vi.advanceTimersByTime(32);
    expect(content.style.transform).toBe("");

    handle.destroy();
  });

  it("gives keyboard Space and Enter press squish feedback without dragging (R11-2)", () => {
    const node = makeMockElement();
    const handle = squish(node as unknown as HTMLElement, { dragPull: true, scale: 0.92 });

    node.dispatch("keydown", { key: " ", target: node, defaultPrevented: false, repeat: false });
    expect(node.dataset.pressed).toBe("true");
    vi.advanceTimersByTime(32);
    expect(node.style.transform).toContain("scale(");
    expect(node.style.transform).not.toContain("translate3d(");

    node.dispatch("keyup", { key: " ", target: node });
    expect(node.dataset.pressed).toBeUndefined();
    vi.advanceTimersByTime(1500);
    expect(node.style.transform).toBe("");

    node.dispatch("keydown", { key: "Enter", target: node, defaultPrevented: false, repeat: false });
    expect(node.dataset.pressed).toBe("true");
    vi.advanceTimersByTime(32);
    expect(node.style.transform).toContain("scale(");

    node.dispatch("blur");
    expect(node.dataset.pressed).toBeUndefined();
    vi.advanceTimersByTime(1500);
    expect(node.style.transform).toBe("");

    // Respects reduced motion for keyboard press as well.
    reducedMotion = true;
    const before = rafCount;
    node.dispatch("keydown", { key: " ", target: node, defaultPrevented: false, repeat: false });
    expect(node.dataset.pressed).toBeUndefined();
    expect(rafCount).toBe(before);

    handle.destroy();
  });

  it("transitions pill width without a 0.02 scale mainOffset jump and settles cleanly", () => {
    const container = makeMockElement({ left: 0, top: 0, width: 400, height: 44 });
    const pill = makeMockElement({ left: 0, top: 0, width: 0, height: 0 });
    const tab1 = makeMockElement({ left: 10, top: 4, width: 80, height: 32 });
    const tab2 = makeMockElement({ left: 10, top: 4, width: 160, height: 32 });

    const xSpring = createPillSpring(
      container as unknown as HTMLElement,
      pill as unknown as HTMLElement,
      "x",
    );
    xSpring.sync(tab1 as unknown as HTMLElement, true);
    xSpring.setLift(true);
    vi.advanceTimersByTime(400);

    // Changing width from 80 to 160 while lifted keeps stretch * liftMain > 1 across scale = 0.98.
    xSpring.sync(tab2 as unknown as HTMLElement);
    const xs: number[] = [];
    for (let i = 0; i < 45; i++) {
      vi.advanceTimersByTime(16);
      const match = pill.style.transform.match(/translate3d\(([-\d.]+)px/);
      if (match) xs.push(Number(match[1]));
    }
    expect(xs.length).toBeGreaterThan(10);
    for (let i = 1; i < xs.length; i++) {
      expect(Math.abs(xs[i] - xs[i - 1])).toBeLessThan(0.5);
    }

    xSpring.setLift(false);
    vi.advanceTimersByTime(2000);
    expect(pill.style.width).toBe("160px");
    expect(pill.style.transform).toBe("translate3d(10.00px, 4.00px, 0)");
    xSpring.destroy();
  });
});
