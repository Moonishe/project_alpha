// Dark-first theme preference, applied synchronously before the first paint
// (from main.ts). Implicit startup defaults are NEVER written to storage so
// future defaults are respected; only explicit user choices persist.

import { invoke } from "@tauri-apps/api/core";
import { tick } from "svelte";
import { writable, type Readable } from "svelte/store";
import { applyVisualSettings } from "./settings.svelte";

export type Theme = "dark" | "light";
export const THEME_LABEL = { light: "Светлая", dark: "Тёмная" } as const;

const CHOICE_KEY = "project_alpha.theme.choice.v2";
const EXPLICIT_KEY = "project_alpha.theme.explicit.v2";
const MIGRATED_KEY = "project_alpha.theme.migrated.v2";
const SYSTEM_THEME_CACHE_KEY = "project_alpha.systemTheme.cache.v1";

function parseTheme(raw: unknown): Theme | null {
  return raw === "dark" || raw === "light" ? raw : null;
}

function readCachedSystemTheme(): Theme | null {
  try {
    return parseTheme(localStorage.getItem(SYSTEM_THEME_CACHE_KEY));
  } catch {
    return null;
  }
}

export function detectBrowserSystemTheme(): Theme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "dark";
  try {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  } catch {
    return "dark";
  }
}

let memoryExplicitFallback: Theme | null = null;
let explicitStorageFailed = false;

/** Returns the user's explicit v2 theme choice, or `null` when still on the implicit default. */
export function explicitUserTheme(): Theme | null {
  if (explicitStorageFailed) return memoryExplicitFallback;
  try {
    return localStorage.getItem(EXPLICIT_KEY) === "1"
      ? parseTheme(localStorage.getItem(CHOICE_KEY))
      : null;
  } catch {
    return memoryExplicitFallback;
  }
}

const initialSystemTheme: Theme = readCachedSystemTheme() ?? detectBrowserSystemTheme();
let activeSystemTheme: Theme = initialSystemTheme;

const themeStore = writable<Theme>("dark");
const systemThemeStore = writable<Theme>(initialSystemTheme);
const iconThemeStore = writable<Theme>(explicitUserTheme() ?? initialSystemTheme);

export const currentTheme: Readable<Theme> = { subscribe: themeStore.subscribe };
/** OS app theme preference (Windows `AppsUseLightTheme`, or `prefers-color-scheme` outside Tauri). */
export const systemTheme: Readable<Theme> = { subscribe: systemThemeStore.subscribe };
/** Effective artwork theme for app icons: explicit user choice if set, otherwise OS theme. */
export const iconTheme: Readable<Theme> = { subscribe: iconThemeStore.subscribe };

function syncIconThemeDom(explicitChoice: Theme | null) {
  const effective: Theme = explicitChoice ?? activeSystemTheme;
  iconThemeStore.set(effective);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.iconTheme = effective;
  }
  return effective;
}

/**
 * Resolves the real OS app theme (`get_system_theme` in Tauri Windows because the
 * WebView2 window itself pins `"theme": "Dark"`, `matchMedia` elsewhere).
 * Always refreshes the cached OS theme; only updates live `iconTheme` when
 * `shouldApply()` returns true (so a late IPC reply after the boot timeout
 * never swaps the rendered icon mid-intro).
 */
export async function initSystemIconTheme(options?: {
  shouldApply?: () => boolean;
}): Promise<Theme> {
  let detected: Theme = activeSystemTheme;
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (inTauri) {
    try {
      const raw = await invoke<string>("get_system_theme");
      const parsed = parseTheme(raw);
      if (parsed) detected = parsed;
    } catch {
      detected = readCachedSystemTheme() ?? "dark";
    }
  } else {
    detected = detectBrowserSystemTheme();
  }
  try {
    localStorage.setItem(SYSTEM_THEME_CACHE_KEY, detected);
  } catch {
    // Storage unavailable; keep resolved theme in memory when applied.
  }
  systemThemeStore.set(detected);
  if (options?.shouldApply && !options.shouldApply()) {
    return currentIconTheme();
  }
  activeSystemTheme = detected;
  const effective = syncIconThemeDom(explicitUserTheme());
  applyVisualSettings();
  return effective;
}

/** Returns the current effective icon theme synchronously. */
export function currentIconTheme(): Theme {
  return explicitUserTheme() ?? activeSystemTheme;
}

/**
 * Resolves the startup theme synchronously without writing an explicit-choice flag.
 * Intentional one-time reset of unflagged legacy keys (`project_alpha.theme`,
 * `kyus.theme`): earlier builds persisted the implicit default `"light"` on
 * first boot, so unflagged legacy values cannot be distinguished from explicit
 * choices and reset once to `"dark"`. Subsequent explicit choices via
 * `chooseTheme()` are persisted under `*.v2` keys and always preserved.
 */
export function savedTheme(): Theme {
  if (explicitStorageFailed && memoryExplicitFallback) {
    return memoryExplicitFallback;
  }
  try {
    const explicit = localStorage.getItem(EXPLICIT_KEY) === "1";
    const choice = parseTheme(localStorage.getItem(CHOICE_KEY));
    if (explicit && choice) return choice;
    try {
      if (localStorage.getItem(MIGRATED_KEY) !== "1") {
        localStorage.setItem(MIGRATED_KEY, "1");
      }
    } catch {
      // Read-only or full storage: still resolve cleanly to dark.
    }
    return "dark";
  } catch {
    return memoryExplicitFallback ?? "dark";
  }
}

let themeSwitchRevision = 0;
let themeSwitchFrame: number | null = null;

function cancelThemeSwitchFrame(): void {
  if (themeSwitchFrame === null) return;
  if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(themeSwitchFrame);
  themeSwitchFrame = null;
}

function finishThemeSwitch(root: HTMLElement): void {
  const revision = ++themeSwitchRevision;
  cancelThemeSwitchFrame();
  const clear = () => {
    if (revision === themeSwitchRevision) {
      themeSwitchFrame = null;
      delete root.dataset.themeSwitch;
    }
  };
  void tick().then(() => {
    if (revision !== themeSwitchRevision) return;
    if (typeof requestAnimationFrame !== "function") {
      clear();
      return;
    }
    themeSwitchFrame = requestAnimationFrame(() => {
      if (revision !== themeSwitchRevision) return;
      themeSwitchFrame = requestAnimationFrame(clear);
    });
  });
}

/** Applies `theme` to the DOM without writing `localStorage` unless requested. */
export function applyTheme(theme: Theme, options?: { persist?: boolean }) {
  const root = document.documentElement;
  const switching = Boolean(root.dataset.theme && root.dataset.theme !== theme);
  if (switching) root.dataset.themeSwitch = "";
  root.dataset.theme = theme;
  themeStore.set(theme);
  if (options?.persist) {
    memoryExplicitFallback = theme;
    try {
      localStorage.setItem(CHOICE_KEY, theme);
      localStorage.setItem(EXPLICIT_KEY, "1");
      localStorage.setItem(MIGRATED_KEY, "1");
      explicitStorageFailed = false;
    } catch {
      // Storage blocked/full; keep the explicit choice active in memory for this session.
      explicitStorageFailed = true;
    }
  }
  const explicit = options?.persist ? theme : explicitUserTheme();
  syncIconThemeDom(explicit);
  applyVisualSettings();
  if (root.hasAttribute("data-theme-switch")) {
    finishThemeSwitch(root);
  }
}

/** Applies and persists an explicit user theme selection. */
export function chooseTheme(theme: Theme) {
  applyTheme(theme, { persist: true });
}
