import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPillSpring, pauseAllSprings, squish } from "../spring";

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
});
