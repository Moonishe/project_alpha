import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Project-relative path of the ONLY asset this plugin transforms. */
const ASSET_RELPATH = "src/lib/assets/adguard_url_tracking.txt";

/**
 * Drop AdGuard `!` comment lines and blank lines from the bundled tracking
 * filter, keeping the `! TimeUpdated:` header that parseTimeUpdated() reads
 * (it drives trackingFilterDate() and the settings UI). Rule lines are kept
 * byte-for-byte — only whole lines are removed — so the parsed rule set, and
 * therefore link-cleaning behaviour, is unchanged. Line endings normalise to
 * "\n"; parseFilter() splits on /\r\n|\n|\r/ so this is behaviour-neutral.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripFilterComments(text) {
  /** @type {string[]} */
  const kept = [];
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (line.trim() === "") continue;
    if (line.trim().startsWith("!")) {
      // The TimeUpdated header is the one significant `!` line; keep it
      // verbatim. Anchoring the regex at the trimmed start makes leading
      // whitespace before the header harmless.
      if (/^!\s*TimeUpdated:/.test(line.trim())) kept.push(line);
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

/**
 * Vite plugin serving the comment-stripped filter for the `?raw` import of the
 * bundled AdGuard list. `enforce: "pre"` makes its load hook win over
 * vite:asset's own ?raw handler, in both `vite build` and vitest (each config
 * wires the plugin in). Only the one asset path above is targeted; every other
 * `?raw` import (e.g. Main.svelte?raw in tests) passes through untouched.
 *
 * The full ~184 KB raw text (with ~1300 comments) never reaches the runtime or
 * the bundle — only the ~107 KB stripped list does. The static import stays
 * synchronous so getTrackingCleaner()/cleanUrlForOpen() keep their contract.
 */
export function adguardFilterPlugin() {
  let root = process.cwd();
  return {
    name: "project_alpha:adguard-filter-strip-comments",
    enforce: "pre",
    /** @param {import("vite").ResolvedConfig} config */
    configResolved(config) {
      root = config.root;
    },
    /** @param {string} id */
    load(id) {
      const q = id.indexOf("?");
      if (q < 0) return null;
      if (!/(^|&)raw(&|$)/.test(id.slice(q + 1))) return null;
      const file = id.slice(0, q).replace(/\\/g, "/");
      if (!file.endsWith("/" + ASSET_RELPATH)) return null;
      // Always read the known project-relative asset, regardless of whether
      // the resolved id is absolute or root-relative.
      const abs = resolve(root, ASSET_RELPATH);
      this.addWatchFile(abs);
      const stripped = stripFilterComments(readFileSync(abs, "utf-8"));
      return {
        code: `export default ${JSON.stringify(stripped)}`,
        map: { mappings: "" },
        moduleType: "js",
      };
    },
  };
}
