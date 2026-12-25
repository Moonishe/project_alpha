import { afterEach, describe, expect, it, vi } from "vitest";
import infoPanelSource from "./InfoPanel.svelte?raw";
import profileNavSource from "../lib/ProfileNavigation.svelte?raw";
import { componentCss } from "../lib/test-setup/styleCheck";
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
    expect(enter.duration).toBe(200);
    expect(exit.duration).toBe(150);
    expect(enter.css?.(0, 1)).toBe("opacity: 0; scale: 0.985; translate: -6px 0;");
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

  it("sizes navigation to its own rail and prevents the dock or its header from sliding on reload", () => {
    const infoCss = componentCss(infoPanelSource);
    const navCss = componentCss(profileNavSource);

    expect(infoCss).toMatch(/@container profile-panel \(width < 480px\) or \(width < 28\.5em\)\s*\{\s*\.profile-workspace\s*\{\s*flex-direction: column;\s*\}\s*\.profile-scroll\.shared\s*\{\s*flex: none;\s*max-height: 55%;/);
    expect(navCss).toContain("container: nav / inline-size");
    expect(navCss).toMatch(/@container nav \(width >= 268px\) and \(width >= 20em\)/);

    // Late profile details must not start a second spatial entrance on the
    // workspace. Only normal-motion users get an opacity reveal of the dock.
    expect(infoCss).toMatch(/@keyframes docked-profile-opacity\s*\{\s*from\s*\{\s*opacity:\s*0;\s*\}\s*to\s*\{\s*opacity:\s*1;\s*\}\s*\}/);
    expect(infoCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*:global\(:root:not\(\[data-reduced-motion="true"\],[^{}]*\[data-eco="true"\][^{}]*\)\)\s*\.panel\.docked\s*\{\s*animation:\s*docked-profile-opacity/);
    expect(infoCss).not.toContain("docked-panel-content-in");
    expect(infoCss).toMatch(/\.profile-workspace\.home\s*>\s*\.profile-scroll,\s*\.activity-scroll\s*\{\s*scrollbar-gutter:\s*stable/);
    expect(infoCss).toMatch(/@keyframes profile-contact-arrive\s*\{\s*from\s*\{\s*opacity:\s*0;\s*translate:\s*0 5px;\s*\}\s*to\s*\{\s*opacity:\s*1;\s*translate:\s*0 0;\s*\}\s*\}/);
    expect(infoCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*no-preference\)[\s\S]*?\.contact-basics > \.row\s*\{\s*animation:\s*profile-contact-arrive/);
  });
});
