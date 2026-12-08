import "./lib/bootstrapStorage";

import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";
import { applyTheme, initSystemIconTheme, savedTheme } from "./lib/theme";
import { initSystemLocale } from "./lib/welcomeGreeting";
import { applyTextSize, applyVisualSettings } from "./lib/settings.svelte";

applyTheme(savedTheme());
applyTextSize();
applyVisualSettings();

const target = document.getElementById("app");
if (!target) throw new Error("#app element is missing from index.html");

function mountApp() {
  return mount(App, { target: target! });
}

// On Tauri Windows, await OS `AppsUseLightTheme` and preferred UI language (typically ~1–3 ms,
// capped at 80 ms) before mounting so frame 1 paints the right light/dark artwork and has the
// authoritative Windows display language ready. Icon theme freezes once the boot window closes;
// locale updates remain safe until `WelcomeIntro` locks its snapshot prior to the morph phase.
const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
if (inTauri) {
  let bootFrozen = false;
  void Promise.race([
    Promise.all([
      initSystemIconTheme({ shouldApply: () => !bootFrozen }),
      initSystemLocale(),
    ]),
    new Promise<void>((resolve) => setTimeout(resolve, 80)),
  ]).finally(() => {
    bootFrozen = true;
    mountApp();
  });
} else {
  void initSystemIconTheme();
  void initSystemLocale();
  mountApp();
}
