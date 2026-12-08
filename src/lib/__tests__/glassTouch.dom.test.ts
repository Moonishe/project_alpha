import { afterEach, describe, expect, it } from "vitest";
import { glassShine } from "../liquidGlass/shine";
import { applyVisualSettings, settings } from "../settings.svelte";

const initialSettings = {
  highQuality: settings.highQuality,
  pressStyle: settings.pressStyle,
  animSpeed: settings.animSpeed,
  glassTouchShine: settings.glassTouchShine,
  glassSelectionFrame: settings.glassSelectionFrame,
};

afterEach(() => {
  settings.highQuality = initialSettings.highQuality;
  settings.pressStyle = initialSettings.pressStyle;
  settings.animSpeed = initialSettings.animSpeed;
  settings.glassTouchShine = initialSettings.glassTouchShine;
  settings.glassSelectionFrame = initialSettings.glassSelectionFrame;
  delete document.documentElement.dataset.reducedMotion;
  applyVisualSettings();
});

describe("Glass Touch settings & shine action", () => {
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
