import { ICON_PATHS } from "./iconPaths";

export const ICON_PACKS = ["default", "nothing", "upixel", "hellas"] as const;
export type IconPack = (typeof ICON_PACKS)[number];

export const ICON_PACK_OPTIONS: readonly { id: IconPack; label: string; caption: string }[] = [
  { id: "default", label: "Альфа", caption: "Открытый контур и срезанные углы" },
  { id: "nothing", label: "NOTHING", caption: "Геометричный контур" },
  { id: "upixel", label: "UPixel", caption: "Пиксельная сетка" },
  { id: "hellas", label: "Эллада", caption: "Античная чеканка и орнамент" },
];

const maskIcons: ReadonlySet<string> = new Set(Object.keys(ICON_PATHS));
export const PACK_ICONS = { nothing: maskIcons, upixel: maskIcons };

export function packIconUrl(pack: IconPack, name: string): string | null {
  if (pack === "default" || pack === "hellas") return null;
  return PACK_ICONS[pack].has(name) ? `/icons/${pack}/${name}.png` : null;
}
