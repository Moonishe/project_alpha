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
});
