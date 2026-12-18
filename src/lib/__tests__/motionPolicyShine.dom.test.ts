import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import {
  getMotionPolicySubscriberCount,
  notifyMotionPolicyChange,
} from "../liquidGlass/motionPolicy";
import { overscroll } from "../liquidGlass/overscroll";
import { initPerfEco } from "../liquidGlass/perfEco.svelte";
import { glassShine } from "../liquidGlass/shine";
import { createPillSpring, squish } from "../liquidGlass/spring";

const root = document.documentElement;

afterEach(() => {
  delete root.dataset.touchShine;
  delete root.dataset.hq;
  delete root.dataset.eco;
  delete root.dataset.bgIdle;
  delete root.dataset.reducedMotion;
  delete root.dataset.theme;
  vi.restoreAllMocks();
});

describe("motionPolicy shared coordinator & composited glassShine", () => {
  it("shares a single MutationObserver across many actions and disconnects when the last unsubscribes", () => {
    const NativeMutationObserver = globalThis.MutationObserver;
    const observeCalls: Array<{ target: Node; options?: MutationObserverInit }> = [];
    let constructed = 0;
    let disconnected = 0;

    class SpyMutationObserver {
      private inner: MutationObserver;
      constructor(cb: MutationCallback) {
        constructed += 1;
        this.inner = new NativeMutationObserver(cb);
      }
      observe(target: Node, options?: MutationObserverInit) {
        observeCalls.push({ target, options });
        this.inner.observe(target, options);
      }
      disconnect() {
        disconnected += 1;
        this.inner.disconnect();
      }
      takeRecords() {
        return this.inner.takeRecords();
      }
    }

    vi.stubGlobal("MutationObserver", SpyMutationObserver);

    const handles: Array<{ destroy(): void }> = [];
    const nodes: HTMLElement[] = [];

    try {
      for (let i = 0; i < 8; i += 1) {
        const btn = document.createElement("button");
        const scroller = document.createElement("div");
        const pill = document.createElement("div");
        document.body.append(btn, scroller, pill);
        nodes.push(btn, scroller, pill);

        handles.push(squish(btn));
        handles.push(glassShine(btn));
        handles.push(overscroll(scroller));
        handles.push(createPillSpring(scroller, pill));
      }

      expect(constructed).toBe(1);
      expect(observeCalls).toHaveLength(1);
      expect(observeCalls[0]?.target).toBe(root);
      expect(disconnected).toBe(0);
      expect(getMotionPolicySubscriberCount()).toBe(32);

      // Destroy all but the last handle: observer must stay connected.
      for (let i = 0; i < handles.length - 1; i += 1) {
        handles[i].destroy();
      }
      expect(disconnected).toBe(0);
      expect(getMotionPolicySubscriberCount()).toBe(1);

      // Destroy the final handle: observer disconnects cleanly.
      handles[handles.length - 1].destroy();
      expect(disconnected).toBe(1);
      expect(getMotionPolicySubscriberCount()).toBe(0);

      // Subscribing again creates a fresh shared observer.
      const extra = document.createElement("button");
      nodes.push(extra);
      const extraHandle = glassShine(extra);
      expect(constructed).toBe(2);
      expect(getMotionPolicySubscriberCount()).toBe(1);
      extraHandle.destroy();
      expect(disconnected).toBe(2);
      expect(getMotionPolicySubscriberCount()).toBe(0);
    } finally {
      for (const n of nodes) n.remove();
      vi.unstubAllGlobals();
    }
  });

  it("positions a composited highlight layer with translate3d without per-frame radial-gradient repaints", () => {
    root.dataset.touchShine = "on";
    root.dataset.hq = "true";

    let rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {
      rafQueue = [];
    });

    const el = document.createElement("button");
    document.body.append(el);

    let left = 100;
    let top = 200;
    vi.spyOn(el, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          left,
          top,
          right: left + 120,
          bottom: top + 40,
          width: 120,
          height: 40,
          x: left,
          y: top,
          toJSON: () => ({}),
        }) as DOMRect,
    );

    const handle = glassShine(el);
    try {
      el.dispatchEvent(new PointerEvent("pointermove", { clientX: 150, clientY: 220 }));
      expect(rafQueue).toHaveLength(1);
      rafQueue.shift()!(16);

      const layer = el.querySelector<HTMLSpanElement>(".glass-shine-layer");
      expect(layer).not.toBeNull();
      expect(layer!.style.transform).toBe("translate3d(-60.0px, -90.0px, 0)");
      expect(layer!.style.opacity).toBe("1");
      expect(el.style.getPropertyValue("--shine-x")).toBe("");
      expect(el.style.getPropertyValue("--shine-y")).toBe("");
      expect(el.dataset.shining).toBeUndefined();

      const initialBackground = layer!.style.backgroundImage;
      expect(initialBackground).toContain("radial-gradient");

      // Simulate scroll/press shift while pointer moves: only transform updates, background stays cached.
      left = 80;
      top = 150;
      el.dispatchEvent(new PointerEvent("pointermove", { clientX: 150, clientY: 220 }));
      expect(rafQueue).toHaveLength(1);
      rafQueue.shift()!(32);

      expect(layer!.style.transform).toBe("translate3d(-40.0px, -40.0px, 0)");
      expect(layer!.style.backgroundImage).toBe(initialBackground);

      el.dispatchEvent(new PointerEvent("pointerleave"));
      expect(layer!.style.opacity).toBe("0");
      expect(layer!.style.willChange).toBe("auto");

      handle.destroy();
      expect(el.querySelector(".glass-shine-layer")).toBeNull();
      expect(el.classList.contains("glass-shine-host")).toBe(false);
    } finally {
      el.remove();
    }
  });

  it("stops shine and springs immediately on eco, bgIdle, and reduced-motion", async () => {
    root.dataset.touchShine = "on";
    root.dataset.hq = "true";

    let rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {
      rafQueue = [];
    });

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const stopEco = initPerfEco();

    const el = document.createElement("button");
    document.body.append(el);
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 100,
      bottom: 40,
      width: 100,
      height: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    const shineHandle = glassShine(el);
    const squishHandle = squish(el);

    try {
      // 1. Activate shine, then trigger eco via visibilitychange -> hidden
      el.dispatchEvent(new PointerEvent("pointermove", { clientX: 50, clientY: 20 }));
      rafQueue.shift()!(16);
      const layer = el.querySelector<HTMLSpanElement>(".glass-shine-layer")!;
      expect(layer.style.opacity).toBe("1");

      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      flushSync();
      expect(root.dataset.eco).toBe("true");
      expect(layer.style.opacity).toBe("0");
      expect(layer.style.willChange).toBe("auto");

      // Restore visibility and re-enable shine
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      flushSync();
      el.dispatchEvent(new PointerEvent("pointermove", { clientX: 40, clientY: 20 }));
      rafQueue.shift()!(32);
      expect(layer.style.opacity).toBe("1");

      // 2. Trigger bgIdle (Alt+Tab) -> immediate stop
      root.dataset.bgIdle = "true";
      notifyMotionPolicyChange();
      expect(layer.style.opacity).toBe("0");
      root.dataset.bgIdle = "false";
      notifyMotionPolicyChange();

      // 3. Trigger reduced-motion -> immediate stop via MutationObserver
      el.dispatchEvent(new PointerEvent("pointermove", { clientX: 40, clientY: 20 }));
      rafQueue.shift()!(48);
      expect(layer.style.opacity).toBe("1");

      root.dataset.reducedMotion = "true";
      await Promise.resolve();
      expect(layer.style.opacity).toBe("0");
    } finally {
      shineHandle.destroy();
      squishHandle.destroy();
      stopEco();
      el.remove();
    }
  });
});
