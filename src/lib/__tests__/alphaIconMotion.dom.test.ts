import { afterEach, describe, expect, it } from "vitest";
import { ICON_PATHS, type IconName } from "../iconPaths";
import { alphaMotionStyle, attachAlphaMotion } from "../alphaIconMotion";

afterEach(() => {
  document.head.querySelectorAll("style[data-alpha-motion]").forEach((style) => style.remove());
});

function glyph(name: IconName): SVGSVGElement {
  const node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  node.classList.add("ox-icon");
  node.dataset.alphaMotion = name;
  attachAlphaMotion(node, name);
  return node;
}

function rules(): CSSStyleRule[] {
  const style = document.head.querySelector<HTMLStyleElement>("style[data-alpha-motion]")!;
  return [...style.sheet!.cssRules] as CSSStyleRule[];
}

describe("Alpha icon interaction motion", () => {
  it("bounds every feedback pose in the drawing grid and keeps directional actions meaningful", () => {
    const probe = document.createElement("div");
    for (const name of Object.keys(ICON_PATHS) as IconName[]) {
      probe.style.cssText = alphaMotionStyle(name);
      const hover = probe.style.getPropertyValue("--alpha-hover");
      const match = hover.match(/^translate\((-?\d+(?:\.\d+)?)px, (-?\d+(?:\.\d+)?)px\) rotate\((-?\d+(?:\.\d+)?)deg\) scale\(1\)$/);
      expect(match, name).not.toBeNull();
      const [, rawX, rawY, rawAngle] = match!;
      expect(Math.abs(Number(rawX)), name).toBeLessThanOrEqual(1);
      expect(Math.abs(Number(rawY)), name).toBeLessThanOrEqual(1);
      expect(Math.abs(Number(rawAngle)), name).toBeLessThanOrEqual(15);
      expect(["150ms", "180ms", "210ms"], name).toContain(probe.style.getPropertyValue("--alpha-duration"));
      expect(probe.style.getPropertyValue("--alpha-selected"), name).toBe("none");
    }
    probe.style.cssText = alphaMotionStyle("send");
    expect(probe.style.getPropertyValue("--alpha-hover")).toContain("translate(0.60px, -0.60px)");
    probe.style.cssText = alphaMotionStyle("back");
    expect(probe.style.getPropertyValue("--alpha-hover")).toContain("translate(-0.85px, 0.00px)");
    probe.style.cssText = alphaMotionStyle("download");
    expect(probe.style.getPropertyValue("--alpha-part-hover")).toBe("translateY(.9px)");
    probe.style.cssText = alphaMotionStyle("upload");
    expect(probe.style.getPropertyValue("--alpha-part-hover")).toBe("translateY(-.9px)");
  });

  it("shares one rule across thousands of instances and replaces a detached stylesheet cleanly", () => {
    for (let i = 0; i < 2000; i++) glyph("bell");
    expect(document.head.querySelectorAll("style[data-alpha-motion]")).toHaveLength(1);
    expect(rules()).toHaveLength(1);
    const bell = glyph("bell");
    const clock = glyph("clock");
    expect(rules()).toHaveLength(2);
    expect(rules().filter((rule) => bell.matches(rule.selectorText))).toHaveLength(1);
    expect(rules().filter((rule) => clock.matches(rule.selectorText))).toHaveLength(1);

    document.head.querySelector("style[data-alpha-motion]")!.remove();
    glyph("bell");
    expect(document.head.querySelectorAll("style[data-alpha-motion]")).toHaveLength(1);
    expect(rules()).toHaveLength(1);
  });
});
