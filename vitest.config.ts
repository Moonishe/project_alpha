import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";
import { adguardFilterPlugin } from "./vite-plugin-adguard-filter.js";

// Two projects keep the existing pure-logic tests on the fast node
// environment while Svelte component tests get a DOM. DOM tests opt in by
// the `.dom.test.ts` suffix (and are the only files that load the setup).
export default defineConfig({
  plugins: [adguardFilterPlugin(), svelte()],
  // Tests run through Vite's SSR transform; Svelte ships its DOM runtime
  // behind the `browser` condition only.
  resolve: {
    conditions: ["browser"],
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "logic",
          environment: "node",
          include: ["src/**/*.test.ts"],
          exclude: ["src/**/*.dom.test.ts", "**/node_modules/**"],
          setupFiles: ["src/lib/test-setup/logicSetup.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "dom",
          environment: "happy-dom",
          testTimeout: 15000,
          include: ["src/**/*.dom.test.ts"],
          setupFiles: ["src/lib/test-setup/setup.ts"],
        },
      },
    ],
  },
});