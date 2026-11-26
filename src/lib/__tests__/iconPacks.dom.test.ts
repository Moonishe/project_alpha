import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { cleanup, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import Icon from "../Icon.svelte";
import { ICON_PACK_OPTIONS, ICON_PACKS, PACK_ICONS, packIconUrl } from "../iconPacks";
import { settings } from "../settings.svelte";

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
    expect(ICON_PACKS).toEqual(["default", "nothing", "upixel"]);
    expect(ICON_PACK_OPTIONS.map((opt) => opt.id)).toEqual([...ICON_PACKS]);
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

  it("renders SVG under default pack, pack mask span under nothing/upixel, and falls back to SVG when missing", () => {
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

    settings.iconPack = "nothing";
    const fallbackView = render(Icon, { props: { name: "bold" } });
    expect(fallbackView.container.querySelector("svg.ox-icon")).not.toBeNull();
    expect(fallbackView.container.querySelector(".ox-icon-pack")).toBeNull();
    fallbackView.unmount();
  });

  it("includes all newly extracted pack icons and non-vertical nothing/menu.png", () => {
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
});
