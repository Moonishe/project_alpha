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
 * Only the bundled filter is transformed. Tests can still read the exact
 * stripped rules with ?raw. The app reads the header without expanding the
 * repeated option name until a synchronous lookup or update needs the rules.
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
      const file = id.slice(0, q).replace(/\\/g, "/");
      if (!file.endsWith("/" + ASSET_RELPATH)) return null;
      const query = new URLSearchParams(id.slice(q + 1));
      if (!query.has("raw") && !query.has("rules")) return null;
      // Always read the known project-relative asset, regardless of whether
      // the resolved id is absolute or root-relative.
      const abs = resolve(root, ASSET_RELPATH);
      this.addWatchFile(abs);
      const stripped = stripFilterComments(readFileSync(abs, "utf-8"));
      let value = JSON.stringify(stripped);
      if (query.has("rules")) {
        // Fall back to literal text if a future list uses the marker itself.
        const header = stripped.match(/^[ \t]*!\s*TimeUpdated:.*$/m)?.[0] ?? "";
        if (!stripped.includes("\t")) {
          value = JSON.stringify(stripped.replaceAll("$removeparam=", "\t")) + '.replaceAll("\\t", "$removeparam=")';
        }
        value = `{ header: ${JSON.stringify(header)}, text: () => ${value} }`;
      }
      return {
        code: `export default ${value}`,
        map: { mappings: "" },
        moduleType: "js",
      };
    },
  };
}
