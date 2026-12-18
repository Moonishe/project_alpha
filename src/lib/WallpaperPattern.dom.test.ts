import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import WallpaperPattern from "./WallpaperPattern.svelte";
import { applyVisualSettings, importSettingsJson, saveSettingsOnly, settings } from "./settings.svelte";
import { wallpaperBackground } from "./wallpaperPattern";
import { wallpaperIndexedDbMock } from "./test-setup/wallpaper";

beforeEach(() => vi.stubGlobal("indexedDB", wallpaperIndexedDbMock().indexedDB));

const initial = { pattern: settings.chatWallpaperPattern, opacity: settings.chatWallpaperOpacity, asset: settings.chatWallpaperCustom, latex: settings.renderLatex };
afterEach(() => {
  cleanup();
  settings.chatWallpaperPattern = initial.pattern;
  settings.chatWallpaperOpacity = initial.opacity;
  settings.chatWallpaperCustom = initial.asset;
  settings.renderLatex = initial.latex;
  localStorage.removeItem("project_alpha.settings");
  document.documentElement.style.removeProperty("--chat-pattern");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("imports a local SVG and exposes it as a selectable pattern", async () => {
  settings.chatWallpaperPattern = "stars";
  settings.chatWallpaperCustom = "";
  const view = render(WallpaperPattern, { theme: "dark" });
  const file = new File(["<svg viewBox='0 0 20 20'><circle cx='10' cy='10' r='4'/></svg>"], "my-pattern.svg", { type: "image/svg+xml" });
  await fireEvent.change(view.getByLabelText("Файл своего узора"), { target: { files: [file] } });
  await vi.waitFor(() => expect(settings.chatWallpaperPattern).toBe("custom"));
  expect(settings.chatWallpaperCustom).toMatch(/^data:image\/svg\+xml,/);
  expect(view.getByRole("radio", { name: "Свой узор" })).toBeTruthy();
});

it("restores the previous wallpaper on storage quota failure", async () => {
  settings.chatWallpaperPattern = "waves";
  settings.chatWallpaperCustom = "";
  const view = render(WallpaperPattern, { theme: "dark" });
  const file = new File(["<svg viewBox='0 0 20 20'><circle cx='10' cy='10' r='4'/></svg>"], "my-pattern.svg", { type: "image/svg+xml" });
  const write = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
  await fireEvent.change(view.getByLabelText("Файл своего узора"), { target: { files: [file] } });
  await vi.waitFor(() => expect(write).toHaveBeenCalled());
  await vi.waitFor(() => expect(view.getByRole("alert").textContent).toContain("недостаточно места"));
  expect(settings.chatWallpaperPattern).toBe("waves");
  expect(settings.chatWallpaperCustom).toBe("");
});

it("removes the durable custom tile and returns to a built-in pattern", async () => {
  settings.chatWallpaperPattern = "stars";
  settings.chatWallpaperCustom = "";
  const view = render(WallpaperPattern, { theme: "dark" });
  const file = new File(["<svg viewBox='0 0 20 20'><circle r='3'/></svg>"], "pattern.svg", { type: "image/svg+xml" });
  await fireEvent.change(view.getByLabelText("Файл своего узора"), { target: { files: [file] } });
  await vi.waitFor(() => expect(settings.chatWallpaperPattern).toBe("custom"));
  await fireEvent.click(view.getByRole("button", { name: "Удалить свой узор" }));
  await vi.waitFor(() => expect(settings.chatWallpaperCustom).toBe(""));
  expect(settings.chatWallpaperPattern).toBe("doodles");
  expect(JSON.parse(localStorage.getItem("project_alpha.settings")!)).not.toHaveProperty("chatWallpaperCustom");
});

it("persists the selected tile, updates strength, and disables strength for no pattern", async () => {
  settings.chatWallpaperPattern = "doodles";
  settings.chatWallpaperOpacity = 0.16;
  const view = render(WallpaperPattern, { theme: "dark" });
  const radio = view.getByRole("radio", { name: "Звёзды" }) as HTMLInputElement;
  await fireEvent.click(radio);
  expect(settings.chatWallpaperPattern).toBe("stars");
  expect(radio.checked).toBe(true);
  expect(JSON.parse(localStorage.getItem("project_alpha.settings")!).chatWallpaperPattern).toBe("stars");

  const slider = view.getByRole("slider", { name: "Интенсивность узора" }) as HTMLInputElement;
  await fireEvent.input(slider, { target: { value: "23" } });
  await fireEvent.change(slider);
  expect(settings.chatWallpaperOpacity).toBe(0.23);
  expect(JSON.parse(localStorage.getItem("project_alpha.settings")!).chatWallpaperOpacity).toBe(0.23);
  await fireEvent.click(view.getByRole("radio", { name: "Без узора" }));
  await tick();
  expect(slider.disabled).toBe(true);
  expect(document.documentElement.style.getPropertyValue("--chat-pattern")).toBe("none");
});

it("applies a changed pattern even when palette and atmosphere stay the same", () => {
  settings.chatWallpaperPattern = "waves";
  settings.chatWallpaperOpacity = 0.09;
  applyVisualSettings("dark");
  expect(document.documentElement.style.getPropertyValue("--chat-pattern")).toBe(wallpaperBackground("waves", 0.09, "dark"));
  settings.chatWallpaperPattern = "dots";
  applyVisualSettings("dark");
  expect(document.documentElement.style.getPropertyValue("--chat-pattern")).toBe(wallpaperBackground("dots", 0.09, "dark"));
  applyVisualSettings("light");
  expect(document.documentElement.style.getPropertyValue("--chat-pattern")).toBe(wallpaperBackground("dots", 0.09, "light"));
});

it("normalizes imported appearance and retains the explicit LaTeX opt-out in local storage", () => {
  importSettingsJson(JSON.stringify({ schemaVersion: 1, settings: { chatWallpaperPattern: "remote.svg", chatWallpaperOpacity: 9, renderLatex: false } }));
  expect(settings.chatWallpaperPattern).toBe("doodles");
  expect(settings.chatWallpaperOpacity).toBe(0.28);
  expect(settings.renderLatex).toBe(false);
  saveSettingsOnly();
  expect(JSON.parse(localStorage.getItem("project_alpha.settings")!).renderLatex).toBe(false);
  importSettingsJson(JSON.stringify({ schemaVersion: 1, settings: { renderLatex: "no" } }));
  expect(settings.renderLatex).toBe(true);
});
