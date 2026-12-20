import { invoke } from "@tauri-apps/api/core";
import { writable, type Readable } from "svelte/store";
import type { IconPack } from "./iconPacks";
import type { Theme } from "./theme";
import type { IconGradient, IconTintMode } from "./settings.svelte";
import alphaDark from "../../src-tauri/icons/system/icon.svg";
import alphaLight from "../../src-tauri/icons/system/icon-light.svg";
import nothingDark from "../../src-tauri/icons/system/nothing.svg";
import nothingLight from "../../src-tauri/icons/system/nothing-light.svg";
import upixelDark from "../../src-tauri/icons/system/upixel.svg";
import upixelLight from "../../src-tauri/icons/system/upixel-light.svg";
import hellasDark from "../../src-tauri/icons/system/hellas.svg";
import hellasLight from "../../src-tauri/icons/system/hellas-light.svg";

type NativeIconStyle = Exclude<IconPack, "default"> | "alpha";
const desktopIconImages = {
  dark: { alpha: alphaDark, nothing: nothingDark, upixel: upixelDark, hellas: hellasDark },
  light: { alpha: alphaLight, nothing: nothingLight, upixel: upixelLight, hellas: hellasLight },
} satisfies Record<Theme, Record<NativeIconStyle, string>>;

export function resolveDesktopIcon(pack: IconPack): NativeIconStyle {
  return pack === "default" ? "alpha" : pack;
}

export function desktopIconAsset(pack: IconPack, theme: Theme): string {
  return desktopIconImages[theme][resolveDesktopIcon(pack)];
}

export function isWindowsDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && /Windows/i.test(navigator.userAgent);
}

export type DesktopAppearance = {
  accent: string;
  light: boolean;
  icon: NativeIconStyle;
  tint?: IconTintMode;
  gradient?: IconGradient;
};
type Appearance = DesktopAppearance;
const appearanceStore = writable<Appearance>({ accent: "#e8edf7", light: false, icon: "alpha" });
export const desktopAppearance: Readable<Appearance> = { subscribe: appearanceStore.subscribe };
let published = "";
type Update = { appearance: Appearance; key: string; retries: number };
const RETRY_DELAY_MS = [220, 550];
let pending: Update | undefined;
let applied: string | undefined;
let sending = false;
// Let the next settings application retry after the bounded automatic retries.
export let desktopAppearanceNeedsRetry = false;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Normalizes `#rrggbb`, `#rgb`, or `rgb(r, g, b)` (integer or fractional) into `#rrggbb`. */
export function normalizeHexAccent(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(trimmed);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)(?:[\s,/]+[\d.]+%?)?\s*\)$/i.exec(trimmed);
  if (!rgb) return null;
  const rawParts = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  if (rawParts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
  return `#${rawParts.map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
}

/** Syncs the rendered accent after a picker drag, with one native write in flight. */
export function syncDesktopAppearance(root: HTMLElement, icon: NativeIconStyle, gradient?: IconGradient | null): void {
  const light = (root.dataset.iconTheme ?? root.dataset.theme) === "light";
  const favicon = root.ownerDocument.getElementById("app-favicon");
  const asset = desktopIconImages[light ? "light" : "dark"][icon];
  if (favicon && favicon.getAttribute("href") !== asset) favicon.setAttribute("href", asset);
  // --accent animates on the window. Persist the destination color for the badge.
  // Skip getComputedStyle when the inline custom accent is already set on root.
  const inlineAccent = normalizeHexAccent(root.style.getPropertyValue("--accent"));
  const accent = inlineAccent ?? (() => {
    const styles = getComputedStyle(root);
    return normalizeHexAccent(styles.getPropertyValue("--accent-target"))
      ?? normalizeHexAccent(styles.getPropertyValue("--accent"))
      ?? "#e8edf7";
  })();
  const tint = root.dataset.iconTint === "accent" || root.dataset.iconTint === "mono"
    ? root.dataset.iconTint
    : undefined;
  const appearance: Appearance = { icon, light, accent };
  if (tint) appearance.tint = tint;
  if (gradient && tint !== "mono") appearance.gradient = [gradient[0], gradient[1]];
  const key = JSON.stringify(appearance);
  if (key !== published) {
    published = key;
    appearanceStore.set(appearance);
  }
  if (!isWindowsDesktop()) return;
  if (pending?.key === key || (!pending && !sending && key === applied)) return;
  desktopAppearanceNeedsRetry = false;
  pending = { appearance, key, retries: 0 };
  schedule(120);
}

function schedule(delay: number): void {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    void flush();
  }, delay);
}

async function flush(): Promise<void> {
  if (sending || !pending || timer !== undefined) return;
  const update = pending;
  pending = undefined;
  if (update.key === applied) return;
  sending = true;
  try {
    await invoke("set_desktop_appearance", update.appearance);
    applied = update.key;
  } catch {
    // Rust may have saved the new choice before Explorer accepted the icon.
    applied = undefined;
    const delay = RETRY_DELAY_MS[update.retries];
    if (!pending && delay !== undefined) {
      pending = { ...update, retries: update.retries + 1 };
      schedule(delay);
    } else if (!pending) {
      desktopAppearanceNeedsRetry = true;
    }
  } finally {
    sending = false;
    if (pending) void flush();
  }
}
