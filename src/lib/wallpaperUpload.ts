const SVG_PREFIX = "data:image/svg+xml,";
const PNG_PREFIX = "data:image/png;base64,";
export const WALLPAPER_MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SVG_BYTES = 64 * 1024;
// Accept legacy imports up to the previous file limit, but new tiles are
// reduced before storage and CSS use.
const MAX_PNG_DATA_URL_CHARS = 4 * 1024 * 1024;
const MAX_PNG_FILE_BYTES = 3 * 1024 * 1024;
const MAX_PNG_SIDE = 1024;
const WALLPAPER_TILE_SIDE = 180;
const MAX_STORED_PNG_BYTES = 256 * 1024;
const WALLPAPER_DB_NAME = "project_alpha.wallpaper";
const WALLPAPER_DB_VERSION = 1;
const WALLPAPER_STORE = "assets";
const WALLPAPER_ASSET_KEY = "custom";
let cachedWallpaperAsset = "";
let cachedWallpaperInk = "";
let cachedWallpaperObjectUrl = "";
const SVG_NS = "http://www.w3.org/2000/svg";
const ELEMENTS = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon"]);
const NUMERIC = new Set(["x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "width", "height", "stroke-width", "opacity", "fill-opacity", "stroke-opacity", "stroke-miterlimit"]);
const ENUMS: Record<string, readonly string[]> = { "stroke-linecap": ["butt", "round", "square"], "stroke-linejoin": ["miter", "round", "bevel"], "fill-rule": ["nonzero", "evenodd"], "clip-rule": ["nonzero", "evenodd"] };

/** Rebuild a tiny static vector subset; no CSS, links, images, fonts or animation. */
export function sanitizeWallpaperSvg(source: string): string {
  if (source.length > WALLPAPER_MAX_FILE_BYTES || /<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error("SVG содержит недопустимое содержимое.");
  if (typeof DOMParser === "undefined") throw new Error("Загрузка SVG сейчас недоступна.");
  const doc = new DOMParser().parseFromString(source, "image/svg+xml");
  const root = doc.documentElement;
  if (root?.localName !== "svg" || doc.querySelector("parsererror")) throw new Error("Не удалось прочитать SVG.");
  const nodes = [root, ...Array.from(root.querySelectorAll("*"))];
  if (nodes.length > 512) throw new Error("SVG слишком сложный: максимум 512 фигур.");
  for (const node of nodes) {
    if (!ELEMENTS.has(node.localName) || (node.namespaceURI && node.namespaceURI !== SVG_NS)) throw new Error("SVG должен содержать только простые статичные фигуры.");
    for (const attr of Array.from(node.attributes)) {
      const { name, value } = attr;
      if (name === "xmlns" && value === SVG_NS) continue;
      if (name === "fill" || name === "stroke") {
        if (!/^(?:none|currentColor|#[a-f\d]{3,8}|rgba?\([\d\s.,%]+\))$/i.test(value)) throw new Error("SVG не должен содержать ссылки или стили.");
        node.setAttribute(name, value.toLowerCase() === "none" ? "none" : "currentColor");
      } else if (NUMERIC.has(name)) {
        const number = Number(value);
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(number) || Math.abs(number) > 10000) throw new Error("SVG содержит недопустимый размер.");
        if (name.includes("opacity") && (number < 0 || number > 1)) throw new Error("SVG содержит недопустимую прозрачность.");
      } else if (name === "viewBox") {
        const box = value.trim().split(/[\s,]+/).map(Number);
        if (box.length !== 4 || box.some((v) => !Number.isFinite(v) || Math.abs(v) > 10000) || box[2] <= 0 || box[3] <= 0) throw new Error("Некорректный viewBox SVG.");
      } else if (name === "d" || name === "points") {
        if (value.length > 16000 || !/^[MmZzLlHhVvCcSsQqTtAa\d\s.,+eE-]*$/.test(value)) throw new Error("SVG содержит недопустимый контур.");
      } else if (name === "transform") {
        if (value.length > 1024 || !/^(?:\s*(?:matrix|translate|scale|rotate|skewX|skewY)\([\d\s.,+eE-]+\)\s*)+$/.test(value)) throw new Error("SVG содержит недопустимое преобразование.");
      } else if (!ENUMS[name]?.includes(value)) {
        throw new Error("SVG не должен содержать ссылки, стили, текст или анимацию.");
      }
    }
    for (const child of Array.from(node.childNodes)) if (child.nodeType !== 1) child.remove();
  }
  if (!root.hasAttribute("viewBox")) {
    const width = Number(root.getAttribute("width"));
    const height = Number(root.getAttribute("height"));
    if (width <= 0 || height <= 0) throw new Error("SVG должен задавать viewBox или размеры.");
    root.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  root.setAttribute("xmlns", SVG_NS);
  root.setAttribute("width", "180");
  root.setAttribute("height", "180");
  if (!root.hasAttribute("fill")) root.setAttribute("fill", "currentColor");
  const sanitized = new XMLSerializer().serializeToString(root);
  if (sanitized.length > MAX_SVG_BYTES) throw new Error("SVG слишком сложный: после обработки максимум 64 КБ.");
  return sanitized;
}

function validatePng(base64: string): void {
  if (base64.length > MAX_PNG_DATA_URL_CHARS || !/^[A-Za-z\d+/]+={0,2}$/.test(base64) || base64.length % 4 !== 0) throw new Error("Некорректный PNG.");
  const raw = atob(base64);
  const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
  if (bytes.length < 33 || [137, 80, 78, 71, 13, 10, 26, 10].some((value, i) => bytes[i] !== value) || raw.slice(12, 16) !== "IHDR") throw new Error("Некорректный PNG.");
  const data = new DataView(bytes.buffer);
  const width = data.getUint32(16), height = data.getUint32(20);
  if (width === 0 || height === 0 || width > MAX_PNG_SIDE || height > MAX_PNG_SIDE) throw new Error("PNG должен быть не больше 1024 × 1024 пикселей.");
  let ended = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = data.getUint32(offset);
    if (offset + 12 + length > bytes.length) throw new Error("PNG повреждён.");
    const type = raw.slice(offset + 4, offset + 8);
    if (type === "acTL") throw new Error("Анимированные PNG не поддерживаются.");
    if (type === "IEND") { ended = true; break; }
    offset += length + 12;
  }
  if (!ended) throw new Error("PNG повреждён.");
}

let cachedSource: unknown;
let cachedNormalized = "";
/** Validate both file imports and untrusted settings backups before using CSS. */
export function normalizeWallpaperCustom(value: unknown): string {
  if (value === cachedSource) return cachedNormalized;
  let normalized = "";
  try {
    if (typeof value === "string" && value.startsWith(SVG_PREFIX) && value.length <= MAX_SVG_BYTES * 3 + SVG_PREFIX.length) normalized = SVG_PREFIX + encodeURIComponent(sanitizeWallpaperSvg(decodeURIComponent(value.slice(SVG_PREFIX.length))));
    else if (typeof value === "string" && value.startsWith(PNG_PREFIX)) { validatePng(value.slice(PNG_PREFIX.length)); normalized = value; }
  } catch { /* Invalid, oversized or unsupported imports fail to an empty tile. */ }
  cachedSource = value;
  cachedNormalized = normalized;
  return normalized;
}

function openWallpaperDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("Локальное хранилище обоев недоступно."));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(WALLPAPER_DB_NAME, WALLPAPER_DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(WALLPAPER_STORE)) {
        request.result.createObjectStore(WALLPAPER_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Не удалось открыть хранилище обоев."));
    request.onblocked = () => reject(new Error("Хранилище обоев занято другой вкладкой."));
  });
}

/** Store the validated custom tile outside localStorage, whose quota is shared by all settings. */
export async function storeWallpaperCustom(value: unknown): Promise<string> {
  const normalized = normalizeWallpaperCustom(value);
  if (value !== "" && !normalized) throw new Error("Некорректный файл узора.");
  const compact = normalized.startsWith(PNG_PREFIX) && !isCompactPng(normalized) ? await compactPng(normalized) : normalized;
  const db = await openWallpaperDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(WALLPAPER_STORE, "readwrite");
      const store = tx.objectStore(WALLPAPER_STORE);
      if (compact) store.put(compact, WALLPAPER_ASSET_KEY);
      else store.delete(WALLPAPER_ASSET_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Не удалось сохранить узор."));
      tx.onabort = () => reject(tx.error ?? new Error("Не удалось сохранить узор."));
    });
    return compact;
  } finally {
    db.close();
  }
}

