// Export the same source geometry used by Icon.svelte for optical review.
// Node 22.18+ can load these data-only TypeScript modules without a build step.
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ICON_PATHS, ICON_FILLED_PATHS } from "../src/lib/iconPaths.ts";
import { ALPHA_SMALL_ICONS } from "../src/lib/alphaSmallIconPaths.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const destination = resolve(root, process.argv[2] ?? ".design/alpha-icons/exports");
await mkdir(destination, { recursive: true });
const icons = [];
for (const [name, contour] of Object.entries(ICON_PATHS)) {
  const id = name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);
  const variants = [];
  for (const size of [24, 16]) {
    const compact = size === 16 ? ALPHA_SMALL_ICONS[name] : undefined;
    if (size === 16 && !compact) continue;
    const path = compact?.path ?? contour;
    const detail = compact ? compact.detail : ICON_FILLED_PATHS[name];
    const file = `${id}-${size}.svg`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${size === 16 ? 1.95 : 1.8}" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/>${detail ? `<path d="${detail}" fill="currentColor" stroke="none"/>` : ""}</svg>\n`;
    await writeFile(resolve(destination, file), svg, "utf8");
    variants.push({ size, style: "outline", file,
      use_sizes: size === 16 ? [10, 12, 14, 16] : ALPHA_SMALL_ICONS[name] ? [18, 20, 24, 32, 48] : [10, 12, 14, 16, 18, 20, 24, 32, 48],
      stroke_width_by_use_size: { "10": 2.1, "12": 2.1, "14": 1.95, "16": 1.95, "18": 1.8, "20": 1.8, "24": 1.8, "32": 1.8, "48": 1.8 },
    });
  }
  icons.push({ id, ...(id !== name ? { aliases: [name] } : {}), variants });
}
await writeFile(resolve(destination, "icons.json"), JSON.stringify({ version: 1, icons }, null, 2) + "\n");
console.log(`Exported ${icons.length} icons, ${icons.reduce((n, icon) => n + icon.variants.length, 0)} drawings to ${relative(root, destination)}`);
