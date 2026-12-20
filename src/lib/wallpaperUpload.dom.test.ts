import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { customWallpaperSvg, normalizeWallpaperCustom, readWallpaperFile, sanitizeWallpaperSvg, storeWallpaperCustom } from "./wallpaperUpload";
import { wallpaperBackground, WALLPAPER_INK } from "./wallpaperPattern";
import { wallpaperIndexedDbMock } from "./test-setup/wallpaper";

beforeEach(() => {
  objectUrls = [];
  vi.stubGlobal("URL", {
    createObjectURL: (blob: Blob) => { objectUrls.push(blob); return "blob:wallpaper-" + objectUrls.length; },
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const SVG = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'><path d='M2 2L18 18' stroke='#fff' fill='none'/></svg>";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1EAAAAASUVORK5CYII=";
let objectUrls: Blob[] = [];

describe("local wallpaper import", () => {
  it("keeps custom image bytes out of the CSS value by referencing a local blob URL", () => {
    const css = wallpaperBackground("custom", 0.18, "dark", PNG);
    expect(css.length).toBeLessThan(100 * 1024);
    expect(css).not.toContain(PNG);
    expect(decodeURIComponent(css)).toContain("blob:wallpaper-1");
  });

  it("reuses a self-contained image while the opacity slider changes", async () => {
    wallpaperBackground("custom", 0.18, "light", PNG);
    const count = objectUrls.length;
    for (const opacity of [0.04, 0.12, 0.28]) {
      expect(wallpaperBackground("custom", opacity, "light", PNG)).toContain("-webkit-cross-fade(");
    }
    expect(objectUrls).toHaveLength(count);
    const svg = await objectUrls.at(-1)!.text();
    expect(svg).toContain(PNG);
    expect(svg).not.toContain("href='blob:");
  });

  it("rebuilds a static vector subset, removes non-element nodes and follows both themes", async () => {
    const asset = await readWallpaperFile(new File([SVG], "tile.svg", { type: "image/svg+xml" }));
    expect(decodeURIComponent(asset)).toContain('stroke="currentColor"');
    expect(sanitizeWallpaperSvg(SVG.replace("<path", "<!-- harmless comment --><path"))).not.toContain("comment");
    for (const theme of ["dark", "light"] as const) {
      const css = wallpaperBackground("custom", 0.18, theme, asset);
      const svg = await objectUrls.at(-1)!.text();
      expect(svg).toContain(`color='${WALLPAPER_INK[theme]}'`);
      expect(css).toContain("0.82)");
      expect(svg).not.toContain("blob:");
      expect(await objectUrls.at(-1)?.text()).toContain('stroke="' + WALLPAPER_INK[theme] + '"');
    }
  });

  it.each([
    "<script>alert(1)</script>", "<foreignObject><div>text</div></foreignObject>",
    "<image href='https://example.test/a.png'/>", "<use href='#shape'/>",
    "<animate attributeName='x'/>", "<path d='M0 0' onclick='alert(1)'/>",
    "<path d='M0 0' style='fill:url(https://example.test/a)'/>",
    "<path d='M0 0' fill='url(#gradient)'/>",
  ])("rejects executable, remote, styled or animated SVG content: %s", (payload) => {
    const unsafe = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'>${payload}</svg>`;
    expect(() => sanitizeWallpaperSvg(unsafe)).toThrow();
    expect(normalizeWallpaperCustom(`data:image/svg+xml,${encodeURIComponent(unsafe)}`)).toBe("");
  });

  it("rejects DTDs, oversized files, complex vectors and invalid settings imports", async () => {
    expect(() => sanitizeWallpaperSvg(`<!DOCTYPE svg SYSTEM 'https://example.test/a'>${SVG}`)).toThrow();
    expect(() => sanitizeWallpaperSvg(`<svg viewBox='0 0 1 1'>${"<circle r='1'/>".repeat(513)}</svg>`)).toThrow();
    expect(normalizeWallpaperCustom("https://example.test/a.png")).toBe("");
    expect(normalizeWallpaperCustom("data:image/png;base64,bm90LXBuZw==")).toBe("");
    await expect(readWallpaperFile(new File([new Uint8Array(3 * 1024 * 1024 + 1)], "big.png", { type: "image/png" }))).rejects.toThrow("3 МБ");
    await expect(readWallpaperFile(new File([new Uint8Array(4 * 1024 * 1024 + 1)], "big.svg", { type: "image/svg+xml" }))).rejects.toThrow("4 МБ");
  });

  it("accepts a bounded PNG and applies theme ink through its alpha mask", () => {
    expect(normalizeWallpaperCustom(PNG)).toBe(PNG);
    expect(customWallpaperSvg(PNG, WALLPAPER_INK.light, 0.1)).toContain(`feFlood flood-color='${WALLPAPER_INK.light}'`);
    expect(customWallpaperSvg(PNG, WALLPAPER_INK.dark, 0.1)).toContain("in2='SourceAlpha'");
    const bytes = Uint8Array.from(atob(PNG.split(",")[1]), (char) => char.charCodeAt(0));
    new DataView(bytes.buffer).setUint32(16, 16384);
    const huge = "data:image/png;base64," + btoa(String.fromCharCode(...bytes));
    expect(normalizeWallpaperCustom(huge)).toBe("");
  });

  it("reduces PNG uploads to a compact 180px tile before exposing them as data URLs", async () => {
    const drawImage = vi.fn();
    const createBitmap = vi.fn(async () => ({ width: 1024, height: 512, close() {} }));
    vi.stubGlobal("createImageBitmap", createBitmap);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => callback(new Blob([Uint8Array.from(atob(PNG.split(",")[1]), (char) => char.charCodeAt(0))], { type: "image/png" })));

    const tile = await readWallpaperFile(new File([Uint8Array.from(atob(PNG.split(",")[1]), (char) => char.charCodeAt(0))], "tile.png", { type: "image/png" }));

    vi.stubGlobal("indexedDB", wallpaperIndexedDbMock().indexedDB);
    await expect(storeWallpaperCustom(tile)).resolves.toBe(tile);
    expect(createBitmap).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 180, 90);
    expect(tile).toBe(PNG);
  });

  it("caps the stored PNG data URL below four MiB", () => {
    const prefix = "data:image/png;base64,";
    const base64 = PNG.slice(prefix.length).replace(/=+$/, "");
    const atLimit = prefix + base64.padEnd(4 * 1024 * 1024, "A");
    expect(normalizeWallpaperCustom(atLimit) === atLimit).toBe(true);
    expect(normalizeWallpaperCustom(prefix + base64.padEnd(4 * 1024 * 1024 + 4, "A"))).toBe("");
  });

  it("sanitizes invalid ink values and clamps non-finite or out-of-range opacity", () => {
    const injected = customWallpaperSvg(PNG, "red'/><script>alert(1)</script><x a='", 5);
    expect(injected).not.toBeNull();
    expect(injected).not.toContain("<script>");
    expect(injected).toContain("color='#ffffff'");
    expect(injected).toContain("flood-color='#ffffff'");
    expect(injected).toContain("opacity='1'");

    const neg = customWallpaperSvg(PNG, "#12ab34", -0.5);
    expect(neg).toContain("color='#12ab34'");
    expect(neg).toContain("opacity='0'");

    const nan = customWallpaperSvg(PNG, "#12ab34", Number.NaN);
    expect(nan).toContain("opacity='0'");

    const inf = customWallpaperSvg(PNG, "#12ab34", Number.POSITIVE_INFINITY);
    expect(inf).toContain("opacity='0'");
  });
});
