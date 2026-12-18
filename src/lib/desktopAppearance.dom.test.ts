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
  localStorage.removeItem("project_alpha.settings");
  document.documentElement.removeAttribute("style");
  delete document.documentElement.dataset.theme;
});

it("sends the final accent during a drag and updates shape and light mode", async () => {
  const { syncDesktopAppearance } = await import("./desktopAppearance");
  const root = document.documentElement;
  root.style.setProperty("--accent", "#5ea5e8");
  syncDesktopAppearance(root, "alpha");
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
  expect(resolveDesktopIcon("default")).toBe("alpha");
  expect(resolveDesktopIcon("upixel")).toBe("upixel");
  expect(resolveDesktopIcon("nothing")).toBe("nothing");
  expect(resolveDesktopIcon("hellas")).toBe("hellas");
});

it("sends the final palette color while the window color is still transitioning", async () => {
  const { syncDesktopAppearance } = await import("./desktopAppearance");
  const root = document.documentElement;
  const palette = document.createElement("style");
  palette.textContent = ":root { --accent: rgb(170, 140, 246); --accent-target: #a78bfa; }";
  document.head.append(palette);
  try {
    syncDesktopAppearance(root, "hellas");
    await vi.advanceTimersByTimeAsync(120);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("set_desktop_appearance", {
      accent: "#a78bfa", light: false, icon: "hellas",
    });
  } finally {
    palette.remove();
  }
});

it("retries a transient Windows tray error with the latest appearance", async () => {
  invoke.mockRejectedValueOnce(new Error("Tray cannot update yet"));
  const { syncDesktopAppearance } = await import("./desktopAppearance");
  const root = document.documentElement;
  root.dataset.theme = "light";
  root.style.setProperty("--accent", "#6338c8");
  syncDesktopAppearance(root, "hellas");
  await vi.runAllTimersAsync();
  const appearance = { accent: "#6338c8", light: true, icon: "hellas" };
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenLastCalledWith("set_desktop_appearance", appearance);

  syncDesktopAppearance(root, "hellas");
  await vi.runAllTimersAsync();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("retries an exhausted tray write on the next settings change and then stays idle", async () => {
  const { applyVisualSettings, settings } = await import("./settings.svelte");
  const error = new Error("Explorer is restarting");
  invoke.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockRejectedValueOnce(error);
  applyVisualSettings("dark");
  await vi.runAllTimersAsync();
  expect(invoke).toHaveBeenCalledTimes(3);
  settings.stickerSizePx = 148;
  applyVisualSettings("dark");
  await vi.runAllTimersAsync();
  expect(invoke).toHaveBeenCalledTimes(4);
  expect(invoke.mock.calls[3]).toEqual(invoke.mock.calls[0]);
  applyVisualSettings("dark");
  await vi.runAllTimersAsync();
  expect(invoke).toHaveBeenCalledTimes(4);
});

it("discards a failed write when the user has already selected a different tray icon", async () => {
  let rejectFirst!: (error: Error) => void;
  invoke.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }));
  const { syncDesktopAppearance } = await import("./desktopAppearance");
  const root = document.documentElement;
  root.style.setProperty("--accent", "#a78bfa");
  syncDesktopAppearance(root, "hellas");
  await vi.advanceTimersByTimeAsync(120);
  syncDesktopAppearance(root, "upixel");
  rejectFirst(new Error("Tray cannot update yet"));
  await vi.runAllTimersAsync();
  expect(invoke.mock.calls.map(([, appearance]) => appearance.icon)).toEqual(["hellas", "upixel"]);
});

it.each(["default", "nothing", "upixel", "hellas"] as const)("uses distinct light and dark artwork for %s", async (pack) => {
  const { desktopIconAsset } = await import("./desktopAppearance");
  expect(desktopIconAsset(pack, "dark")).not.toBe(desktopIconAsset(pack, "light"));
});

it("syncs the Windows icon from the chosen pack even with a legacy override", async () => {
  localStorage.setItem("project_alpha.settings", JSON.stringify({
    iconPack: "upixel",
    desktopIcon: "flight",
  }));
  const { applyVisualSettings, settings } = await import("./settings.svelte");
  applyVisualSettings();
  document.documentElement.style.setProperty("--accent", "#5ea5e8");
  await vi.advanceTimersByTimeAsync(120);
  expect(invoke).toHaveBeenLastCalledWith("set_desktop_appearance", expect.objectContaining({ icon: "upixel" }));

  settings.iconPack = "hellas";
  applyVisualSettings();
  document.documentElement.style.setProperty("--accent", "#5ea5e8");
  await vi.advanceTimersByTimeAsync(120);
  expect(invoke).toHaveBeenLastCalledWith("set_desktop_appearance", expect.objectContaining({ icon: "hellas" }));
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
