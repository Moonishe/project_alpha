import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "vite";

test("production CSS preserves glass and the opt-out in WebView2 and WebKit", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const result = await build({
    root,
    logLevel: "error",
    publicDir: false,
    build: {
      write: false,
      rolldownOptions: { input: fileURLToPath(new URL("../src/app.css", import.meta.url)) },
    },
  });
  const css = [result].flat().flatMap((r) => r.output)
    .filter((out) => out.type === "asset" && out.fileName.endsWith(".css"))
    .map((out) => out.source).join("\n");
  // A bare "backdrop-filter" substring also matches the WebKit-only form.
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
  for (const [selector, value] of [
    [".glass-panel:where(:not(.glass-panel-static))", "var(--glass-panel-blur,var(--glass-blur))"],
    [".glass-surface", "var(--glass-blur)"],
    ["[data-eco=true] .glass-panel", "none!important"],
    ["[data-hq=false] .glass-surface", "none!important"],
  ]) {
    const declarations = rules
      .filter(([, selectors]) => selectors.replace(/["']/g, "").split(/,\s*/).includes(selector))
      .flatMap(([, , body]) => body.replace(/\s/g, "").split(";"));
    for (const prop of ["backdrop-filter", "-webkit-backdrop-filter"]) {
      assert.ok(declarations.includes(prop + ":" + value), selector + " missing " + prop + ": " + value);
    }
  }
});
