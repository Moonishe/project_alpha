/** Strictly local, zero-network PDF inspection and object-URL helpers. */

export const PDF_MIN_ZOOM = 50;
export const PDF_MAX_ZOOM = 200;
export const PDF_ZOOM_STEP = 25;
export const PDF_MAX_SCAN_BYTES = 8 * 1024 * 1024;
export const PDF_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
export const PDF_MAX_TEXT_LINES = 500;
export const PDF_MAX_LINE_LENGTH = 2000;

export type LocalPdfInspection =
  | {
      ok: true;
      version: string;
      pageCount: number;
      sizeBytes: number;
      title: string | null;
      author: string | null;
      pages: string[];
      truncated: boolean;
    }
  | { ok: false; error: string };

export type LocalPdfSourceCheck =
  | { ok: true; url: string }
  | { ok: false; error: string };

/** Allow ONLY validated in-memory `blob:` URLs; block all network/file/data/traversal sources. */
export function validateLocalPdfSource(source: string): LocalPdfSourceCheck {
  if (!source || typeof source !== "string") {
    return { ok: false, error: "Источник PDF пуст" };
  }
  const trimmed = source.trim();
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: "Источник PDF содержит недопустимые управляющие символы" };
  }
  if (trimmed.includes("..")) {
    return { ok: false, error: "Запрещён переход по относительным путям (..)" };
  }
  if (!trimmed.toLowerCase().startsWith("blob:")) {
    return { ok: false, error: "Внешние и неподдерживаемые источники PDF заблокированы (разрешены только локальные blob: и байты)" };
  }
  const inner = trimmed.slice(5);
  if (!inner || inner.toLowerCase().startsWith("javascript:") || inner.toLowerCase().startsWith("data:")) {
    return { ok: false, error: "Некорректный локальный blob: адрес PDF" };
  }
  return { ok: true, url: trimmed };
}

export function clampPdfZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 100;
  return Math.max(PDF_MIN_ZOOM, Math.min(PDF_MAX_ZOOM, Math.round(zoom)));
}

export function clampPdfPage(page: number, pageCount: number): number {
  const max = Math.max(1, Math.floor(pageCount));
  if (!Number.isFinite(page)) return 1;
  return Math.max(1, Math.min(max, Math.floor(page)));
}

function bytesToLatin1(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return parts.join("");
}

function unescapePdfLiteral(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++i];
    switch (next) {
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case "b": out += "\b"; break;
      case "f": out += "\f"; break;
      case "(": out += "("; break;
      case ")": out += ")"; break;
      case "\\": out += "\\"; break;
      case "\n":
      case "\r":
        if (next === "\r" && raw[i + 1] === "\n") i += 1;
        break;
      default:
        if (next >= "0" && next <= "7") {
          let oct = next;
          while (oct.length < 3 && i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") {
            oct += raw[++i];
          }
          out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        } else {
          out += next;
        }
    }
  }
  if (out.startsWith("\xfe\xff")) {
    let decoded = "";
    for (let i = 2; i + 1 < out.length; i += 2) {
      decoded += String.fromCharCode((out.charCodeAt(i) << 8) | out.charCodeAt(i + 1));
    }
    return decoded;
  }
  return out;
}

