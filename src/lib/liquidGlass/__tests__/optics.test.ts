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
  iosBezier,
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
      iosBezier,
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
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
    });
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

    // iOS 26 cubic-Bezier meniscus: monotonically increasing, calm inner half, steeper outer lip.
    expect(iosBezier(0)).toBe(0);
    expect(iosBezier(1)).toBe(1);
    expect(iosBezier(0.5)).toBeGreaterThan(0.15);
    expect(iosBezier(0.5)).toBeLessThan(0.45);
    expect(iosBezier(0.85)).toBeGreaterThan(iosBezier(0.5));
  });

  it("detects SVG backdrop support on Chromium/WebView2 and blocks WebKitGTK/Firefox/missing globals", () => {
    expect(supportsSvgBackdrop()).toBe(true);
    // Linux WebKitGTK passes CSS.supports yet drops backdrop-filter blur when url(#...) is present.
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
    });
    expect(supportsSvgBackdrop()).toBe(false);
    // Firefox/Gecko must also fall back cleanly.
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
    });
    expect(supportsSvgBackdrop()).toBe(false);
    // Restore Chromium/WebView2 UA.
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    });
    expect(supportsSvgBackdrop()).toBe(true);
    vi.stubGlobal("CSS", undefined);
    expect(supportsSvgBackdrop()).toBe(false);
    vi.stubGlobal("window", undefined);
    expect(supportsSvgBackdrop()).toBe(false);
  });

  it("quantizes compact pills to 4px, bakes wide bars at 1.0x, keeps A=255 and negative convex pull, and enforces 24-entry LRU", () => {
    vi.stubGlobal("window", { devicePixelRatio: 3 });

    const lastPixels: Uint8ClampedArray[] = [];
    activeCanvas.getContext = (type: string) => {
      if (type !== "2d") return null;
      return {
        createImageData(w: number, h: number) {
          return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
        },
        putImageData(img: { data: Uint8ClampedArray }) {
          lastPixels.push(img.data);
        },
      };
    };

    // 44x44 orb quantizes to exact 44x44 (4px step) instead of 48x48.
    const orb = bakeDisplacementMap(44, 44, 22, true);
    expect(orb.w).toBe(44);
    expect(orb.h).toBe(44);
    expect(orb.cw).toBe(44);
    expect(orb.ch).toBe(44);

    // Wide thin 780x48 composer bar (37k px <= 96k) bakes at full 1.0x vertical precision.
    const wideBar = bakeDisplacementMap(780, 48, 24, true);
    expect(wideBar.w).toBe(780);
    expect(wideBar.h).toBe(48);
    expect(wideBar.cw).toBe(780);
    expect(wideBar.ch).toBe(48);
    expect(activeCanvas.width).toBe(1);
    expect(activeCanvas.height).toBe(1);

    // Verify convex negative-normal pull (right edge R < 128, left edge R > 128), crisp rim B > 0, center B = 0, A === 255.
    const buf = lastPixels[lastPixels.length - 1];
    const midY = Math.floor(wideBar.ch / 2);
    const outerLeftIdx = (midY * wideBar.cw + 0) * 4;
    const leftIdx = (midY * wideBar.cw + 2) * 4;
    const rightIdx = (midY * wideBar.cw + (wideBar.cw - 3)) * 4;
    const centerIdx = (midY * wideBar.cw + Math.floor(wideBar.cw / 2)) * 4;
    expect(buf[leftIdx]).toBeGreaterThan(128);
    expect(buf[rightIdx]).toBeLessThan(128);
    // Tight crisp lip (~3.5-4.5px): outer lip is near-255, tapers cleanly by cx=2, and reaches 0 in the center.
    expect(buf[outerLeftIdx + 2]).toBeGreaterThan(220);
    expect(buf[leftIdx + 2]).toBeGreaterThan(80);
    expect(buf[centerIdx + 2]).toBe(0);
    for (let i = 3; i < buf.length; i += 4) {
      if (buf[i] !== 255) throw new Error(`Expected A=255 at byte ${i}, got ${buf[i]}`);
    }

    // Huge element caps cleanly under MAX_BAKE_PIXELS.
    const huge = bakeDisplacementMap(1200, 1000, 24, true);
    expect(huge.cw * huge.ch).toBeLessThanOrEqual(240_000);
    expect(activeCanvas.width).toBe(1);
    expect(activeCanvas.height).toBe(1);

    // LRU cap is 24 entries.
    for (let i = 1; i <= 32; i++) {
      bakeDisplacementMap(80 + i * 16, 40, 12, true);
    }
    expect(_getGlassCacheSize()).toBe(24);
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

  it("mounts dual-zone SVG lens with refract-first --lg-filter, chromatic R/G/B dispersion, in-place transparency updates, and clean destroy", () => {
    const node = makeFakeElement("div", { width: 200, height: 48 }) as unknown as HTMLElement;
    const handle = liquidGlass(node, { chromatic: true, tier: "capsule", radius: 22 });

    expect(node.getAttribute("data-glass-active")).toBe("on");
    expect(node.getAttribute("data-glass-tier")).toBe("capsule");
    expect(node.getAttribute("data-glass-chromatic")).toBe("on");
    expect(node.getAttribute("data-lensing")).toBe("on");
    expect(node.getAttribute("data-rim")).toBeNull();

    const lgFilter = node.style.getPropertyValue("--lg-filter");
    expect(lgFilter).toMatch(/^url\(#ox-lg-f-\d+\)$/);
    expect(lgFilter).not.toContain("blur(");

    const filterId = lgFilter.match(/#(ox-lg-f-\d+)/)?.[1] ?? "";
    const filterEl = document.getElementById(filterId) as unknown as FakeElement;
    expect(filterEl).not.toBeNull();
    expect(filterEl.getAttribute("color-interpolation-filters")).toBe("sRGB");
    const tags = filterEl.children.map((c) => c.tagName);
    expect(tags.filter((t) => t === "fedisplacementmap")).toHaveLength(3);
    expect(tags.filter((t) => t === "feblend")).toHaveLength(2);
    expect(tags.filter((t) => t === "fegaussianblur")).toHaveLength(2);
    expect(tags.filter((t) => t === "fecomposite")).toHaveLength(2);
    // 3 RGB channel matrices + 1 rimMask + 1 final calibrated iOS vibrance matrix.
    const matrices = filterEl.children.filter((c) => c.tagName === "fecolormatrix");
    expect(matrices).toHaveLength(5);
    expect(matrices[matrices.length - 1].getAttribute("values")).toContain("1.2506");

    // Switching to light theme updates the calibrated vibrance matrix in place without recreating <filter>.
    docRoot.dataset.theme = "light";
    handle.update({ chromatic: true, tier: "capsule", radius: 22 });
    expect(document.getElementById(filterId)).toBe(filterEl);
    expect(matrices[matrices.length - 1].getAttribute("values")).toContain("1.1838");
    docRoot.dataset.theme = "dark";

    // 1% transparency slider tick updates frost stdDeviation in place without tearing down <filter> or ResizeObserver.
    roDisconnected = false;
    docRoot.dataset.glassTransparency = "64";
    handle.update({ chromatic: true, tier: "capsule", radius: 22 });
    expect(document.getElementById(filterId)).toBe(filterEl);
    expect(roDisconnected).toBe(false);

    // Switching to soft tier removes the live lens cleanly.
    docRoot.dataset.glass = "soft";
    handle.update({ chromatic: true, tier: "capsule", radius: 22 });
    expect(node.getAttribute("data-glass-active")).toBe("on");
    expect(node.getAttribute("data-glass-chromatic")).toBeNull();
    expect(node.getAttribute("data-lensing")).toBeNull();
    expect(node.style.getPropertyValue("--lg-filter")).toBe("");
    expect(document.getElementById(filterId)).toBeNull();

    handle.destroy();
    expect(node.getAttribute("data-glass-active")).toBeNull();
    expect(node.getAttribute("data-glass-tier")).toBeNull();
    expect(node.getAttribute("data-glass-chromatic")).toBeNull();
  });

  it("keeps ResizeObserver alive on transient 0x0 mounts and activates lens once laid out", () => {
    const rect = { width: 0, height: 0 };
    const node = makeFakeElement("div", rect) as unknown as HTMLElement;
    const handle = liquidGlass(node, { tier: "bar", radius: 20 });

    expect(node.getAttribute("data-lensing")).toBeNull();
    expect(roDisconnected).toBe(false);
    expect(roCallback).not.toBeNull();

    // Element later becomes visible with real layout size.
    rect.width = 420;
    rect.height = 48;
    roCallback?.([{ target: node as unknown as FakeElement }]);
    expect(node.getAttribute("data-lensing")).toBe("on");
    expect(node.style.getPropertyValue("--lg-filter")).toMatch(/^url\(#ox-lg-f-\d+\)/);

    handle.destroy();
    expect(roDisconnected).toBe(true);
  });

  it("keeps dense menu and panel tiers frosted (no SVG lensing by default) and obeys eco/hq/disabled guards", () => {
    const barRect = { width: 1300, height: 820 };
    const barNode = makeFakeElement("div", barRect);
    const handle = liquidGlass(barNode as unknown as HTMLElement, { tier: "panel" });
    expect(barNode.getAttribute("data-glass-active")).toBe("on");
    expect(barNode.getAttribute("data-glass-tier")).toBe("panel");
    expect(barNode.getAttribute("data-lensing")).toBeNull();
    expect(barNode.style.getPropertyValue("--lg-filter")).toBe("");
    expect(barNode.style.getPropertyValue("--lg-rim-url")).toBe("");

    const menuNode = makeFakeElement("div", { width: 220, height: 280 });
    const menuHandle = liquidGlass(menuNode as unknown as HTMLElement, { tier: "menu" });
    expect(menuNode.getAttribute("data-lensing")).toBeNull();
    menuHandle.destroy();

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
