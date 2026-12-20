import { describe, expect, it } from "vitest";
import { paneLayout } from "../paneLayout";

const base = {
  width: 1490, sidebar: 360, minimumSidebar: 280, snap: 200,
  forum: false, infoWidth: 600, split: true,
};

describe("main pane geometry", () => {
  it("reserves the grip and both chats as the dock, forum and folder rail change", () => {
    // Include each CSS breakpoint and its neighbours. The info panel is an overlay below 1360.
    const widths = [420, 519, 600, 679, 680, 681, 919, 920, 921, 1024, 1280, 1359, 1360, 1361, 1490, 1920, 3840];
    for (const width of widths) for (const infoWidth of width >= 1360 ? [null, 300, 760] : [null]) {
      for (const sidebar of [76, 199, 200, 360, 1200]) for (const minimumSidebar of [280, 340]) {
        for (const split of [false, true]) for (const forum of [false, true]) {
          const spec = { ...base, width, infoWidth, sidebar, minimumSidebar, split, forum };
          const p = paneLayout(spec);
          const frame = p.floating ? (infoWidth === null ? 26 : 34) : 0;
          const stage = width - p.renderedSidebarW - p.effectiveDockW - frame;
          const two = split && width >= 920;
          if (p.splitVisible !== two || stage < (two ? 646 : 320) ||
            (two && (p.maxSplitW < 320 || stage - p.maxSplitW - 6 < 320)) ||
            (p.compact ? p.sidebarW !== 76 : p.sidebarW < minimumSidebar) ||
            (infoWidth === null ? p.effectiveDockW !== 0 : p.effectiveDockW < 300 || p.effectiveDockW > infoWidth)) {
            throw new Error(JSON.stringify({ spec, p, stage }));
          }
        }
      }
    }
  });

  it("retains requested widths when the info panel is temporarily capped", () => {
    const request = Object.freeze({ ...base });
    expect(paneLayout(request)).toMatchObject({ effectiveDockW: 450, sidebarW: 360, maxSplitW: 320 });
    expect(paneLayout({ ...request, width: 1920 })).toMatchObject({ effectiveDockW: 600, sidebarW: 360 });
  });

  it("uses the drag hysteresis until release", () => {
    const drag = { ...base, sidebar: 210 };
    expect(paneLayout({ ...drag, snap: 216 }).compact).toBe(true);
    expect(paneLayout({ ...drag, snap: 190 }).compact).toBe(false);
    expect(paneLayout(drag).compact).toBe(false);
  });

  it("preserves a wide saved sidebar width (e.g. ~44% of 1707px) across shrink and expand", () => {
    const request = Object.freeze({
      width: 1707,
      sidebar: 750,
      minimumSidebar: 280,
      snap: 200,
      forum: false,
      infoWidth: null,
      split: false,
    });
    // Never artificially capped at 440px.
    expect(paneLayout(request)).toMatchObject({ compact: false, sidebarW: 750, renderedSidebarW: 750 });
    // Temporarily clamped when shrinking window.
    expect(paneLayout({ ...request, width: 960 })).toMatchObject({ compact: false, sidebarW: 614 });
    // Collapses to compact rail when even the minimum sidebar cannot fit.
    expect(paneLayout({ ...request, width: 420 })).toMatchObject({ compact: true, sidebarW: 76 });
    // Restores the exact user-requested width when expanded again.
    expect(paneLayout({ ...request, width: 1707 })).toMatchObject({ compact: false, sidebarW: 750 });
  });

  it("clamps side-rail minimum, forum, dock, and split chat without mutating the request", () => {
    const saved = Object.freeze({
      width: 1707,
      sidebar: 750,
      minimumSidebar: 340,
      snap: 200,
      forum: true,
      infoWidth: 420,
      split: true,
    });
    const wide = paneLayout(saved);
    // 1707 - 34 (frame) - 300 (minDock) - 646 (minStage) = 727; temporarily clamped without mutating `saved`.
    expect(wide.compact).toBe(false);
    expect(wide.sidebarW).toBe(727);
    expect(wide.effectiveDockW).toBe(300);
    expect(wide.splitVisible).toBe(true);

    // On a wider viewport with enough room, both requested sidebar (750) and dock (420) restore cleanly.
    const roomy = paneLayout({ ...saved, width: 1920 });
    expect(roomy.compact).toBe(false);
    expect(roomy.sidebarW).toBe(750);
    expect(roomy.effectiveDockW).toBe(420);
    expect(roomy.splitVisible).toBe(true);

    // Shrinking with side rail + split chat collapses sidebar to compact rail while keeping forum usable.
    const tight = paneLayout({ ...saved, width: 960, infoWidth: null });
    expect(tight.compact).toBe(true);
    expect(tight.sidebarW).toBe(76);
    expect(tight.renderedSidebarW).toBeGreaterThanOrEqual(76);
    expect(tight.splitVisible).toBe(true);

    // Re-expanding restores full requested geometry.
    expect(paneLayout(saved)).toEqual(wide);
  });
});
