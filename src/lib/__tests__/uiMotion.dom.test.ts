import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { isUiMotionAllowed, uiMotionDuration } from "../uiMotion";
import { viewerBackdropTransition, viewerChromeTransition, viewerMediaTransition } from "../portal";
import { closeMenu, openMenu } from "../menu.svelte";
import ContextMenu from "../ContextMenu.svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

const root = document.documentElement;

afterEach(() => {
  closeMenu();
  cleanup();
  document.querySelector(".app-overlays-root")?.remove();
  root.style.removeProperty("--anim-speed-scale");
  delete root.dataset.reducedMotion;
  delete root.dataset.bgIdle;
  delete root.dataset.eco;
  vi.restoreAllMocks();
});

function mountHost() {
  const host = document.createElement("div");
  host.className = "app-overlays-root";
  document.body.appendChild(host);
  return host;
}

describe("UI motion policy", () => {
  it.each(["eco", "bgIdle", "reducedMotion"])("follows runtime %s changes on viewer enter and exit", (key) => {
    const host = mountHost();
    expect(isUiMotionAllowed()).toBe(true);
    root.dataset[key] = "true";
    expect(isUiMotionAllowed()).toBe(false);
    for (const transition of [viewerBackdropTransition, viewerChromeTransition, viewerMediaTransition]) {
      expect(transition(host).duration).toBe(0);
      expect(transition(host, { exit: true }).duration).toBe(0);
    }
    root.dataset[key] = "false";
    expect(viewerMediaTransition(host).duration).toBe(240);
  });

  it("uses the current OS preference even when the app allows motion", () => {
    const host = mountHost();
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    expect(viewerChromeTransition(host).duration).toBe(0);
  });

  it("scales all viewer layers once without a computed style read", () => {
    const host = mountHost();
    const getStyle = vi.spyOn(window, "getComputedStyle");
    root.style.setProperty("--anim-speed-scale", "1.35");
    expect(viewerBackdropTransition(host).duration).toBe(324);
    expect(viewerChromeTransition(host).duration).toBe(284);
    expect(viewerMediaTransition(host, { exit: true }).duration).toBe(243);
    root.style.setProperty("--anim-speed-scale", "0.72");
    expect(viewerMediaTransition(host).duration).toBe(173);
    root.style.setProperty("--anim-speed-scale", "-1");
    expect(uiMotionDuration(240)).toBe(240);
    expect(getStyle).not.toHaveBeenCalled();
  });
});

it("pivots a clamped context menu at the invocation point, including partial edge overlap", async () => {
  render(ContextMenu);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(230);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(320);
  openMenu(new MouseEvent("contextmenu", { clientX: window.innerWidth - 84, clientY: window.innerHeight - 44 }), [
    { label: "Проверка", action: vi.fn() },
  ]);
  await tick();
  const menu = document.querySelector<HTMLElement>(".menu.placed")!;
  expect(menu.style.transformOrigin).toBe("150px 280px");
  expect(menu.style.left).toBe((window.innerWidth - 234) + "px");
  expect(menu.style.top).toBe((window.innerHeight - 324) + "px");
});
