/**
 * Performance & Eco coordinator for Liquid Glass and springs.
 *
 * Watches page visibility and optional Tauri `project_alpha:eco` minimization events,
 * evicting SVG filters and stopping rAF spring loops whenever hidden/minimized.
 */

import { pageVisible } from "../viewport.svelte";
import { evictUnreferencedAvatars } from "../ipc";
import { evictAllGlass, refreshAllGlass, trimGlassCaches } from "./optics";
import { pauseAllSprings } from "./spring";
import { pauseAllOverscrolls } from "./overscroll";

let rustMinimized = false;
let rustBgIdle = false;
let currentEco = false;
let currentBgIdle = false;
let currentSuspended = false;

function applyEcoState(): void {
  if (typeof document === "undefined") return;
  const nextEco = !pageVisible() || rustMinimized;
  const nextBgIdle = rustBgIdle;
  const nextSuspended = nextEco || nextBgIdle;
  const wasSuspended = currentSuspended;

  currentEco = nextEco;
  currentBgIdle = nextBgIdle;
  currentSuspended = nextSuspended;

  const { dataset } = document.documentElement;
  const nextEcoStr = nextEco ? "true" : "false";
  const nextBgStr = nextBgIdle ? "true" : "false";
  if (dataset.eco !== nextEcoStr) dataset.eco = nextEcoStr;
  if (dataset.bgIdle !== nextBgStr) dataset.bgIdle = nextBgStr;

  if (nextSuspended && !wasSuspended) {
    evictAllGlass();
    pauseAllSprings();
    pauseAllOverscrolls();
    evictUnreferencedAvatars();
  } else if (!nextSuspended && wasSuspended) {
    refreshAllGlass();
  }
}

/** Initializes global eco listeners. */
export function initPerfEco(): () => void {
  let disposed = false;
  const unlisteners: Array<() => void> = [];

  if (typeof window !== "undefined") {
    const onBlur = () => trimGlassCaches();
    window.addEventListener("blur", onBlur);
    unlisteners.push(() => window.removeEventListener("blur", onBlur));
  }

  applyEcoState();

  const stopEffect = $effect.root(() => {
    $effect(() => {
      pageVisible();
      applyEcoState();
    });
  });

  async function register(
    name: "project_alpha:eco" | "project_alpha:bg-idle",
    update: (value: boolean) => void,
  ): Promise<void> {
    const { listen } = await import("@tauri-apps/api/event");
    if (disposed) return;

    const unlisten = await listen<boolean>(name, (event) => {
      if (disposed) return;
      update(Boolean(event.payload));
      applyEcoState();
    });

    if (disposed) {
      unlisten();
    } else {
      unlisteners.push(unlisten);
    }
  }

  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    void register("project_alpha:eco", (value) => {
      rustMinimized = value;
    }).catch(() => {
      // Running without event capability; visibilitychange still governs eco.
    });
    void register("project_alpha:bg-idle", (value) => {
      rustBgIdle = value;
    }).catch(() => {
      // Running without event capability; visibilitychange still governs eco.
    });
  }

  return () => {
    if (disposed) return;
    disposed = true;
    const wasSuspended = currentSuspended;
    stopEffect();
    rustMinimized = false;
    rustBgIdle = false;
    currentEco = false;
    currentBgIdle = false;
    currentSuspended = false;
    if (typeof document !== "undefined") {
      document.documentElement.dataset.eco = "false";
      document.documentElement.dataset.bgIdle = "false";
    }
    if (wasSuspended) {
      refreshAllGlass();
    }
    for (const unlisten of unlisteners.splice(0)) {
      unlisten();
    }
  };
}
