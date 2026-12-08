import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { cleanup, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import Icon, { ICON_PATHS } from "../Icon.svelte";
import { ICON_PACK_OPTIONS, ICON_PACKS, PACK_ICONS, packIconUrl } from "../iconPacks";
import { settings } from "../settings.svelte";
import { HELLAS_FILLED_PATHS, HELLAS_ICON_PATHS, HELLAS_MOTION_PARTS, HELLAS_SMALL_ICONS } from "../hellasIconPaths";
import { HELLAS_ICON_MOTION } from "../hellasIconMotion";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const HERE = dirname(fileURLToPath(import.meta.url));

function pngAlphaBoundingBox(bytes: Buffer): {
  imgWidth: number;
  imgHeight: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  width: number;
  height: number;
} {
  let offset = PNG_MAGIC.length;
  let imgWidth = 0;
  let imgHeight = 0;
  let colorType = 0;
  let bitDepth = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const chunkType = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkData = bytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (chunkType === "IHDR") {
      imgWidth = chunkData.readUInt32BE(0);
      imgHeight = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
    } else if (chunkType === "IDAT") {
      idatChunks.push(chunkData);
    } else if (chunkType === "IEND") {
      break;
    }
  }

  expect(bitDepth).toBe(8);
  expect(colorType).toBe(6);

  const raw = inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = imgWidth * bpp;
  let prev = new Uint8Array(stride);
  let minX = imgWidth;
  let minY = imgHeight;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < imgHeight; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const row = new Uint8Array(raw.subarray(rowStart + 1, rowStart + 1 + stride));

    for (let i = 0; i < stride; i += 1) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      if (filter === 1) row[i] = (row[i] + a) & 0xff;
      else if (filter === 2) row[i] = (row[i] + b) & 0xff;
      else if (filter === 3) row[i] = (row[i] + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        row[i] = (row[i] + pr) & 0xff;
      }
    }
    prev = row;

    for (let x = 0; x < imgWidth; x += 1) {
      if (row[x * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  return {
    imgWidth,
    imgHeight,
    x0: minX,
    y0: minY,
    x1: maxX + 1,
    y1: maxY + 1,
    width: maxX >= minX ? maxX - minX + 1 : 0,
    height: maxY >= minY ? maxY - minY + 1 : 0,
  };
}

describe("iconPacks", () => {
  afterEach(() => {
    cleanup();
    settings.iconPack = "default";
  });

  it("exposes all expected icon pack ids and options", () => {
    expect(ICON_PACKS).toEqual(["default", "nothing", "upixel", "hellas"]);
    expect(ICON_PACK_OPTIONS.map((opt) => opt.id)).toEqual([...ICON_PACKS]);
  });

  it("keeps a single glyph for the same action and reserves distinct shapes for notification and media states", () => {
    expect(ICON_PATHS).not.toHaveProperty("info-circle");
    expect(ICON_PATHS).not.toHaveProperty("save");
    expect(ICON_PATHS.puzzle).toBeTruthy();
    expect(ICON_PATHS.refresh).not.toBe(ICON_PATHS.rotate);
    expect(ICON_PATHS["chat-muted"]).not.toBe(ICON_PATHS["bell-off"]);
  });

  it("returns null for the default pack and for icons missing from a pack", () => {
    expect(packIconUrl("default", "settings")).toBeNull();
    expect(packIconUrl("nothing", "nonexistent-icon")).toBeNull();
    expect(packIconUrl("upixel", "nonexistent-icon")).toBeNull();
  });

  it("returns /icons/<pack>/<name>.png for supported pack icons", () => {
    expect(packIconUrl("nothing", "settings")).toBe("/icons/nothing/settings.png");
    expect(packIconUrl("upixel", "settings")).toBe("/icons/upixel/settings.png");
  });

  it.each(["nothing", "upixel"] as const)(
    "every key in PACK_ICONS.%s exists on disk as a valid non-empty PNG",
    (pack) => {
      const packDir = resolve(HERE, "../../../public/icons", pack);
      const filesOnDisk = readdirSync(packDir)
        .filter((file) => file.endsWith(".png"))
        .map((file) => file.slice(0, -4))
        .sort();

      expect([...PACK_ICONS[pack]].sort()).toEqual(filesOnDisk);

      for (const name of PACK_ICONS[pack]) {
        const filePath = resolve(packDir, `${name}.png`);
        expect(existsSync(filePath)).toBe(true);
        const bytes = readFileSync(filePath);
        expect(bytes.length).toBeGreaterThan(PNG_MAGIC.length);
        expect([...bytes.subarray(0, PNG_MAGIC.length)]).toEqual(PNG_MAGIC);

        const bbox = pngAlphaBoundingBox(bytes);
        expect(bbox.width).toBeGreaterThan(0);
        expect(bbox.height).toBeGreaterThan(0);
        expect(Math.abs((bbox.x0 + bbox.x1) / (2 * bbox.imgWidth) - 0.5)).toBeLessThanOrEqual(0.05);
        expect(Math.abs((bbox.y0 + bbox.y1) / (2 * bbox.imgHeight) - 0.5)).toBeLessThanOrEqual(0.05);
      }
    },
  );

  it("renders SVG under the default pack and a mask under nothing and upixel", () => {
    settings.iconPack = "default";
    const defaultView = render(Icon, { props: { name: "settings" } });
    expect(defaultView.container.querySelector("svg.ox-icon")).not.toBeNull();
    expect(defaultView.container.querySelector(".ox-icon-pack")).toBeNull();
    defaultView.unmount();

    settings.iconPack = "nothing";
    const nothingView = render(Icon, { props: { name: "settings" } });
    const nothingSpan = nothingView.container.querySelector<HTMLElement>("span.ox-icon.ox-icon-pack");
    expect(nothingSpan).not.toBeNull();
    expect(nothingSpan?.style.getPropertyValue("--ox-icon-url")).toContain("/icons/nothing/settings.png");
    nothingView.unmount();

    settings.iconPack = "upixel";
    const upixelView = render(Icon, { props: { name: "settings" } });
    const upixelSpan = upixelView.container.querySelector<HTMLElement>("span.ox-icon.ox-icon-pack");
    expect(upixelSpan).not.toBeNull();
    expect(upixelSpan?.style.getPropertyValue("--ox-icon-url")).toContain("/icons/upixel/settings.png");
    upixelView.unmount();
  });

  it("uses the Hellas drawing at small sizes and switches an existing icon with its pack", async () => {
    const view = render(Icon, { props: { name: "theme-day", size: 12, pack: "default" } });
    const ordinary = view.container.querySelector("path")?.getAttribute("d");

    await view.rerender({ pack: "hellas" });
    const greek = view.container.querySelector('svg[data-icon-pack="hellas"]');
    expect(greek?.getAttribute("width")).toBe("12");
    expect(greek?.querySelector("path")?.getAttribute("d")).toBeTruthy();
    expect(greek?.querySelector("path")?.getAttribute("d")).not.toBe(ordinary);
    expect(view.container.querySelector(".ox-icon-pack")).toBeNull();
  });

  it("defines unique vector artwork for every Hellas action", () => {
    expect(Object.keys(HELLAS_ICON_PATHS)).toEqual(Object.keys(ICON_PATHS));
    const artwork = Object.entries(HELLAS_ICON_PATHS).map(([name, path]) =>
      path + (HELLAS_FILLED_PATHS[name as keyof typeof HELLAS_ICON_PATHS] ?? ""),
    );
    expect(new Set(artwork).size).toBe(artwork.length);
    expect(Object.keys(HELLAS_ICON_MOTION)).toEqual(Object.keys(ICON_PATHS));
    expect(new Set(Object.values(HELLAS_ICON_MOTION)).size).toBe(artwork.length);
  });

  it("uses the same artwork with static and separately animated parts", async () => {
    const view = render(Icon, { props: { name: "music", pack: "hellas", animate: false } });
    expect(view.container.querySelector("path")?.getAttribute("d")).toBe(HELLAS_ICON_PATHS.music);
    expect(view.container.querySelector(".hellas-part")).toBeNull();

    await view.rerender({ animate: true });
    const parts = [...view.container.querySelectorAll("g path")];
    expect(parts.map((path) => path.getAttribute("d")).join("")).toBe(HELLAS_ICON_PATHS.music);
    expect(parts[1].getAttribute("data-motion")).toBe("strings");
    expect(parts[1].getAttribute("d")).toBe(HELLAS_MOTION_PARTS.music?.part);
  });

  it("renders compact artwork and restarts motion only when the glyph changes", async () => {
    const view = render(Icon, { props: { name: "reaction-unread", size: 12, pack: "hellas" } });
    const compact = HELLAS_SMALL_ICONS["reaction-unread"]!;
    const glyph = view.container.querySelector("g.hellas-motion");
    expect(glyph?.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(glyph?.querySelector("path")?.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(glyph?.querySelector("path")?.getAttribute("d")).toBe(compact.path);
    expect(glyph?.querySelector('path[fill="currentColor"]')?.getAttribute("d")).toBe(compact.detail);

    await view.rerender({ size: 20 });
    expect(view.container.querySelector("g.hellas-motion")).toBe(glyph);
    expect(glyph?.querySelector("path")?.getAttribute("d")).toBe(HELLAS_ICON_PATHS["reaction-unread"]);

    await view.rerender({ name: "folder-open" });
    expect(view.container.querySelector("g.hellas-motion")).not.toBe(glyph);
    expect(view.container.querySelector("path")?.getAttribute("d")).toBe(HELLAS_ICON_PATHS["folder-open"]);
  });

  it.each(["nothing", "upixel"] as const)("uses the %s style for every interface glyph", (pack) => {
    expect([...PACK_ICONS[pack]].sort()).toEqual(Object.keys(ICON_PATHS).sort());

    const view = render(Icon, { props: { name: "ghost", pack } });
    const mask = view.container.querySelector<HTMLElement>(".ox-icon-pack");
    expect(mask?.style.getPropertyValue("--ox-icon-url")).toContain(`/icons/${pack}/ghost.png`);
  });

  it("keeps the geometric menu mark horizontal", () => {
    for (const name of ["phone", "gift", "clock", "file", "broadcast", "at", "back"] as const) {
      expect(PACK_ICONS.nothing.has(name)).toBe(true);
      expect(PACK_ICONS.upixel.has(name)).toBe(true);
    }
    expect(PACK_ICONS.nothing.has("play")).toBe(true);
    expect(PACK_ICONS.nothing.has("pip")).toBe(true);

    const menuPath = resolve(HERE, "../../../public/icons/nothing/menu.png");
    const bbox = pngAlphaBoundingBox(readFileSync(menuPath));
    expect(bbox.width).toBeGreaterThan(0);
    expect(bbox.height).toBeGreaterThan(0);
    expect(bbox.width).toBeGreaterThan(bbox.height * 0.6);
  });

  it("applies ox-tone-accent and ox-tone-solid classes in both vector and pack modes", () => {
    for (const pack of ["default", "nothing", "upixel"] as const) {
      settings.iconPack = pack;

      const accentView = render(Icon, { props: { name: "settings", tone: "accent" } });
      const accentEl = accentView.container.querySelector(".ox-icon");
      expect(accentEl?.classList.contains("ox-tone-accent")).toBe(true);
      accentView.unmount();

      const solidView = render(Icon, { props: { name: "settings", tone: "solid" } });
      const solidEl = solidView.container.querySelector(".ox-icon");
      expect(solidEl?.classList.contains("ox-tone-solid")).toBe(true);
      solidView.unmount();
    }
  });

  it("articulates 27 Hellas signature icons losslessly with exact relative-m pen anchors and 3-layer SVG", async () => {
    const entries = Object.entries(HELLAS_MOTION_PARTS) as [keyof typeof HELLAS_ICON_PATHS, NonNullable<(typeof HELLAS_MOTION_PARTS)[keyof typeof HELLAS_ICON_PATHS]>][];
    expect(entries.length).toBe(27);

    const expectedAnchors: Partial<Record<keyof typeof HELLAS_ICON_PATHS, string>> = {
      bell: "M6 15.25",
      clock: "M20 20",
      delete: "M15.5 7",
      gift: "M4 9",
      "voice-wave": "M4.25 13.5",
      volume: "M3.5 9.75",
      eye: "M3.25 12",
      shield: "M12 3.5",
      heart: "M12 20",
      edit: "M4.5 19.75",
      copy: "M15 16.25",
    };

    const families = new Set<string>();
    for (const [name, spec] of entries) {
      expect(spec.body + spec.part).toBe(HELLAS_ICON_PATHS[name]);
      expect(spec.origin).toMatch(/^\d+(?:\.\d+)?px \d+(?:\.\d+)?px$/);
      families.add(spec.motion);
      if (spec.part.startsWith("m")) {
        expect(expectedAnchors[name]).toBeDefined();
        expect(spec.partD).toBe(`${expectedAnchors[name]}${spec.part}`);
      }
    }
    expect(families.size).toBe(12);

    // Every Hellas icon exposes interactive hover/press/selected/part/detail CSS tokens.
    for (const css of Object.values(HELLAS_ICON_MOTION)) {
      expect(css).toContain("--glyph-hover:");
      expect(css).toContain("--glyph-press:");
      expect(css).toContain("--glyph-selected:");
      expect(css).toContain("--part-hover:");
      expect(css).toContain("--detail-hover:");
    }

    // 3-layer decoupled SVG preserves entrance group across size updates and uses anchored partD on relative-m icons.
    const view = render(Icon, { props: { name: "clock", pack: "hellas", size: 18 } });
    const interactive = view.container.querySelector("g.hellas-interactive");
    const motion = view.container.querySelector("g.hellas-motion");
    const partWrap = view.container.querySelector("g.hellas-part-interactive");
    const partPath = view.container.querySelector("path.hellas-part");
    expect(interactive).not.toBeNull();
    expect(motion).not.toBeNull();
    expect(partWrap).not.toBeNull();
    expect(partPath?.getAttribute("data-motion")).toBe("gear");
    expect(partPath?.getAttribute("d")).toBe(HELLAS_MOTION_PARTS.clock?.partD);

    await view.rerender({ size: 22 });
    expect(view.container.querySelector("g.hellas-motion")).toBe(motion);

    // filled={true} retains the combined contour so SVG winding-rule fills stay intact.
    await view.rerender({ filled: true });
    expect(view.container.querySelector(".hellas-part")).toBeNull();
    expect(view.container.querySelector("path")?.getAttribute("d")).toBe(HELLAS_ICON_PATHS.clock);
  });
});