function extractMetaField(text: string, key: "Title" | "Author"): string | null {
  const re = new RegExp(`/${key}\\s*\\(((?:\\\\.|[^\\\\()])*)\\)`);
  const match = re.exec(text);
  if (!match) return null;
  const decoded = unescapePdfLiteral(match[1]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  return decoded ? decoded.slice(0, 240) : null;
}

function extractBlockLines(block: string, out: string[]): void {
  const tjLiteral = /\(((?:\\.|[^\\()])*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while (out.length < PDF_MAX_TEXT_LINES && (m = tjLiteral.exec(block)) !== null) {
    const cleaned = unescapePdfLiteral(m[1]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
    if (cleaned) out.push(cleaned.slice(0, PDF_MAX_LINE_LENGTH));
  }
  const tjArray = /\[((?:\\.|[^\]])*)\]\s*TJ/g;
  while (out.length < PDF_MAX_TEXT_LINES && (m = tjArray.exec(block)) !== null) {
    const inner = /\(((?:\\.|[^\\()])*)\)/g;
    let piece: RegExpExecArray | null;
    let joined = "";
    while ((piece = inner.exec(m[1])) !== null && joined.length < PDF_MAX_LINE_LENGTH) {
      joined += unescapePdfLiteral(piece[1]);
    }
    const cleaned = joined.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
    if (cleaned) out.push(cleaned.slice(0, PDF_MAX_LINE_LENGTH));
  }
}

/** Validate header and extract basic metadata, page count, and printable text with bounded scans. */
export function inspectLocalPdfBytes(
  bytes: Uint8Array,
  options?: { maxScanBytes?: number },
): LocalPdfInspection {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) {
    return { ok: false, error: "Файл пуст или повреждён (слишком маленький размер для PDF)" };
  }
  const probeLen = Math.min(bytes.byteLength, 1024);
  const probe = bytesToLatin1(bytes.subarray(0, probeLen));
  const headerIdx = probe.indexOf("%PDF-");
  if (headerIdx < 0) {
    return { ok: false, error: "Файл не является корректным PDF (отсутствует заголовок %PDF-)" };
  }
  const versionMatch = /^%PDF-(\d+\.\d+)/.exec(probe.slice(headerIdx));
  if (!versionMatch) {
    return { ok: false, error: "Некорректная версия в заголовке PDF" };
  }

  const maxScanBytes = Math.max(1024, Math.min(options?.maxScanBytes ?? PDF_MAX_SCAN_BYTES, PDF_MAX_SCAN_BYTES));
  const truncated = bytes.byteLength > maxScanBytes;
  const text = bytesToLatin1(bytes.subarray(0, Math.min(bytes.byteLength, maxScanBytes)));

  const pageTokenMatches = text.match(/\/Type\s*\/Page(?![sA-Za-z])/g);
  let pageCount = pageTokenMatches ? pageTokenMatches.length : 0;
  if (pageCount === 0) {
    const countMatches = [...text.matchAll(/\/Count\s+(\d+)/g)].map((m) => Number(m[1]));
    const maxCount = countMatches.reduce((best, n) => (Number.isFinite(n) && n > best ? n : best), 0);
    pageCount = maxCount > 0 ? Math.min(maxCount, 10_000) : 1;
  }

  const title = extractMetaField(text, "Title");
  const author = extractMetaField(text, "Author");

  // Extract text per uncompressed stream block in document order (bounded).
  const streamPages: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g;
  let streamMatch: RegExpExecArray | null;
  let totalLines = 0;
  while (totalLines < PDF_MAX_TEXT_LINES && (streamMatch = streamRe.exec(text)) !== null) {
    const body = streamMatch[1];
    const btRe = /BT\b([\s\S]*?)ET\b/g;
    let bt: RegExpExecArray | null;
    const lines: string[] = [];
    while (totalLines + lines.length < PDF_MAX_TEXT_LINES && (bt = btRe.exec(body)) !== null) {
      extractBlockLines(bt[1], lines);
    }
    if (lines.length > 0) {
      streamPages.push(lines.join("\n"));
      totalLines += lines.length;
    }
  }

  const pages: string[] = Array.from({ length: pageCount }, (_, i) => streamPages[i] ?? "");
  return {
    ok: true,
    version: versionMatch[1],
    pageCount,
    sizeBytes: bytes.byteLength,
    title,
    author,
    pages,
    truncated,
  };
}

function latin1ToBytes(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i += 1) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

async function inflateWithLimit(
  compressed: Uint8Array,
  format: "deflate" | "deflate-raw",
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === "undefined" || maxBytes <= 0) return null;
  try {
    const stream = new DecompressionStream(format);
    const writer = stream.writable.getWriter();
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    const writePromise = writer.write(copy).then(() => writer.close()).catch(() => {});
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        await writePromise;
        return null;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  } catch {
    return null;
  }
}

async function inflateFlateStream(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array | null> {
  return (
    (await inflateWithLimit(compressed, "deflate", maxBytes)) ??
    (await inflateWithLimit(compressed, "deflate-raw", maxBytes))
  );
}

function extractStreamTextLines(body: string, limit: number): string[] {
  const btRe = /BT\b([\s\S]*?)ET\b/g;
  let bt: RegExpExecArray | null;
  const lines: string[] = [];
  while (lines.length < limit && (bt = btRe.exec(body)) !== null) {
    extractBlockLines(bt[1], lines);
  }
  return lines;
}

/**
 * Async local PDF inspector that also decompresses `/Filter /FlateDecode` streams
 * using native `DecompressionStream` with strict size caps and zero network access.
 */
export async function inspectLocalPdfBytesAsync(
  bytes: Uint8Array,
  options?: { maxScanBytes?: number; maxDecompressedBytes?: number },
): Promise<LocalPdfInspection> {
  const base = inspectLocalPdfBytes(bytes, options);
  if (!base.ok) return base;
  if (typeof DecompressionStream === "undefined") return base;

  const maxScanBytes = Math.max(1024, Math.min(options?.maxScanBytes ?? PDF_MAX_SCAN_BYTES, PDF_MAX_SCAN_BYTES));
  let remainingInflate = Math.max(
    0,
    Math.min(options?.maxDecompressedBytes ?? PDF_MAX_DECOMPRESSED_BYTES, PDF_MAX_DECOMPRESSED_BYTES),
  );
  const text = bytesToLatin1(bytes.subarray(0, Math.min(bytes.byteLength, maxScanBytes)));
  const streamRe = /(<<[\s\S]*?>>)\s*stream\r?\n([\s\S]*?)endstream/g;
  const streamPages: string[] = [];
  let streamMatch: RegExpExecArray | null;
  let totalLines = 0;

  while (totalLines < PDF_MAX_TEXT_LINES && (streamMatch = streamRe.exec(text)) !== null) {
    const dict = streamMatch[1];
    let body = streamMatch[2];
    if (/\/Filter\s*(?:\/FlateDecode|\[\s*\/FlateDecode\s*\])/.test(dict) && remainingInflate > 0) {
      const trimmed = body.endsWith("\r\n") ? body.slice(0, -2) : body.endsWith("\n") ? body.slice(0, -1) : body;
      const inflated = await inflateFlateStream(latin1ToBytes(trimmed), remainingInflate);
      if (!inflated) continue;
      remainingInflate -= inflated.byteLength;
      body = bytesToLatin1(inflated);
    }
    const lines = extractStreamTextLines(body, PDF_MAX_TEXT_LINES - totalLines);
    if (lines.length > 0) {
      streamPages.push(lines.join("\n"));
      totalLines += lines.length;
    }
  }

  if (streamPages.length === 0) return base;
  const pages: string[] = Array.from({ length: base.pageCount }, (_, i) => streamPages[i] ?? "");
  return { ...base, pages };
}

export function createLocalPdfObjectUrl(bytes: Uint8Array): string {
  const inspection = inspectLocalPdfBytes(bytes, { maxScanBytes: 1024 });
  if (!inspection.ok) {
    throw new Error(inspection.error);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "application/pdf" });
  return URL.createObjectURL(blob);
}

export function revokeLocalPdfObjectUrl(url: string | null | undefined): void {
  if (url && url.toLowerCase().startsWith("blob:")) {
    URL.revokeObjectURL(url);
  }
}
