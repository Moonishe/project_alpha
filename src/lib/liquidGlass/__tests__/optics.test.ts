import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
let {
  _getGlassCacheSize,
  trimGlassCaches,
  bakeDisplacementMap,
  bakeRimMap,
  bevelSlope,
  circleMap,
  computeMapScale,
  evictAllGlass,
  gradSdRoundedRect,
  highlightAt,
  liquidGlass,
  measuredOpacity,
  quantizeDim,
  restSource,
  sdRoundedRect,
  snellShift,
  supportsSvgBackdrop,
} = await import("../optics");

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

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    canvasHistory = [];
    roCallback = null;
    roDisconnected = false;
    ({
      _getGlassCacheSize,
      trimGlassCaches,
      bakeDisplacementMap,
      bakeRimMap,
      bevelSlope,
      circleMap,
      computeMapScale,
      evictAllGlass,
      gradSdRoundedRect,
      highlightAt,
      liquidGlass,
      measuredOpacity,
      quantizeDim,
      restSource,
      sdRoundedRect,
      snellShift,
      supportsSvgBackdrop,
    } = await import("../optics"));
    trimGlassCaches();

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

    // Large element (>240px uses 0.5x/0.35x scale, and >240_000 px caps cleanly)
    const huge = bakeDisplacementMap(1200, 1000, 24, true);
    expect(huge.cw * huge.ch).toBeLessThanOrEqual(240_000);
    expect(activeCanvas.width).toBe(1);
    expect(activeCanvas.height).toBe(1);

    // LRU cap is 8 entries to keep WebView2 map RAM tight
    for (let i = 1; i <= 16; i++) {
      bakeDisplacementMap(80 + i * 16, 40, 12, true);
    }
    expect(_getGlassCacheSize()).toBe(8);
    trimGlassCaches();
    expect(_getGlassCacheSize()).toBe(0);
  });

  it("computes Snell optics, iOS 27 resting-corner fold, measured opacity, and analytical 3D rim map", () => {
    expect(snellShift(bevelSlope(0, 2), 1.5)).toBeCloseTo(0.9885, 3);
    expect(snellShift(1e5, 1.5)).toBeCloseTo(1.118, 3);
    expect(restSource(0.8, 1)).toBeCloseTo(0.8, 4);
    expect(measuredOpacity(true, 50)).toBeCloseTo(0.451, 3);
    expect(measuredOpacity(false, 50)).toBeCloseTo(0.565, 3);

    const lit = highlightAt([0, -1], 0.5, 0, {
      bevel: 4,
      bevelPeak: 0,
      bevelPower: 2,
      specular: 0.7,
      specularPower: 6,
      counterLight: 0.4,
      edgeLight: 1,
      fresnel: 0.14,
      glow: 0.04,
      innerShadow: 0.1,
      ior: 1.5,
    });
    expect(lit.light).toBeGreaterThan(0.2);

    const rim = bakeRimMap(160, 48, 20, "realistic", "dark", 65);
    expect(rim.rimUrl).toContain("data:image/png;base64,");
    expect(activeCanvas.width).toBe(1);
    expect(activeCanvas.height).toBe(1);
  });

  it("applies GPU-safe CSS glass state without broken SVG filter or raster rim overrides, and cleans up on destroy", () => {
    const node = makeFakeElement("div", { width: 200, height: 48 }) as unknown as HTMLElement;
    const handle = liquidGlass(node, { chromatic: true, tier: "capsule" });

    expect(node.getAttribute("data-glass-active")).toBe("on");
    expect(node.getAttribute("data-glass-tier")).toBe("capsule");
    expect(node.getAttribute("data-glass-chromatic")).toBe("on");
    expect(node.getAttribute("data-lensing")).toBeNull();
    expect(node.getAttribute("data-rim")).toBeNull();
    expect(node.style.getPropertyValue("--lg-filter")).toBe("");
    expect(node.style.getPropertyValue("--lg-rim-url")).toBe("");

    docRoot.dataset.glass = "soft";
    handle.update({ chromatic: true, tier: "capsule" });
    expect(node.getAttribute("data-glass-active")).toBe("on");
    expect(node.getAttribute("data-glass-chromatic")).toBeNull();

    handle.destroy();
    expect(node.getAttribute("data-glass-active")).toBeNull();
    expect(node.getAttribute("data-glass-tier")).toBeNull();
    expect(node.getAttribute("data-glass-chromatic")).toBeNull();
  });

  it("supports panels of any size cleanly and obeys eco/hq/disabled guards", () => {
    const barRect = { width: 1300, height: 820 };
    const barNode = makeFakeElement("div", barRect);
    const handle = liquidGlass(barNode as unknown as HTMLElement, { tier: "panel" });
    expect(barNode.getAttribute("data-glass-active")).toBe("on");
    expect(barNode.getAttribute("data-glass-tier")).toBe("panel");
    expect(barNode.style.getPropertyValue("--lg-filter")).toBe("");
    expect(barNode.style.getPropertyValue("--lg-rim-url")).toBe("");

    docRoot.dataset.eco = "true";
    handle.update({ tier: "panel" });
    expect(barNode.getAttribute("data-glass-active")).toBeNull();

    docRoot.dataset.eco = "false";
    docRoot.dataset.hq = "false";
    handle.update({ tier: "panel" });
    expect(barNode.getAttribute("data-glass-active")).toBeNull();

    docRoot.dataset.hq = "true";
    handle.update({ tier: "panel", disabled: true });
    expect(barNode.getAttribute("data-glass-active")).toBeNull();

    handle.destroy();
  });
});
