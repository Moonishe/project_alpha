import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { adguardFilterPlugin } from "./vite-plugin-adguard-filter.js";
// @ts-expect-error type error without @types/node package
import process from "node:process";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [adguardFilterPlugin(), svelte()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "es2022",
    // Keep standard filters for WebView2 and prefixed filters for older WebKit.
    cssTarget: ["chrome105", "safari16"],
    sourcemap: false,
    // Main intentionally contains the always-visible shell and stays around
    // 517 kB after minification. Keep the warning useful for actual regressions
    // while avoiding a false positive for this measured, intentional baseline.
    chunkSizeWarningLimit: 520,
  },
}));
