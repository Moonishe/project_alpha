/// <reference types="node" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contrastRatio, themeTokens } from "./test-setup/styleCheck";
import { normalizeWallpaperOpacity, normalizeWallpaperPattern, wallpaperBackground, WALLPAPER_INK, WALLPAPER_PATTERNS } from "./wallpaperPattern";

describe("wallpaper patterns", () => {
  it("fails closed to inert built-ins and bounds persisted opacity", () => {
    expect(normalizeWallpaperPattern("url(https://example.test/a.svg)")).toBe("doodles");
    expect(normalizeWallpaperPattern("none")).toBe("none");
    expect(normalizeWallpaperOpacity(NaN)).toBe(0.16);
    expect(normalizeWallpaperOpacity("0.2")).toBe(0.16);
    expect(normalizeWallpaperOpacity(-1)).toBe(0.04);
    expect(normalizeWallpaperOpacity(1)).toBe(0.28);
    expect(normalizeWallpaperOpacity(0.147)).toBe(0.15);
    expect(wallpaperBackground("none", 0.28, "dark")).toBe("none");
  });

  it("emits a small static tile with theme ink and no remote content", () => {
    for (const theme of ["dark", "light"] as const) {
      for (const pattern of WALLPAPER_PATTERNS.filter((value) => value !== "none" && value !== "custom")) {
        const css = wallpaperBackground(pattern, 0.12, theme);
        expect(css.length).toBeLessThan(2500);
        const svg = decodeURIComponent(css.slice('url("data:image/svg+xml,'.length, -2));
        expect(svg).toContain("viewBox='0 0 180 180'");
        expect(svg).toContain(`stroke='${WALLPAPER_INK[theme]}'`);
        expect(svg).toContain("opacity='0.12'");
        expect(svg).not.toMatch(/<script|<animate|href=|style=|on\w+=/);
      }
    }
  });

  it("keeps primary and secondary theme ink readable through a maximum-strength mark", () => {
    const css = readFileSync(fileURLToPath(new URL("../app.css", import.meta.url)), "utf8");
    const rgb = (hex: string) => [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
    for (const theme of ["dark", "light"] as const) {
      const tokens = themeTokens(css, theme);
      const ink = rgb(WALLPAPER_INK[theme]);
      for (const surface of ["bg", "bg-raised", "bg-input", "bg-hover"]) {
        const base = rgb(tokens.get(surface)!);
        const marked = "#" + base.map((value, i) => Math.round(value * 0.72 + ink[i] * 0.28).toString(16).padStart(2, "0")).join("");
        for (const text of ["text", "text-dim"]) {
          expect(contrastRatio(marked, tokens.get(text)!), `${theme} ${surface} ${text}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});
