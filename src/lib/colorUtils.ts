/**
 * Exact HSV <-> HEX conversion and canonical HEX parser for GlassColorPicker.
 * Preserves hue across achromatic S=0 / V=0 transitions and keeps h=360 during drags.
 */

export interface HsvColor {
  h: number; // [0, 360]
  s: number; // [0, 1]
  v: number; // [0, 1]
}

export function normalizeHex(raw: string): string | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw.trim());
  if (!match) return null;
  let hex = match[1];
  if (hex.length === 3) {
    hex = `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return `#${hex.toUpperCase()}`;
}

export function hexToRgb01(hex: string): readonly [number, number, number] {
  const norm = normalizeHex(hex) ?? "#9BC8FF";
  const n = Number.parseInt(norm.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function hexToHsv(hex: string, fallbackHue = 210): HsvColor {
  const [r, g, b] = hexToRgb01(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const v = max;
  const s = max === 0 ? 0 : d / max;

  let h = fallbackHue;
  if (d > 1e-6) {
    if (max === r) {
      h = 60 * (((g - b) / d) % 6);
    } else if (max === g) {
      h = 60 * ((b - r) / d + 2);
    } else {
      h = 60 * ((r - g) / d + 4);
    }
    h = ((h % 360) + 360) % 360;
  }
  return { h, s, v };
}

export function hsvToHex({ h, s, v }: HsvColor): string {
  const safeH = Number.isFinite(h) ? h : 0;
  const safeS = Number.isFinite(s) ? s : 0;
  const safeV = Number.isFinite(v) ? v : 0;
  const H = ((safeH % 360) + 360) % 360;
  const S = Math.min(1, Math.max(0, safeS));
  const V = Math.min(1, Math.max(0, safeV));
  const C = V * S;
  const X = C * (1 - Math.abs(((H / 60) % 2) - 1));
  const m = V - C;

  const sector = Math.floor(H / 60) % 6;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (sector === 0) [r1, g1, b1] = [C, X, 0];
  else if (sector === 1) [r1, g1, b1] = [X, C, 0];
  else if (sector === 2) [r1, g1, b1] = [0, C, X];
  else if (sector === 3) [r1, g1, b1] = [0, X, C];
  else if (sector === 4) [r1, g1, b1] = [X, 0, C];
  else [r1, g1, b1] = [C, 0, X];

  const toHex = (c: number) =>
    Math.min(255, Math.max(0, Math.round((c + m) * 255)))
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();

  return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`;
}
