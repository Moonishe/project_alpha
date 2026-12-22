/**
 * Performance & Eco coordinator for Liquid Glass and springs.
 *
 * Watches page visibility and optional Tauri `project_alpha:eco` minimization events,
 * evicting SVG filters and stopping rAF spring loops whenever hidden/minimized.
 */

import { markPageVisible, pageVisible } from "../viewport.svelte";
import { evictUnreferencedAvatars } from "../ipc";
import { evictIdlePhotos } from "../MessageImage.svelte";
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
  // Evict glass filters only when hidden/minimized (`eco`) so Alt+Tab never
  // flickers visible chrome; unreferenced (`refs === 0`) off-screen avatars and
  // idle photo blobs are safe to release on both `eco` and `bg-idle`.
  if (nextEco && !wasEco) {
    evictAllGlass();
    evictUnreferencedAvatars();
    evictIdlePhotos();
  } else if (!nextEco && wasEco) {
    refreshAllGlass();
  } else if (nextBgIdle && !wasBgIdle) {
    evictUnreferencedAvatars();
    evictIdlePhotos();
  }
}

/** Initializes global eco listeners. */
export function initPerfEco(): () => void {
  let disposed = false;
  const unlisteners: Array<() => void> = [];
  // Async startup snapshots may arrive after newer native events or user input.
  let motionRevision = 0;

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
      motionRevision += 1;
      update(Boolean(event.payload));
      applyEcoState();
    });

    if (disposed) {
      unlisten();
    } else {
      unlisteners.push(unlisten);
    }
  }

  const healOnInteraction = (event?: Event) => {
    if (disposed || typeof document === "undefined") return;
    const isInputEvent = Boolean(event && event.type !== "focus");
    const canHeal =
      document.visibilityState === "visible" ||
      document.hasFocus?.() ||
      isInputEvent;
    if (!canHeal) return;
    motionRevision += 1;
    if (!rustBgIdle && !rustMinimized && !currentEco && !currentBgIdle) return;
    markPageVisible();
    rustBgIdle = false;
    rustMinimized = false;
    applyEcoState();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("focus", healOnInteraction, { passive: true });
    window.addEventListener("pointerdown", healOnInteraction, { passive: true, capture: true });
    window.addEventListener("keydown", healOnInteraction, { passive: true, capture: true });
    window.addEventListener("wheel", healOnInteraction, { passive: true, capture: true });
    window.addEventListener("pointermove", healOnInteraction, { passive: true, capture: true });
    unlisteners.push(() => {
      window.removeEventListener("focus", healOnInteraction);
      window.removeEventListener("pointerdown", healOnInteraction, true);
      window.removeEventListener("keydown", healOnInteraction, true);
      window.removeEventListener("wheel", healOnInteraction, true);
      window.removeEventListener("pointermove", healOnInteraction, true);
    });
  }

  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    const ecoRegistration = register("project_alpha:eco", (value) => {
      rustMinimized = value;
    }).catch(() => {
      // Running without event capability; visibilitychange still governs eco.
    });
    const bgIdleRegistration = register("project_alpha:bg-idle", (value) => {
      rustBgIdle = value;
    }).catch(() => {
      // Running without event capability; visibilitychange still governs eco.
    });
    void Promise.all([ecoRegistration, bgIdleRegistration])
      .then(async () => {
        const { invoke } = await import("@tauri-apps/api/core");
        const snapshotRevision = motionRevision;
        const state = await invoke<{
          minimized: boolean;
          visible: boolean;
          focused: boolean;
          bgIdle: boolean;
        }>("window_motion_state");
        return { snapshotRevision, state };
      })
      .then(({ snapshotRevision, state }) => {
        if (disposed || snapshotRevision !== motionRevision || !state) return;
        rustMinimized = Boolean(state.minimized);
        rustBgIdle = Boolean(state.bgIdle && !state.focused);
        if (state.visible) markPageVisible();
        applyEcoState();
      })
      .catch(() => {
        // Older mocks/environments may not register window_motion_state.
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