function isCompactPng(dataUrl: string): boolean {
  try {
    const bytes = Uint8Array.from(atob(dataUrl.slice(PNG_PREFIX.length)), (char) => char.charCodeAt(0));
    if (bytes.byteLength > MAX_STORED_PNG_BYTES || bytes.byteLength < 24) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return view.getUint32(16) <= WALLPAPER_TILE_SIDE && view.getUint32(20) <= WALLPAPER_TILE_SIDE;
  } catch {
    return false;
  }
}

/** Load and revalidate the persisted asset before exposing it to CSS. */
export async function loadWallpaperCustom(): Promise<string> {
  const db = await openWallpaperDb();
  try {
    return await new Promise<string>((resolve, reject) => {
      const tx = db.transaction(WALLPAPER_STORE, "readonly");
      const request = tx.objectStore(WALLPAPER_STORE).get(WALLPAPER_ASSET_KEY);
      request.onsuccess = () => resolve(normalizeWallpaperCustom(request.result));
      request.onerror = () => reject(request.error ?? new Error("Не удалось загрузить узор."));
    });
  } finally {
    db.close();
  }
}

export function isWallpaperStorageAvailable(): boolean {
  return typeof indexedDB !== "undefined";
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Не удалось обработать изображение обоев."));
    reader.readAsDataURL(blob);
  });
}

