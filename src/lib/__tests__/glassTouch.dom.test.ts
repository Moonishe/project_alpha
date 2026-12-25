import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync } from "svelte";
import * as optics from "../liquidGlass/optics";
import { initPerfEco } from "../liquidGlass/perfEco.svelte";
import { glassShine } from "../liquidGlass/shine";
import { applyTextSize, applyVisualSettings, settings } from "../settings.svelte";

const initialSettings = {
  highQuality: settings.highQuality,
  glassTier: settings.glassTier,
  glassTransparency: settings.glassTransparency,
  textScalePct: settings.textScalePct,
  pressStyle: settings.pressStyle,
  animSpeed: settings.animSpeed,
  glassTouchShine: settings.glassTouchShine,
  glassSelectionFrame: settings.glassSelectionFrame,
};

afterEach(() => {
  Object.assign(settings, initialSettings);
  delete document.documentElement.dataset.bgIdle;
  delete document.documentElement.dataset.eco;
  delete document.documentElement.dataset.reducedMotion;
  applyTextSize();
  applyVisualSettings();
});

describe("Glass Touch settings & shine action", () => {
  it("restores the latest blur, shine and scale after settings change while hidden", () => {
    const root = document.documentElement;
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const setVisible = (visible: boolean) => {
      visibility.mockReturnValue(visible ? "visible" : "hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      flushSync();
    };
    const stop = initPerfEco();
    const button = document.createElement("button");
    const surface = optics.liquidGlass(button, { chromatic: true });
    const refresh = vi.spyOn(optics, "refreshAllGlass");
    try {
      Object.assign(settings, { highQuality: true, glassTouchShine: true, glassTier: "soft" });
      applyVisualSettings();
      setVisible(false);
      expect(root.dataset.eco).toBe("true");
      refresh.mockClear();
      settings.glassTier = "realistic";
      settings.glassTransparency = 72;
      settings.textScalePct = 150;
      applyTextSize();
      applyVisualSettings();
      expect(button.dataset.glassActive).toBeUndefined();
      expect(refresh).not.toHaveBeenCalled();

      setVisible(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(button.dataset.glassChromatic).toBe("on");
      expect(root.dataset.touchShine).toBe("on");
      expect(root.style.getPropertyValue("--text-scale")).toBe("1.5");
      const filters = () => ["--glass-blur", "--glass-panel-blur"].map((name) => root.style.getPropertyValue(name));
      const restored = filters();
      expect(restored).toEqual([expect.stringContaining("blur("), expect.stringContaining("blur(")]);
      applyVisualSettings();
      expect(filters()).toEqual(restored);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      setVisible(true);
      refresh.mockRestore();
      surface.destroy();
      stop();
      visibility.mockRestore();
    }
  });

  it("keeps visible glass on background updates without refreshing every layer on blur or focus", () => {
    Object.assign(settings, { highQuality: true, glassTier: "realistic" });
    const ds = document.documentElement.dataset;
    ds.bgIdle = "false";
    applyVisualSettings();
    const button = document.createElement("button");
    const surface = optics.liquidGlass(button, { chromatic: true });
    const refresh = vi.spyOn(optics, "refreshAllGlass");
    try {
      ds.bgIdle = "true";
      applyVisualSettings();
      surface.update({ tier: "panel", chromatic: true });
      ds.bgIdle = "false";
      expect(button.dataset.glassActive).toBe("on");
      expect(button.dataset.glassTier).toBe("panel");
      expect(button.dataset.glassChromatic).toBe("on");
      applyVisualSettings();
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      refresh.mockRestore();
      surface.destroy();
    }
  });

  it("stops all glass work at zero, then restores it once without disabling high quality", () => {
    const root = document.documentElement;
    Object.assign(settings, { highQuality: true, glassTouchShine: true, glassTier: "realistic", glassTransparency: 65 });
    applyVisualSettings();
    const el = document.createElement("button");
    const surface = optics.liquidGlass(el, { chromatic: true });
    const refresh = vi.spyOn(optics, "refreshAllGlass");
    try {
      settings.glassTransparency = 0;
      applyVisualSettings();
      expect(root.dataset.hq).toBe("true");
      expect(root.dataset.touchShine).toBe("off");
      expect(root.dataset.glare).toBe("off");
      expect(el.dataset.glassActive).toBeUndefined();
      for (const name of ["--glass-blur", "--glass-panel-blur"]) {
        expect(root.style.getPropertyValue(name)).toBe("none");
      }
      expect(refresh).toHaveBeenCalledTimes(1);
      for (const pct of [1, 20, 65]) {
        settings.glassTransparency = pct;
        applyVisualSettings();
        expect(root.style.getPropertyValue("--glass-panel-blur")).toContain("blur(");
        expect(root.dataset.touchShine).toBe("on");
        expect(el.dataset.glassChromatic).toBe("on");
      }
      // Refreshes on 0 (disable) and each distinct live transparency step (1, 20, 65) to tune dual-zone frost & pull.
      expect(refresh).toHaveBeenCalledTimes(4);
    } finally {
      surface.destroy();
      refresh.mockRestore();
    }
  });

  it("applies pressStyle, animSpeed, touchShine, and glassSelection dataset flags", () => {
    settings.highQuality = true;
    settings.pressStyle = "jelly";
    settings.animSpeed = "fast";
    settings.glassTouchShine = true;
    settings.glassSelectionFrame = true;
    applyVisualSettings();

    const ds = document.documentElement.dataset;
    expect(ds.pressStyle).toBe("jelly");
    expect(ds.animSpeed).toBe("fast");
    expect(ds.touchShine).toBe("on");
    expect(ds.glassSelection).toBe("on");

    settings.glassTouchShine = false;
    settings.glassSelectionFrame = false;
    settings.animSpeed = "smooth";
    applyVisualSettings();
    expect(ds.touchShine).toBe("off");
    expect(ds.glassSelection).toBe("off");
    expect(ds.animSpeed).toBe("smooth");

    settings.pressStyle = "spring";
    settings.animSpeed = "normal";
    settings.glassTouchShine = true;
    settings.glassSelectionFrame = true;
    applyVisualSettings();
  });

  it("attaches and cleans up glassShine class and dataset on destroy", () => {
    const el = document.createElement("button");
    document.body.append(el);
    const handle = glassShine(el);
    expect(el.classList.contains("glass-shine-host")).toBe(true);
    handle.destroy();
    expect(el.classList.contains("glass-shine-host")).toBe(false);
    el.remove();
  });

  it("marks squish host via data-squish-host and cleans it up on destroy", async () => {
    const { squish } = await import("../liquidGlass/spring");
    const el = document.createElement("button");
    document.body.append(el);
    const handle = squish(el);
    expect(el.dataset.squishHost).toBe("1");
    handle.destroy();
    expect(el.dataset.squishHost).toBeUndefined();
    el.remove();
  });
});
