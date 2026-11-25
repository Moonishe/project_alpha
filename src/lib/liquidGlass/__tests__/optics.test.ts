import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _getGlassCacheSize,
  bakeDisplacementMap,
  circleMap,
  computeMapScale,
  evictAllGlass,
  gradSdRoundedRect,
  liquidGlass,
  quantizeDim,
  sdRoundedRect,
  supportsSvgBackdrop,
} from "../optics";

type FakeElement = {
  tagName: string;
  id: string;
  attrs: Map<string, string>;
  dataset: Record<string, string>;
  styleMap: Map<string, string>;
  style: {
    backdropFilter?: string;
    position: string;
    width: string;
    height: string;
    overflow: string;
    pointerEvents: string;
    borderTopLeftRadius: string;
    setProperty: (k: string, v: string) => void;
    removeProperty: (k: string) => void;
    getPropertyValue: (k: string) => string;
  };
  children: FakeElement[];
  parentNode: FakeElement | null;
  firstChild: FakeElement | null;
  width: number;
  height: number;
  setAttribute: (k: string, v: string) => void;
  setAttributeNS: (_ns: string, k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  appendChild: (child: FakeElement) => FakeElement;
  removeChild: (child: FakeElement) => FakeElement;
  querySelector: (sel: string) => FakeElement | null;
  getBoundingClientRect: () => { width: number; height: number; left: number; top: number };
};

function makeFakeElement(tag: string, rect = { width: 160, height: 48 }): FakeElement {
  const attrs = new Map<string, string>();
  const styleMap = new Map<string, string>();
  const el: FakeElement = {
    tagName: tag.toLowerCase(),
    id: "",
    attrs,
    dataset: {},
    styleMap,
    style: {
      position: "",
      width: "",
      height: "",
      overflow: "",
      pointerEvents: "",
      borderTopLeftRadius: "20px",
      setProperty(k, v) {
        styleMap.set(k, v);
      },
      removeProperty(k) {
        styleMap.delete(k);
      },
      getPropertyValue(k) {
        return styleMap.get(k) ?? "";
      },
    },
    children: [],
    parentNode: null,
    get firstChild() {
      return el.children[0] ?? null;
    },
    width: 1,
    height: 1,
    setAttribute(k, v) {
      attrs.set(k, v);
      if (k === "id") el.id = v;
    },
    setAttributeNS(_ns, k, v) {
      attrs.set(k, v);
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    querySelector(sel) {
      if (sel === "defs") return el.children.find((c) => c.tagName === "defs") ?? null;
      return null;
    },
    getBoundingClientRect() {
      return { width: rect.width, height: rect.height, left: 0, top: 0 };
    },
  };
  return el;
}

describe("liquidGlass optics math & engine", () => {
  let canvasHistory: { w: number; h: number }[];
  let activeCanvas: FakeElement & { getContext: (type: string) => unknown; toDataURL: (mime: string) => string };
  let docRoot: FakeElement;
  let body: FakeElement;
  let roCallback: ((entries: Array<{ target: FakeElement }>) => void) | null;
  let roDisconnected: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    canvasHistory = [];
    roCallback = null;
    roDisconnected = false;

    docRoot = makeFakeElement("html");
    docRoot.dataset = { theme: "dark", glass: "realistic", hq: "true", eco: "false" };
    body = makeFakeElement("body");
    docRoot.appendChild(body);

    const findById = (root: FakeElement, id: string): FakeElement | null => {
      if (root.id === id) return root;
      for (const c of root.children) {
        const hit = findById(c, id);
        if (hit) return hit;
      }
      return null;
    };

    activeCanvas = Object.assign(makeFakeElement("canvas"), {
      getContext(type: string) {
        if (type !== "2d") return null;
        return {
          createImageData(w: number, h: number) {
            return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
          },
          putImageData() {},
        };
      },
      toDataURL() {
        canvasHistory.push({ w: activeCanvas.width, h: activeCanvas.height });
        return `data:image/png;base64,baked_${activeCanvas.width}x${activeCanvas.height}`;
      },
    });

    vi.stubGlobal("window", { devicePixelRatio: 1 });
    vi.stubGlobal("CSS", {
      supports: (prop: string, val: string) => prop === "backdrop-filter" && val.startsWith("url("),
    });
    vi.stubGlobal("getComputedStyle", (node: FakeElement) => ({
      borderTopLeftRadius: node.style.borderTopLeftRadius || "20px",
    }));
    vi.stubGlobal("document", {
      documentElement: docRoot,
      body,
      createElement(tag: string) {
        if (tag === "canvas") return activeCanvas;
        return makeFakeElement(tag);
      },
      createElementNS(_ns: string, tag: string) {
        return makeFakeElement(tag);
      },
      getElementById(id: string) {
        return findById(docRoot, id);
      },
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: (entries: Array<{ target: FakeElement }>) => void) {
          roCallback = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {
          roDisconnected = true;
        }
      },
    );
  });

  afterEach(() => {
    evictAllGlass();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("computes SDF, outward normals, and Snell bevel rest-map accurately", () => {
    expect(sdRoundedRect(0, 0, 50, 20, 10)).toBe(-20);
    expect(sdRoundedRect(50, 0, 50, 20, 10)).toBe(0);
    expect(gradSdRoundedRect(49, 0, 50, 20, 10)).toEqual([1, 0]);
    expect(gradSdRoundedRect(0, -19, 50, 20, 10)).toEqual([0, -1]);
    expect(circleMap(0)).toBe(0);
    expect(circleMap(1)).toBeCloseTo(1, 6);
    expect(circleMap(-0.5)).toBe(0);
    expect(circleMap(1.5)).toBe(1);
    let prev = -1;
    for (let i = 0; i <= 20; i++) {
      const v = circleMap(i / 20);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
      expect(v).toBeGreaterThan(prev);
      prev = v;
    }
    expect(computeMapScale(true)).toBe(58);
    expect(computeMapScale(false)).toBe(34);
    expect(quantizeDim(163)).toBe(160);
    expect(quantizeDim(165)).toBe(168);
  });

  it("detects SVG backdrop support cleanly and handles missing globals", () => {
    expect(supportsSvgBackdrop()).toBe(true);
    vi.stubGlobal("CSS", undefined);
    expect(supportsSvgBackdrop()).toBe(false);
    vi.stubGlobal("window", undefined);
    expect(supportsSvgBackdrop()).toBe(false);
  });

  it("quantizes to 8px, ignores DPR on canvas bake, caps at 120k px, shrinks canvas to 1x1, and enforces 8-entry LRU", () => {
    vi.stubGlobal("window", { devicePixelRatio: 3 });

    const small = bakeDisplacementMap(163, 47, 20, true);
    expect(small.w).toBe(160);
    expect(small.h).toBe(48);
    expect(small.cw).toBe(160);
    expect(small.ch).toBe(48);
    expect(activeCanvas.width).toBe(1);
    expect(activeCanvas.height).toBe(1);
    expect(canvasHistory[0]).toEqual({ w: 160, h: 48 });

    // Large element (>200px uses 0.5x scale, and >120_000 px caps cleanly)
    const huge = bakeDisplacementMap(1200, 1000, 24, true);
    expect(huge.cw * huge.ch).toBeLessThanOrEqual(120_000);
    expect(activeCanvas.width).toBe(1);
    expect(activeCanvas.height).toBe(1);

    // LRU cap is 8 entries
    for (let i = 1; i <= 10; i++) {
      bakeDisplacementMap(80 + i * 16, 40, 12, true);
    }
    expect(_getGlassCacheSize()).toBe(8);
  });

  it("builds userSpaceOnUse SVG filter with theme matrix, tier blur, <=2.5px chromatic dispersion, and cleans up on destroy", () => {
    const node = makeFakeElement("div", { width: 200, height: 48 }) as unknown as HTMLElement;
    const handle = liquidGlass(node, { chromatic: true, tier: "capsule" });

    const defsSvg = (docRoot.children[0].children.find((c) => c.id === "oxigram-lg-defs"))!;
    expect(defsSvg).toBeTruthy();
    const defs = defsSvg.children[0];
    expect(defs.children).toHaveLength(1);
    const filter = defs.children[0];
    expect(filter.getAttribute("filterUnits")).toBe("userSpaceOnUse");
    expect(filter.getAttribute("primitiveUnits")).toBe("userSpaceOnUse");

    // No feTurbulence allowed
    expect(filter.children.some((c) => c.tagName === "feturbulence")).toBe(false);

    const blur = filter.children.find((c) => c.tagName === "fegaussianblur")!;
    expect(blur.getAttribute("stdDeviation")).toBe("1.0");

    // Chromatic RGB offsets differ by <= 2.5px
    const disps = filter.children.filter((c) => c.tagName === "fedisplacementmap");
    expect(disps).toHaveLength(3);
    const scales = disps.map((d) => Number(d.getAttribute("scale")));
    expect(Math.max(...scales) - Math.min(...scales)).toBeLessThanOrEqual(2.5);

    // Light theme + natural tier switches matrix and stdDeviation to 4.0 without chromatic split
    docRoot.dataset.theme = "light";
    docRoot.dataset.glass = "natural";
    handle.update({ chromatic: true, tier: "capsule" });
    const lightBlur = filter.children.find((c) => c.tagName === "fegaussianblur")!;
    expect(lightBlur.getAttribute("stdDeviation")).toBe("4.0");
    expect(filter.children.filter((c) => c.tagName === "fedisplacementmap")).toHaveLength(1);

    handle.destroy();
    expect(defs.children).toHaveLength(0);
    expect(roDisconnected).toBe(true);
  });

  it("skips SVG displacement on high-DPI wide panels, obeys eco/hq/soft guards, and debounces ResizeObserver by 180ms", () => {
    vi.stubGlobal("window", { devicePixelRatio: 2 });
    const wideRect = { width: 600, height: 60 };
    const wideNode = makeFakeElement("div", wideRect);
    const handle = liquidGlass(wideNode as unknown as HTMLElement);
    expect(wideNode.style.getPropertyValue("--lg-filter")).toBe("");
    expect(wideNode.getAttribute("data-lensing")).toBeNull();
    expect(wideNode.style.backdropFilter).toBeUndefined();

    // Narrow node on DPR 2 DOES get SVG lensing, and resizes debounce at 180ms
    wideRect.width = 240;
    roCallback?.([{ target: wideNode }]);
    vi.advanceTimersByTime(179);
    expect(wideNode.getAttribute("data-lensing")).toBeNull();
    vi.advanceTimersByTime(1);
    expect(wideNode.getAttribute("data-lensing")).toBe("on");

    // Eco/hq/soft guards clear filter and never set backdropFilter directly
    docRoot.dataset.eco = "true";
    handle.update({});
    expect(wideNode.getAttribute("data-lensing")).toBeNull();
    expect(wideNode.style.backdropFilter).toBeUndefined();

    docRoot.dataset.eco = "false";
    docRoot.dataset.hq = "false";
    handle.update({});
    expect(wideNode.getAttribute("data-lensing")).toBeNull();

    docRoot.dataset.hq = "true";
    docRoot.dataset.glass = "soft";
    handle.update({});
    expect(wideNode.getAttribute("data-lensing")).toBeNull();

    handle.destroy();
  });

  it("allows up to 420x120 capsules on standard DPR while preserving the 300px HiDPI guard", () => {
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    const capsuleRect = { width: 380, height: 48 };
    const capsule = makeFakeElement("div", capsuleRect);
    const handle = liquidGlass(capsule as unknown as HTMLElement, { tier: "capsule" });
    expect(capsule.getAttribute("data-lensing")).toBe("on");

    // Exceeds MAX_LENS_WIDTH (420) even on 1x DPR
    capsuleRect.width = 440;
    handle.update({ tier: "capsule" });
    expect(capsule.getAttribute("data-lensing")).toBeNull();

    // Within 420px, but skipped on HiDPI (>=1.75) when >300px wide
    capsuleRect.width = 380;
    vi.stubGlobal("window", { devicePixelRatio: 2 });
    handle.update({ tier: "capsule" });
    expect(capsule.getAttribute("data-lensing")).toBeNull();

    handle.destroy();
  });
});
