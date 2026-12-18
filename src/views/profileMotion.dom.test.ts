import { afterEach, describe, expect, it, vi } from "vitest";
import {
  accountMenuTransition,
  profileBackdropTransition,
  profileSheetTransition,
  startSheetIntro,
  startSheetOutro,
  watchSheetMotion,
} from "./profileMotion";

const root = document.documentElement;

afterEach(() => {
  root.style.removeProperty("--anim-speed-scale");
  delete root.dataset.eco;
  delete root.dataset.bgIdle;
  delete root.dataset.reducedMotion;
});

function sheet(laidOut = true) {
  const node = document.createElement("div");
  node.setAttribute("role", "dialog");
  node.tabIndex = -1;
  if (laidOut) {
    Object.defineProperty(node, "offsetWidth", { value: 560 });
    Object.defineProperty(node, "offsetHeight", { value: 640 });
  }
  document.body.append(node);
  return node;
}

describe("profile and contacts presence", () => {
  it("opens account navigation from the left without vertical travel and keeps its geometry reversible", () => {
    const node = sheet();
    const transition = accountMenuTransition(node);
    const enter = transition({ direction: "in" });
    const exit = transition({ direction: "out" });
    expect(enter.duration).toBe(260);
    expect(exit.duration).toBe(160);
    expect(enter.css?.(0, 1)).toBe("opacity: 0; scale: 0.98; translate: -10px 0;");
    for (const t of [0, .25, .6, 1]) expect(enter.css?.(t, 1 - t)).toBe(exit.css?.(t, 1 - t));
    root.dataset.reducedMotion = "true";
    expect(transition({ direction: "in" }).css?.(.5, .5)).toBe("opacity: 0.5;");
  });

  it("keeps the same geometry when reversing and uses the current speed once for each direction", () => {
    const node = sheet();
    const transition = profileSheetTransition(node);
    const enter = transition({ direction: "in" });
    const exit = transition({ direction: "out" });
    expect(enter.duration).toBe(220);
    expect(exit.duration).toBe(140);
    for (const t of [0, .25, .6, 1]) expect(enter.css?.(t, 1 - t)).toBe(exit.css?.(t, 1 - t));
    expect(enter.css?.(0, 1)).toContain("scale: 0.99; translate: 0 6px");
    expect(enter.css?.(1, 0)).toContain("scale: 1; translate: 0 0px");
    root.style.setProperty("--anim-speed-scale", "1.35");
    expect(transition({ direction: "in" }).duration).toBe(297);
    expect(transition({ direction: "out" }).duration).toBe(189);
    const backdrop = profileBackdropTransition(node);
    root.style.removeProperty("--anim-speed-scale");
    expect(backdrop({ direction: "in" }).duration).toBe(150);
    expect(backdrop({ direction: "out" }).duration).toBe(120);
    expect(backdrop({ direction: "in" }).css?.(.5, .5)).toBe("opacity: 0.5;");
  });

  it("reads changed motion policy at exit and skips stationary or unlaid-out surfaces", () => {
    const node = sheet();
    const transition = profileSheetTransition(node);
    expect(transition({ direction: "in" }).duration).toBe(220);
    root.dataset.reducedMotion = "true";
    const reduced = transition({ direction: "out" });
    expect(reduced.duration).toBe(70);
    expect(reduced.css?.(.5, .5)).toBe("opacity: 0.5;");
    delete root.dataset.reducedMotion;
    for (const flag of ["eco", "bgIdle"] as const) {
      root.dataset[flag] = "true";
      expect(transition({ direction: "out" }).duration).toBe(0);
      delete root.dataset[flag];
    }
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    expect(transition({ direction: "in" }).css?.(.5, .5)).toBe("opacity: 0.5;");
    expect(profileSheetTransition(node, { enabled: false })({ direction: "in" }).duration).toBe(0);
    expect(profileSheetTransition(sheet(false))({ direction: "out" }).duration).toBe(0);
  });

  it("finishes running motion when policy changes and releases its observers on destroy", async () => {
    const node = sheet();
    const running = { playState: "running", finish: vi.fn() };
    const paused = { playState: "paused", finish: vi.fn() };
    const finished = { playState: "finished", finish: vi.fn() };
    vi.spyOn(node, "getAnimations").mockReturnValue([running, paused, finished] as unknown as Animation[]);
    const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.spyOn(window, "matchMedia").mockReturnValue(media as unknown as MediaQueryList);
    const action = watchSheetMotion(node);
    root.dataset.eco = "true";
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(running.finish).toHaveBeenCalledOnce();
    expect(paused.finish).toHaveBeenCalledOnce();
    expect(finished.finish).not.toHaveBeenCalled();
    action.destroy();
    expect(media.removeEventListener).toHaveBeenCalledWith("change", media.addEventListener.mock.calls[0][1]);
    root.dataset.reducedMotion = "true";
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(running.finish).toHaveBeenCalledOnce();
  });

  it("clears the exiting state and restores focus after reversal without stealing an overlying dialog", () => {
    const node = sheet();
    const button = document.createElement("button");
    node.append(button);
    const action = watchSheetMotion(node);
    node.addEventListener("introstart", startSheetIntro);
    node.addEventListener("outrostart", startSheetOutro);
    try {
      button.focus();
      node.inert = true;
      node.dispatchEvent(new Event("outrostart"));
      expect(node.contains(document.activeElement)).toBe(false);
      expect(node.hasAttribute("data-sheet-exiting")).toBe(true);
      expect(node.getAttribute("aria-hidden")).toBe("true");
      node.inert = false;
      node.dispatchEvent(new Event("introstart"));
      expect(node.hasAttribute("data-sheet-exiting")).toBe(false);
      expect(node.hasAttribute("aria-hidden")).toBe(false);
      expect(document.activeElement).toBe(button);
      node.dispatchEvent(new Event("outrostart"));
      const confirm = document.createElement("div");
      confirm.className = "confirm";
      const cancel = document.createElement("button");
      confirm.append(cancel);
      document.body.append(confirm);
      cancel.focus();
      node.dispatchEvent(new Event("outrostart"));
      expect(document.activeElement).toBe(cancel);
      node.dispatchEvent(new Event("introstart"));
      expect(document.activeElement).toBe(cancel);
    } finally {
      action.destroy();
    }
  });
});
