// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows");
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  invoke.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem("kyus.settings");
  document.documentElement.removeAttribute("style");
  delete document.documentElement.dataset.theme;
});

it("sends the final accent during a drag and updates shape and light mode", async () => {
  const { syncDesktopAppearance } = await import("./desktopAppearance");
  const root = document.documentElement;
  root.style.setProperty("--accent", "#5ea5e8");
  syncDesktopAppearance(root, "gear");
  root.style.setProperty("--accent", "#a78bfa");
  root.dataset.theme = "light";
  syncDesktopAppearance(root, "nothing");
  await vi.advanceTimersByTimeAsync(120);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("set_desktop_appearance", {
    accent: "#a78bfa", light: true, icon: "nothing",
  });
  syncDesktopAppearance(root, "nothing");
  await vi.advanceTimersByTimeAsync(120);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("maps each icon pack to its Windows icon", async () => {
  const { resolveDesktopIcon } = await import("./desktopAppearance");
  expect(resolveDesktopIcon("default")).toBe("gear");
  expect(resolveDesktopIcon("upixel")).toBe("upixel");
  expect(resolveDesktopIcon("nothing")).toBe("nothing");
});

it("syncs the Windows icon from the chosen pack even with a legacy override", async () => {
  localStorage.setItem("kyus.settings", JSON.stringify({
    iconPack: "upixel",
    desktopIcon: "flight",
  }));
  const { applyVisualSettings, settings } = await import("./settings.svelte");
  applyVisualSettings();
  document.documentElement.style.setProperty("--accent", "#5ea5e8");
  await vi.advanceTimersByTimeAsync(120);
  expect(invoke).toHaveBeenLastCalledWith("set_desktop_appearance", expect.objectContaining({ icon: "upixel" }));

  settings.iconPack = "nothing";
  applyVisualSettings();
  document.documentElement.style.setProperty("--accent", "#5ea5e8");
  await vi.advanceTimersByTimeAsync(120);
  expect(invoke).toHaveBeenLastCalledWith("set_desktop_appearance", expect.objectContaining({ icon: "nothing" }));
});

it("finishes a pending native write before sending the newest choice", async () => {
  let finishFirst!: () => void;
  invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; }));
  const { syncDesktopAppearance } = await import("./desktopAppearance");
  const root = document.documentElement;
  root.style.setProperty("--accent", "#3ecf8e");
  syncDesktopAppearance(root, "upixel");
  await vi.advanceTimersByTimeAsync(120);
  root.style.setProperty("--accent", "#f47296");
  syncDesktopAppearance(root, "nothing");
  await vi.advanceTimersByTimeAsync(120);
  expect(invoke).toHaveBeenCalledTimes(1);
  finishFirst();
  await vi.advanceTimersByTimeAsync(0);
  expect(invoke).toHaveBeenNthCalledWith(2, "set_desktop_appearance", {
    accent: "#f47296", light: false, icon: "nothing",
  });
});
