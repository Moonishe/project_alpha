import "./lib/bootstrapStorage";

import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";
import { applyTheme, initSystemIconTheme, savedTheme } from "./lib/theme";
import { applyTextSize, applyVisualSettings } from "./lib/settings.svelte";

function perfMark(name: string): void {
  if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(name);
  } catch {
    // Ignore unsupported performance APIs in restricted environments.
  }
}

function perfMeasure(name: string, startMark: string, endMark: string): void {
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  try {
    performance.measure(name, startMark, endMark);
  } catch {
    // Ignore missing marks.
  }
}

perfMark("app:theme:start");
applyTheme(savedTheme());
applyTextSize();
applyVisualSettings();

const target = document.getElementById("app");
if (!target) throw new Error("#app element is missing from index.html");

function mountApp() {
  perfMark("app:mount:start");
  perfMark("app:state");
  const app = mount(App, { target: target! });
  perfMark("app:mount:end");
  perfMeasure("app:mount", "app:mount:start", "app:mount:end");
  return app;
}

// Preload Main.svelte in parallel with system icon theme resolution so the
// heavy chat shell chunk is already warming while App resolves initial state.
perfMark("app:main-import:start");
const mainImport = Promise.resolve()
  .then(() => import("./views/Main.svelte"))
  .catch(() => undefined)
  .finally(() => {
    perfMark("app:main-import:end");
    perfMeasure("app:main-import", "app:main-import:start", "app:main-import:end");
  });

// Wait up to 80 ms for the system icon theme to avoid flashing the wrong artwork.
const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
if (inTauri) {
  let bootFrozen = false;
  const themeReady = Promise.race([
    initSystemIconTheme({ shouldApply: () => !bootFrozen }),
    new Promise<void>((resolve) => setTimeout(resolve, 80)),
  ]).finally(() => {
    bootFrozen = true;
    perfMark("app:theme:end");
    perfMeasure("app:theme", "app:theme:start", "app:theme:end");
    mountApp();
  });
  void Promise.all([themeReady, mainImport]);
} else {
  const themeReady = Promise.resolve(initSystemIconTheme()).finally(() => {
    perfMark("app:theme:end");
    perfMeasure("app:theme", "app:theme:start", "app:theme:end");
  });
  void Promise.all([themeReady, mainImport]);
  mountApp();
}