async function compactPng(dataUrl: string): Promise<string> {
  const bytes = Uint8Array.from(atob(dataUrl.slice(PNG_PREFIX.length)), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  try {
    for (const side of [WALLPAPER_TILE_SIDE, 128, 96, 64]) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Не удалось обработать изображение обоев.");
      context.drawImage(bitmap, 0, 0, width, height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("Не удалось обработать изображение обоев.");
      if (blob.size <= MAX_STORED_PNG_BYTES) {
        const compact = await blobToDataUrl(blob);
        validatePng(compact.slice(PNG_PREFIX.length));
        return compact;
      }
    }
    throw new Error("Изображение узора не удалось уменьшить до 256 КБ.");
  } finally {
    bitmap.close();
  }
}

export async function readWallpaperFile(file: File): Promise<string> {
  const svg = file.type === "image/svg+xml" || /\.svg$/i.test(file.name);
  if (!svg && file.type !== "image/png" && !/\.png$/i.test(file.name)) throw new Error("Поддерживаются только SVG и PNG.");
  const maxBytes = svg ? WALLPAPER_MAX_FILE_BYTES : MAX_PNG_FILE_BYTES;
  if (file.size === 0 || file.size > maxBytes) {
    throw new Error(svg ? "Выберите SVG размером до 4 МБ." : "Выберите PNG размером до 3 МБ.");
  }
  const raw = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Не удалось прочитать файл."));
    if (svg) reader.readAsText(file); else reader.readAsDataURL(file);
  });
  if (svg) return SVG_PREFIX + encodeURIComponent(sanitizeWallpaperSvg(raw));
  if (!raw.startsWith(PNG_PREFIX)) throw new Error("Некорректный PNG.");
  validatePng(raw.slice(PNG_PREFIX.length));
  return compactPng(raw);
}

function wallpaperObjectUrl(asset: string, ink: string): string | null {
  if (!asset) {
    if (cachedWallpaperObjectUrl) URL.revokeObjectURL(cachedWallpaperObjectUrl);
    cachedWallpaperAsset = "";
    cachedWallpaperInk = "";
    cachedWallpaperObjectUrl = "";
    return null;
  }
  if (asset === cachedWallpaperAsset && ink === cachedWallpaperInk && cachedWallpaperObjectUrl) return cachedWallpaperObjectUrl;
  if (cachedWallpaperObjectUrl) URL.revokeObjectURL(cachedWallpaperObjectUrl);
  cachedWallpaperAsset = "";
  cachedWallpaperInk = "";
  cachedWallpaperObjectUrl = "";
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;

  try {
    // SVG images cannot fetch a nested blob URL. Keep this render self-contained
    // and create it once per asset/theme, outside opacity-slider updates.
    const svg = customWallpaperSvg(asset, ink, 1);
    if (!svg) return null;
    const blob = new Blob([svg], { type: "image/svg+xml" });
    cachedWallpaperObjectUrl = URL.createObjectURL(blob);
    cachedWallpaperAsset = asset;
    cachedWallpaperInk = ink;
    return cachedWallpaperObjectUrl;
  } catch {
    return null;
  }
}

const SAFE_HEX_INK = /^#[a-f\d]{6}$/i;

export function customWallpaperSvg(value: unknown, ink: string, opacity: number): string | null {
  const asset = normalizeWallpaperCustom(value);
  if (!asset) return null;
  const safeInk = SAFE_HEX_INK.test(ink) ? ink : "#ffffff";
  const safeOpacity = Number.isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : 0;
  const content = asset.startsWith(SVG_PREFIX)
    ? decodeURIComponent(asset.slice(SVG_PREFIX.length)).replaceAll("currentColor", safeInk)
    : "<defs><filter id='ink' color-interpolation-filters='sRGB'><feFlood flood-color='" + safeInk + "'/><feComposite in2='SourceAlpha' operator='in'/></filter></defs><image width='180' height='180' href='" + asset + "' preserveAspectRatio='xMidYMid meet' filter='url(#ink)'/>";
  return "<svg xmlns='" + SVG_NS + "' width='180' height='180' viewBox='0 0 180 180' color='" + safeInk + "' opacity='" + safeOpacity + "'>" + content + "</svg>";
}

/** WebView2/WebKit blend the cached image without rebuilding its image bytes. */
export function customWallpaperBackground(value: unknown, ink: string, opacity: number): string {
  const asset = normalizeWallpaperCustom(value);
  const url = wallpaperObjectUrl(asset, ink);
  return url
    ? `-webkit-cross-fade(url("${url}"), linear-gradient(transparent, transparent), ${Number((1 - opacity).toFixed(2))})`
    : "none";
}
