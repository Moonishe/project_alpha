import { invoke } from "@tauri-apps/api/core";
import type { IconPack } from "./iconPacks";
import gearIcon from "../../src-tauri/icons/system/32x32.png";
import nothingIcon from "../../src-tauri/icons/system/nothing.png";
import upixelIcon from "../../src-tauri/icons/system/upixel.png";

type NativeIconStyle = Exclude<IconPack, "default"> | "gear";
const desktopIconImages = { gear: gearIcon, nothing: nothingIcon, upixel: upixelIcon };

export function resolveDesktopIcon(pack: IconPack): NativeIconStyle {
  return pack === "default" ? "gear" : pack;
}

export function desktopIconAsset(pack: IconPack): string {
  return desktopIconImages[resolveDesktopIcon(pack)];
}

export function isWindowsDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && /Windows/i.test(navigator.userAgent);
}

type Update = { root: HTMLElement; icon: NativeIconStyle; key: string };
let pending: Update | undefined;
let applied: string | undefined;
let sending = false;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Syncs the rendered accent after a picker drag, with one native write in flight. */
export function syncDesktopAppearance(root: HTMLElement, icon: NativeIconStyle): void {
  if (!isWindowsDesktop()) return;
  const key = [root.dataset.theme, root.dataset.accent, root.style.getPropertyValue("--accent"), icon].join("|");
  if (pending?.key === key || (!pending && !sending && key === applied)) return;
  pending = { root, icon, key };
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    void flush();
  }, 120);
}

async function flush(): Promise<void> {
  if (sending || !pending || timer !== undefined) return;
  const { root, icon, key } = pending;
  pending = undefined;
  if (key === applied) return;
  const accent = getComputedStyle(root).getPropertyValue("--accent").trim();
  if (!/^#[0-9a-f]{6}$/i.test(accent)) return;
  sending = true;
  try {
    await invoke("set_desktop_appearance", { accent, light: root.dataset.theme === "light", icon });
    applied = key;
  } catch {
    // A later settings change can retry if the window closed or the command failed.
  } finally {
    sending = false;
    if (pending) void flush();
  }
}
