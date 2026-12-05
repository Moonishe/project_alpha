// Light or dark look, remembered per computer. Applied before the first
// paint (from main.ts) so the window never flashes the other theme.

import { applyVisualSettings } from "./settings.svelte";

export type Theme = "dark" | "light";

const KEY = "kyus.theme";

export function savedTheme(): Theme {
  try {
    return localStorage.getItem(KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function applyTheme(theme: Theme) {
  const root = document.documentElement;
  const switching = Boolean(root.dataset.theme && root.dataset.theme !== theme);
  if (switching) root.dataset.themeSwitch = "";
  root.dataset.theme = theme;
  applyVisualSettings();
  if (switching) {
    // Apply the new palette before restoring transitions for accent changes.
    getComputedStyle(root).getPropertyValue("--bubble-out");
    delete root.dataset.themeSwitch;
  }
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    // Not remembered; the choice still holds until restart.
  }
}
