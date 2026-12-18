/**
 * Performance & Eco coordinator for Liquid Glass and springs.
 *
 * Watches page visibility and optional Tauri `project_alpha:eco` minimization events,
 * evicting SVG filters and stopping rAF spring loops whenever hidden/minimized.
 */

import { pageVisible } from "../viewport.svelte";
import { evictUnreferencedAvatars } from "../ipc";
import { evictAllGlass, refreshAllGlass } from "./optics";
import { notifyMotionPolicyChange } from "./motionPolicy";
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
  const wasEco = currentEco;
  const wasBgIdle = currentBgIdle;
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
    pauseAllSprings();
    pauseAllOverscrolls();
  }
  if (nextEco !== wasEco || nextBgIdle !== wasBgIdle || nextSuspended !== wasSuspended) {
    notifyMotionPolicyChange();
  }
  // Only evict glass SVG filters and avatars when the window is actually hidden
  // or minimized (`eco`). Doing this on mere Alt+Tab (`bg-idle`) causes visible
  // icon/glass flickering and full-UI re-rasterization when focus returns.
  if (nextEco && !wasEco) {
    evictAllGlass();
    evictUnreferencedAvatars();
  } else if (!nextEco && wasEco) {
    refreshAllGlass();
  }
}

/** Initializes global eco listeners. */
export function initPerfEco(): () => void {
  let disposed = false;
  const unlisteners: Array<() => void> = [];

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

  const healOnInteraction = () => {
    if (disposed || typeof document === "undefined" || document.visibilityState !== "visible") return;
    if (!rustBgIdle && !rustMinimized) return;
    rustBgIdle = false;
    rustMinimized = false;
    applyEcoState();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("focus", healOnInteraction, { passive: true });
    window.addEventListener("pointerdown", healOnInteraction, { passive: true, capture: true });
    unlisteners.push(() => {
      window.removeEventListener("focus", healOnInteraction);
      window.removeEventListener("pointerdown", healOnInteraction, true);
    });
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
    const wasEco = currentEco;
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
    notifyMotionPolicyChange();
    if (wasEco) {
      refreshAllGlass();
    }
    for (const unlisten of unlisteners.splice(0)) {
      unlisten();
    }
  };
}
