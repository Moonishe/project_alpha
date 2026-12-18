import { describe, expect, it } from "vitest";
import {
  ICON_BACKING_ALPHA,
  TRAY_SURFACE_BACKGROUNDS,
  buildAccentSurfaceBackgrounds,
  buildEffectiveSurfaceBackgrounds,
  buildGlassBackdropIntervals,
  computeGlassSurfaceAlphas,
  contrastRatio,
  deriveThemePartner,
  gradientMinContrast,
  resolveAdaptiveGradient,
  resolveAdaptiveGradientForGlass,
} from "../adaptiveGradient";

describe("Adaptive Gradient 2.0 OKLCH engine", () => {
  it("makes every tier opaque at 0% and progressively transparent for each theme", () => {
    for (const tier of ["realistic", "natural", "soft"] as const) {
      for (const theme of ["light", "dark"] as const) {
        const at = (pct: number) => Object.values(computeGlassSurfaceAlphas(tier, pct, theme));
        let previous = at(0);
        expect(previous).toEqual([1, 1, 1, 1]);
        for (let pct = 1; pct <= 100; pct++) {
          const levels = at(pct);
          expect(levels.every((v, i) => v > 0 && v < previous[i])).toBe(true);
          previous = levels;
        }
      }
    }
    expect(computeGlassSurfaceAlphas("realistic", 65, "dark").surfaceAlpha).toBeCloseTo(0.3225);
  });

  it("calibrates dark-on-dark and light-on-light extreme stops to WCAG >= 4.5:1 while keeping source untouched", () => {
    const darkOnDark = resolveAdaptiveGradient({
      source: ["#111827", "#1e293b"],
      theme: "dark",
      tint: "accent",
    });
    expect(darkOnDark.source).toEqual(["#111827", "#1e293b"]);
    expect(darkOnDark.adjusted).toBe(true);
    expect(darkOnDark.needsBacking).toBe(false);
    expect(darkOnDark.minimumContrast).toBeGreaterThanOrEqual(4.5);

    const lightOnLight = resolveAdaptiveGradient({
      source: ["#ffffff", "#f1f5f9"],
      theme: "light",
      tint: "accent",
    });
    expect(lightOnLight.source).toEqual(["#ffffff", "#f1f5f9"]);
    expect(lightOnLight.adjusted).toBe(true);
    expect(lightOnLight.needsBacking).toBe(false);
    expect(lightOnLight.minimumContrast).toBeGreaterThanOrEqual(4.5);
  });

  it("handles identical stops cleanly and preserves achromatic inputs without inventing hue", () => {
    const res = resolveAdaptiveGradient({
      source: ["#000000", "#000000"],
      theme: "dark",
      tint: "adaptive",
    });
    expect(res.minimumContrast).toBeGreaterThanOrEqual(4.5);
    // Achromatic hex has equal R, G, B bytes.
    for (const hex of [...res.icon, ...res.glass, ...res.prism]) {
      expect(hex.slice(1, 3)).toBe(hex.slice(3, 5));
      expect(hex.slice(3, 5)).toBe(hex.slice(5, 7));
    }
  });

  it("catches darker interior sRGB minima between saturated opposing hues", () => {
    const res = resolveAdaptiveGradient({
      source: ["#ff0055", "#00e5ff"],
      theme: "dark",
      tint: "accent",
    });
    expect(res.minimumContrast).toBeGreaterThanOrEqual(4.5);
    const verified = gradientMinContrast(res.icon[0], res.icon[1], [
      [0x12 / 255, 0x18 / 255, 0x24 / 255],
      [0x17 / 255, 0x21 / 255, 0x2b / 255],
      [0x23 / 255, 0x2e / 255, 0x40 / 255],
    ]);
    expect(verified).toBeGreaterThanOrEqual(4.5);
  });

  it("distinguishes adaptive (75% chroma) from accent (100% chroma) on vivid custom pairs", () => {
    const adaptive = resolveAdaptiveGradient({
      source: ["#7ce8ff", "#ff85c0"],
      theme: "dark",
      tint: "adaptive",
    });
    const accent = resolveAdaptiveGradient({
      source: ["#7ce8ff", "#ff85c0"],
      theme: "dark",
      tint: "accent",
    });
    expect(adaptive.icon).not.toEqual(accent.icon);
    expect(adaptive.minimumContrast).toBeGreaterThanOrEqual(4.5);
    expect(accent.minimumContrast).toBeGreaterThanOrEqual(4.5);
  });

  it("flags needsBacking when black, mid-gray, and white backgrounds make a single ink impossible", () => {
    const res = resolveAdaptiveGradient({
      source: ["#888888", "#999999"],
      theme: "dark",
      tint: "accent",
      backgrounds: [
        [0, 0, 0],
        [0.5, 0.5, 0.5],
        [1, 1, 1],
      ],
    });
    expect(res.needsBacking).toBe(true);
  });

  it("derives deterministic readable opposite-theme partners for both dark->light and light->dark", () => {
    const darkSrc = ["#93e7dc", "#5ba4f5"] as const;
    const lightPartner = deriveThemePartner(darkSrc, "dark", "light");
    const lightResolved = resolveAdaptiveGradient({
      source: lightPartner,
      theme: "light",
      tint: "accent",
    });
    expect(lightPartner).not.toEqual(darkSrc);
    expect(lightResolved.minimumContrast).toBeGreaterThanOrEqual(4.5);

    const trayDark = resolveAdaptiveGradient({
      source: ["#101820", "#1b2838"],
      theme: "dark",
      tint: "accent",
      backgrounds: TRAY_SURFACE_BACKGROUNDS.dark,
    });
    expect(trayDark.minimumContrast).toBeGreaterThanOrEqual(4.5);
  });

  it("evaluates exact unquantized fractional sRGB midpoints without 8-bit rounding bias", () => {
    const bg: readonly [number, number, number] = [0x12 / 255, 0x18 / 255, 0x24 / 255];
    const start = "#fe0155";
    const end = "#01e5fe";
    // Independent dense fractional sRGB check along the exact unquantized 3-stop curve.
    const c0: [number, number, number] = [0xfe / 255, 0x01 / 255, 0x55 / 255];
    const c1: [number, number, number] = [0x01 / 255, 0xe5 / 255, 0xfe / 255];
    const mid: [number, number, number] = [
      c0[0] * 0.55 + c1[0] * 0.45,
      c0[1] * 0.55 + c1[1] * 0.45,
      c0[2] * 0.55 + c1[2] * 0.45,
    ];
    let expectedMin = Number.POSITIVE_INFINITY;
    for (const [a, b] of [[c0, mid], [mid, c1]] as const) {
      for (let i = 0; i <= 2000; i++) {
        const t = i / 2000;
        const sample: [number, number, number] = [
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          a[2] + (b[2] - a[2]) * t,
        ];
        expectedMin = Math.min(expectedMin, contrastRatio(sample, bg));
      }
    }
    const evaluated = gradientMinContrast(start, end, [bg]);
    expect(evaluated).toBeCloseTo(expectedMin, 5);
  });

  it("does not collide cache keys for distinct fractional backgrounds sharing rounded 8-bit bytes", () => {
    const bgA: readonly [number, number, number] = [100.05 / 255, 100.05 / 255, 100.05 / 255];
    const bgB: readonly [number, number, number] = [100.49 / 255, 100.49 / 255, 100.49 / 255];
    const resA = resolveAdaptiveGradient({
      source: ["#ffffff", "#ffffff"],
      theme: "dark",
      tint: "accent",
      backgrounds: [bgA],
    });
    const resB = resolveAdaptiveGradient({
      source: ["#ffffff", "#ffffff"],
      theme: "dark",
      tint: "accent",
      backgrounds: [bgB],
    });
    expect(resA.minimumContrast).toBeCloseTo(gradientMinContrast(resA.icon[0], resA.icon[1], [bgA]), 6);
    expect(resB.minimumContrast).toBeCloseTo(gradientMinContrast(resB.icon[0], resB.icon[1], [bgB]), 6);
    expect(resA.minimumContrast).not.toBe(resB.minimumContrast);
  });

  it("retains valid 3:1 unchanged pairs and finds narrow analytic neutral 3:1 fallbacks without false needsBacking", () => {
    const narrowBgs = [
      [0.221, 0.221, 0.221],
      [0.892, 0.892, 0.892],
    ] as const;

    const alreadyValid = resolveAdaptiveGradient({
      source: ["#828282", "#828282"],
      theme: "dark",
      tint: "accent",
      backgrounds: narrowBgs,
    });
    expect(alreadyValid.needsBacking).toBe(false);
    expect(alreadyValid.adjusted).toBe(false);
    expect(alreadyValid.icon).toEqual(["#828282", "#828282"]);
    expect(alreadyValid.minimumContrast).toBeGreaterThanOrEqual(3.0);

    const blackSource = resolveAdaptiveGradient({
      source: ["#000000", "#000000"],
      theme: "dark",
      tint: "accent",
      backgrounds: narrowBgs,
    });
    expect(blackSource.needsBacking).toBe(false);
    expect(blackSource.minimumContrast).toBeGreaterThanOrEqual(3.0);
    expect(gradientMinContrast(blackSource.icon[0], blackSource.icon[1], narrowBgs)).toBeGreaterThanOrEqual(3.0);
  });

  it("builds effective glass-composited and accent-surface backgrounds for calibration", () => {
    const bgs = buildEffectiveSurfaceBackgrounds({
      theme: "light",
      surfaceAlpha: 0.35,
      elevatedAlpha: 0.72,
      glassStops: ["#2c558c", "#5b6be1"],
    });
    expect(bgs.length).toBe(21);
    const onAccent = resolveAdaptiveGradient({
      source: ["#2c558c", "#2c558c"],
      theme: "light",
      tint: "accent",
      backgrounds: buildAccentSurfaceBackgrounds("#2c558c"),
    });
    expect(onAccent.minimumContrast).toBeGreaterThanOrEqual(4.5);
  });

  it("finds a 4.5:1 analytic neutral primary solution before falling back to 3:1 on opposing black/white backgrounds", () => {
    const bgs = [
      [0, 0, 0],
      [1, 1, 1],
    ] as const;
    const res = resolveAdaptiveGradient({
      source: ["#000000", "#ffffff"],
      theme: "dark",
      tint: "accent",
      backgrounds: bgs,
    });
    expect(res.needsBacking).toBe(false);
    expect(res.minimumContrast).toBeGreaterThanOrEqual(4.5);
    expect(gradientMinContrast(res.icon[0], res.icon[1], bgs)).toBeGreaterThanOrEqual(4.5);
  });

  it("engages contrast-bounded backing on highly translucent realistic glass over continuous arbitrary backdrops and re-calibrates to >= 4.5:1", () => {
    // Mid-gray #797979 falls inside the continuous [0..1] composite interval at alpha=0.13 (1:1 over intermediate backdrop),
    // so the continuous interval model must engage backing rather than certifying an unreadable ink.
    const midGray = resolveAdaptiveGradientForGlass({
      source: ["#797979", "#797979"],
      theme: "dark",
      tint: "accent",
      surfaceAlpha: 0.13,
      elevatedAlpha: 0.13,
    });
    expect(midGray.useBacking).toBe(true);
    expect(midGray.needsBacking).toBe(false);
    expect(midGray.minimumContrast).toBeGreaterThanOrEqual(4.5);

    const white = resolveAdaptiveGradientForGlass({
      source: ["#ffffff", "#ffffff"],
      theme: "dark",
      tint: "accent",
      surfaceAlpha: 0.13,
      elevatedAlpha: 0.5,
    });
    expect(white.useBacking).toBe(true);
    expect(white.needsBacking).toBe(false);
    expect(white.minimumContrast).toBeGreaterThanOrEqual(4.5);
    const backedIntervals = buildGlassBackdropIntervals({
      theme: "dark",
      surfaceAlpha: ICON_BACKING_ALPHA.dark,
      elevatedAlpha: ICON_BACKING_ALPHA.dark,
      glassStops: white.glass,
    });
    expect(gradientMinContrast(white.icon[0], white.icon[1], [], backedIntervals)).toBeGreaterThanOrEqual(4.5);
  });
});
