/**
 * Performance & Eco coordinator for Liquid Glass and springs.
 *
 * Watches page visibility and optional Tauri `kyus:eco` minimization events,
 * evicting SVG filters and stopping rAF spring loops whenever hidden/minimized.
 */

import { pageVisible } from "../viewport.svelte";
import { evictUnreferencedAvatars } from "../ipc";
import { evictAllGlass, refreshAllGlass } from "./optics";
import { pauseAllSprings } from "./spring";

let rustMinimized = false;
let currentEco = false;

function applyEcoState(): void {
  if (typeof document === "undefined") return;
  const nextEco = !pageVisible() || rustMinimized;
  const wasEco = currentEco;
  currentEco = nextEco;
  document.documentElement.dataset.eco = nextEco ? "true" : "false";
  if (nextEco) {
    evictAllGlass();
    pauseAllSprings();
    evictUnreferencedAvatars();
  } else if (wasEco) {
    refreshAllGlass();
  }
}

/** Initializes global eco listeners. */
export function initPerfEco(): () => void {
  let disposed = false;
  let unlistenTauri: (() => void) | null = null;

  applyEcoState();

  const stopEffect = $effect.root(() => {
    $effect(() => {
      pageVisible();
      applyEcoState();
    });
  });

  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<boolean>("kyus:eco", (event) => {
          if (disposed) return;
          rustMinimized = Boolean(event.payload);
          applyEcoState();
        }),
      )
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlistenTauri = unlisten;
        }
      })
      .catch(() => {
        // Running without event capability; visibilitychange still governs eco.
      });
  }

  return () => {
    disposed = true;
    stopEffect();
    rustMinimized = false;
    currentEco = false;
    unlistenTauri?.();
    unlistenTauri = null;
  };
}
