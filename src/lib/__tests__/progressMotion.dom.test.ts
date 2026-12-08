import { afterEach, describe, expect, it, vi } from "vitest";
import { progressMotion } from "../progressMotion";

afterEach(() => {
  delete document.documentElement.dataset.reducedMotion;
  delete document.documentElement.dataset.eco;
  delete document.documentElement.dataset.hq;
  delete document.documentElement.dataset.bgIdle;
  vi.useRealTimers();
});

describe("progressMotion action", () => {
  it("fires exactly one completion sheen on running -> complete and skips initially complete mounts", () => {
    vi.useFakeTimers();
    const el = document.createElement("div");
    const onsettled = vi.fn();

    const initialComplete = progressMotion(el, { transferId: "t0", state: "complete", onsettled });
    expect(el.getAttribute("data-progress-sheen")).toBe("false");
    expect(el.getAttribute("data-completion-seq")).toBe("0");
    initialComplete.destroy();

    const action = progressMotion(el, { transferId: "t1", state: "running", onsettled });
    expect(el.getAttribute("data-progress-sheen")).toBe("false");

    action.update({ transferId: "t1", state: "complete", onsettled });
    expect(el.getAttribute("data-progress-sheen")).toBe("true");
    expect(el.getAttribute("data-completion-seq")).toBe("1");

    // Repeated complete updates must not re-fire the sheen.
    action.update({ transferId: "t1", state: "complete", onsettled });
    expect(el.getAttribute("data-completion-seq")).toBe("1");

    vi.advanceTimersByTime(650);
    expect(el.getAttribute("data-progress-sheen")).toBe("false");
    expect(onsettled).toHaveBeenCalledTimes(1);

    // New transfer ID resets lifecycle cleanly.
    action.update({ transferId: "t2", state: "indeterminate", onsettled });
    action.update({ transferId: "t2", state: "complete", onsettled });
    expect(el.getAttribute("data-completion-seq")).toBe("2");
    action.destroy();
  });

  it("settles immediately without sheen when eco or reduced-motion is enabled", () => {
    document.documentElement.dataset.eco = "true";
    const el = document.createElement("div");
    const onsettled = vi.fn();
    const action = progressMotion(el, { transferId: "eco1", state: "running", onsettled });
    action.update({ transferId: "eco1", state: "complete", onsettled });
    expect(el.getAttribute("data-progress-sheen")).toBe("false");
    expect(onsettled).toHaveBeenCalledTimes(1);
    action.destroy();
  });
});
