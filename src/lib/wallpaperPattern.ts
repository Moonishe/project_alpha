import { customWallpaperBackground } from "./wallpaperUpload";

/** Built-in tiles plus an optional sanitized local image. */
export const WALLPAPER_PATTERNS = ["none", "doodles", "stars", "geometry", "waves", "dots", "custom"] as const;
export type WallpaperPattern = (typeof WALLPAPER_PATTERNS)[number];
export type WallpaperTheme = "dark" | "light";

export const WALLPAPER_OPTIONS: readonly { id: WallpaperPattern; label: string }[] = [
  { id: "none", label: "Без узора" },
  { id: "doodles", label: "Зарисовки" },
  { id: "stars", label: "Звёзды" },
  { id: "geometry", label: "Геометрия" },
  { id: "waves", label: "Волны" },
  { id: "dots", label: "Точки" },
];

export const WALLPAPER_MIN_OPACITY = 0.04;
export const WALLPAPER_MAX_OPACITY = 0.28;
export const WALLPAPER_DEFAULT_OPACITY = 0.16;

// Neutral, theme-specific ink keeps the pattern behind message content even at
// full strength. Contrast against the pinned theme surfaces is checked in tests.
export const WALLPAPER_INK = { dark: "#607590", light: "#b2c0d3" } as const;

const TILES: Record<Exclude<WallpaperPattern, "none" | "custom">, string> = {
  doodles: "<path d='M18 22h22a6 6 0 0 1 6 6v10a6 6 0 0 1-6 6H28l-7 6v-6h-3a6 6 0 0 1-6-6V28a6 6 0 0 1 6-6z'/><circle cx='120' cy='30' r='9'/><circle cx='133' cy='19' r='3.5'/><path d='M78 70v12M72 76h12M150 92l4 9 9 4-9 4-4 9-4-9-9-4 9-4zM30 112c8-8 20-8 28 0M36 120c5-4 11-4 16 0'/><circle cx='44' cy='127' r='1.5'/><path d='M102 132h30a5 5 0 0 1 5 5v8a5 5 0 0 1-5 5h-6l-6 5v-5h-18a5 5 0 0 1-5-5v-8a5 5 0 0 1 5-5zM10 168l8-8M14 172l8-8'/><circle cx='160' cy='160' r='5'/><circle cx='88' cy='12' r='2'/>",
  stars: "<path d='m30 18 4 10 11 4-11 4-4 10-4-10-11-4 11-4zm91 64 5 13 14 5-14 5-5 13-5-13-14-5 14-5zM74 137v12m-6-6h12M146 25v8m-4-4h8'/><circle cx='81' cy='55' r='2'/><circle cx='30' cy='110' r='1.5'/><circle cx='164' cy='156' r='2'/>",
  geometry: "<path d='m24 18 18 10v21L24 59 6 49V28zm93 62 18 31H99zm-59 53 15 15-15 15-15-15z'/><circle cx='130' cy='28' r='13'/><path d='M162 144h12v12h-12zM59 80h12m-6-6v12'/>",
  waves: "<path d='M-30 32q30-22 60 0t60 0 60 0 60 0M-30 42q30-22 60 0t60 0 60 0 60 0M-30 112q30-22 60 0t60 0 60 0 60 0M-30 122q30-22 60 0t60 0 60 0 60 0'/>",
  dots: "<g fill='currentColor' stroke='none'><circle cx='30' cy='30' r='2'/><circle cx='90' cy='30' r='2'/><circle cx='150' cy='30' r='2'/><circle cx='60' cy='90' r='2'/><circle cx='120' cy='90' r='2'/><circle cx='0' cy='90' r='2'/><circle cx='180' cy='90' r='2'/><circle cx='30' cy='150' r='2'/><circle cx='90' cy='150' r='2'/><circle cx='150' cy='150' r='2'/></g>",
};

export function normalizeWallpaperPattern(value: unknown): WallpaperPattern {
  return typeof value === "string" && (WALLPAPER_PATTERNS as readonly string[]).includes(value)
    ? value as WallpaperPattern
    : "doodles";
}

export function normalizeWallpaperOpacity(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(Math.min(WALLPAPER_MAX_OPACITY, Math.max(WALLPAPER_MIN_OPACITY, value)) * 100) / 100
    : WALLPAPER_DEFAULT_OPACITY;
}

/** One small repeating image in the existing --chat-bg layer, with no animation. */
export function wallpaperBackground(pattern: unknown, opacity: unknown, theme: WallpaperTheme, custom?: unknown): string {
  const id = normalizeWallpaperPattern(pattern);
  if (id === "none") return "none";
  const ink = WALLPAPER_INK[theme];
  if (id === "custom") {
    return customWallpaperBackground(custom, ink, normalizeWallpaperOpacity(opacity));
  }
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='180' height='180' viewBox='0 0 180 180' fill='none' stroke='${ink}' color='${ink}' opacity='${normalizeWallpaperOpacity(opacity)}' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'>${TILES[id]}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
