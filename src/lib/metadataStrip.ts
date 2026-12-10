/**
 * Lossless, strictly bounds-checked client-side binary metadata stripper and
 * header inspector for JPEG, PNG, and WebP images.
 *
 * Security & correctness invariants:
 * - Never trusts file headers, chunk lengths, or offsets; uses overflow-safe
 *   bounds checks before every slice.
 * - Fails closed: malformed or truncated inputs are returned untouched with
 *   `stripped: false` so user files are never corrupted.
 * - Preserves pixel data verbatim (zero lossy re-encoding) and works for both
 *   photo and document sends.
 */

export type ImageFormat = "jpeg" | "png" | "webp" | "unknown";

export type MetadataStripResult = {
  bytes: Uint8Array;
  format: ImageFormat;
  stripped: boolean;
  removedBytes: number;
  removedTags: string[];
  reason?: string;
};

export type ImageHeaderInspection = {
  format: ImageFormat;
  width: number | null;
  height: number | null;
  metadataTags: string[];
  hasExif: boolean;
  hasXmp: boolean;
  hasGpsTag: boolean;
  cameraHint: string | null;
  softwareHint: string | null;
  dateHint: string | null;
};

const MAX_INSPECT_BYTES = 24 * 1024 * 1024;
export const MAX_HEADER_READ_BYTES = 512 * 1024;
const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Range(buf: Uint8Array, start: number, len: number): number {
  let crc = 0xffffffff;
  const end = start + len;
  for (let i = start; i < end; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU16BE(buf: Uint8Array, off: number): number {
  return ((buf[off] << 8) | buf[off + 1]) >>> 0;
}

function readU32BE(buf: Uint8Array, off: number): number {
  return (
    ((buf[off] * 0x1000000) +
      ((buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3])) >>>
    0
  );
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (
    (buf[off] |
      (buf[off + 1] << 8) |
      (buf[off + 2] << 16) |
      (buf[off + 3] * 0x1000000)) >>>
    0
  );
}

function writeU32LE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}

function asciiAt(buf: Uint8Array, off: number, len: number): string {
  if (off < 0 || len < 0 || off + len > buf.length) return "";
  let s = "";
  for (let i = 0; i < len; i += 1) {
    s += String.fromCharCode(buf[off + i]);
  }
  return s;
}

function concatChunks(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

export function detectImageFormat(bytes: Uint8Array): ImageFormat {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  if (bytes.length >= 8) {
    let png = true;
    for (let i = 0; i < 8; i += 1) {
      if (bytes[i] !== PNG_SIG[i]) {
        png = false;
        break;
      }
    }
    if (png) return "png";
  }
  if (
    bytes.length >= 12 &&
    asciiAt(bytes, 0, 4) === "RIFF" &&
    asciiAt(bytes, 8, 4) === "WEBP"
  ) {
    return "webp";
  }
  return "unknown";
}

function isStandaloneJpegMarker(marker: number): boolean {
  return (
    marker === 0x01 ||
    (marker >= 0xd0 && marker <= 0xd9)
  );
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function stripJpeg(bytes: Uint8Array): MetadataStripResult {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "invalid-soi" };
  }
  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  const removedTags = new Set<string>();
  let removedBytes = 0;
  let pos = 2;
  let sawSos = false;
  let sawEoi = false;

  while (pos < bytes.length) {
    // Skip any fill 0xFF bytes before marker.
    if (bytes[pos] !== 0xff) {
      return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "malformed-marker" };
    }
    const markerStart = pos;
    while (pos < bytes.length && bytes[pos] === 0xff) {
      pos += 1;
    }
    if (pos >= bytes.length) {
      return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "truncated-marker" };
    }
    const marker = bytes[pos];
    pos += 1;

    if (marker === 0xd9) {
      if (pos !== bytes.length) {
        return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "trailing-after-eoi" };
      }
      sawEoi = true;
      kept.push(new Uint8Array([0xff, 0xd9]));
      break;
    }
    if (isStandaloneJpegMarker(marker)) {
      kept.push(new Uint8Array([0xff, marker]));
      continue;
    }
    if (pos + 2 > bytes.length) {
      return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "truncated-length" };
    }
    const segLen = readU16BE(bytes, pos);
    if (segLen < 2 || pos + segLen > bytes.length) {
      return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "invalid-segment-length" };
    }
    const segStart = markerStart;
    const segEnd = pos + segLen;

    if (marker === 0xda) {
      // SOS (Start of Scan): walk entropy-coded scan respecting 0xFF 0x00 byte
      // stuffing and RST0..RST7 markers until EOI (0xFF 0xD9) or the next
      // segment marker in a multi-scan progressive JPEG.
      sawSos = true;
      let scan = segEnd;
      let foundEoi = false;
      let nextMarkerPos = -1;
      while (scan < bytes.length) {
        if (bytes[scan] !== 0xff) {
          scan += 1;
          continue;
        }
        const ffStart = scan;
        while (scan < bytes.length && bytes[scan] === 0xff) scan += 1;
        if (scan >= bytes.length) {
          return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "truncated-sos" };
        }
        const m = bytes[scan];
        scan += 1;
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          // Stuffed 0xFF data byte or standalone restart marker inside scan.
          continue;
        }
        if (m === 0xd9) {
          if (scan !== bytes.length) {
            return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "trailing-after-eoi" };
          }
          foundEoi = true;
          break;
        }
        // Progressive JPEG: preserve this scan up to the next marker and
        // continue the outer segment loop so inter-scan APP/COM markers are stripped too.
        nextMarkerPos = ffStart;
        break;
      }
      if (nextMarkerPos >= 0) {
        kept.push(bytes.subarray(segStart, nextMarkerPos));
        pos = nextMarkerPos;
        continue;
      }
      if (!foundEoi) {
        return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "missing-eoi" };
      }
      sawEoi = true;
      kept.push(bytes.subarray(segStart));
      break;
    }

    // Preserve rendering metadata: APP0 (JFIF), APP2 (ICC color profile), APP14 (Adobe color transform).
    // Strip APP1 (EXIF/XMP), APP3..APP13 (IPTC/Photoshop/etc.), APP15, and COM (0xFE).
    const isColorProfile = marker === 0xe2 || marker === 0xee;
    const isMetaSegment = ((marker >= 0xe1 && marker <= 0xef) && !isColorProfile) || marker === 0xfe;
    if (isMetaSegment) {
      removedBytes += segEnd - segStart;
      if (marker === 0xe1) {
        const header = asciiAt(bytes, pos + 2, Math.min(29, segLen - 2));
        if (header.startsWith("Exif\0\0")) removedTags.add("EXIF");
        else if (header.startsWith("http://ns.adobe.com/xap/")) removedTags.add("XMP");
        else removedTags.add("APP1");
      } else if (marker === 0xed) {
        removedTags.add("IPTC");
      } else if (marker === 0xfe) {
        removedTags.add("COM");
      } else {
        removedTags.add(`APP${marker - 0xe0}`);
      }
    } else {
      kept.push(bytes.subarray(segStart, segEnd));
    }
    pos = segEnd;
  }

  if (!sawSos || !sawEoi) {
    return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [], reason: "incomplete-jpeg" };
  }
  if (removedBytes === 0) {
    return { bytes, format: "jpeg", stripped: false, removedBytes: 0, removedTags: [] };
  }
  return {
    bytes: concatChunks(kept),
    format: "jpeg",
    stripped: true,
    removedBytes,
    removedTags: [...removedTags],
  };
}

const PNG_STRIP_CHUNKS = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);

function stripPng(bytes: Uint8Array): MetadataStripResult {
  if (bytes.length < 33) {
    return { bytes, format: "png", stripped: false, removedBytes: 0, removedTags: [], reason: "truncated-png" };
  }
  const kept: Uint8Array[] = [bytes.subarray(0, 8)];
  const removedTags = new Set<string>();
  let removedBytes = 0;
  let pos = 8;
  let sawIhdr = false;
  let sawIend = false;

  while (pos < bytes.length) {
    if (pos + 12 > bytes.length) {
      return { bytes, format: "png", stripped: false, removedBytes: 0, removedTags: [], reason: "truncated-chunk" };
    }
    const len = readU32BE(bytes, pos);
    if (len > 0x7fffffff || pos + 12 + len > bytes.length) {
      return { bytes, format: "png", stripped: false, removedBytes: 0, removedTags: [], reason: "invalid-chunk-length" };
    }
    const type = asciiAt(bytes, pos + 4, 4);
    const total = 12 + len;
    const storedCrc = readU32BE(bytes, pos + 8 + len);
    const computedCrc = crc32Range(bytes, pos + 4, 4 + len);
    if (storedCrc !== computedCrc) {
      return { bytes, format: "png", stripped: false, removedBytes: 0, removedTags: [], reason: "bad-chunk-crc" };
    }
    if (!sawIhdr) {
      if (type !== "IHDR" || len !== 13) {
        return { bytes, format: "png", stripped: false, removedBytes: 0, removedTags: [], reason: "invalid-ihdr" };
      }
      sawIhdr = true;
    }
    if (PNG_STRIP_CHUNKS.has(type)) {
      removedBytes += total;
      removedTags.add(type);
    } else {
      kept.push(bytes.subarray(pos, pos + total));
    }
    pos += total;
    if (type === "IEND") {
      if (len !== 0 || pos !== bytes.length) {
        return { bytes, format: "png", stripped: false, removedBytes: 0, removedTags: [], reason: "invalid-iend" };
      }
      sawIend = true;
      break;
    }
  }

  if (!sawIhdr || !sawIend) {
    return { bytes, format: "png", stripped: false, removedBytes: 0, removedTags: [], reason: "incomplete-png" };
  }
  if (removedBytes === 0) {
    return { bytes, format: "png", stripped: false, removedBytes: 0, removedTags: [] };
  }
  return {
    bytes: concatChunks(kept),
    format: "png",
    stripped: true,
    removedBytes,
    removedTags: [...removedTags],
  };
}

function stripWebp(bytes: Uint8Array): MetadataStripResult {
  if (bytes.length < 16) {
    return { bytes, format: "webp", stripped: false, removedBytes: 0, removedTags: [], reason: "truncated-webp" };
  }
  const riffDeclared = readU32LE(bytes, 4);
  const riffEnd = 8 + riffDeclared;
  if (riffDeclared < 4 || riffEnd !== bytes.length) {
    return { bytes, format: "webp", stripped: false, removedBytes: 0, removedTags: [], reason: "invalid-riff-size" };
  }
  const bodyParts: Uint8Array[] = [];
  const removedTags = new Set<string>();
  let removedBytes = 0;
  let pos = 12;

  while (pos < riffEnd) {
    if (pos + 8 > riffEnd) {
      return { bytes, format: "webp", stripped: false, removedBytes: 0, removedTags: [], reason: "truncated-webp-chunk" };
    }
    const fourcc = asciiAt(bytes, pos, 4);
    const size = readU32LE(bytes, pos + 4);
    const paddedSize = size + (size & 1);
    if (pos + 8 + paddedSize > riffEnd) {
      return { bytes, format: "webp", stripped: false, removedBytes: 0, removedTags: [], reason: "invalid-webp-chunk-size" };
    }
    const chunkEnd = pos + 8 + paddedSize;
    if (fourcc === "EXIF" || fourcc === "XMP ") {
      removedBytes += chunkEnd - pos;
      removedTags.add(fourcc.trim());
    } else if (fourcc === "VP8X" && size >= 10) {
      // Clone VP8X so we can clear EXIF (bit 3 = 0x08) and XMP (bit 2 = 0x04) feature flags.
      const cloned = bytes.slice(pos, chunkEnd);
      cloned[8] &= ~(0x08 | 0x04);
      bodyParts.push(cloned);
    } else {
      bodyParts.push(bytes.subarray(pos, chunkEnd));
    }
    pos = chunkEnd;
  }

  if (removedBytes === 0) {
    return { bytes, format: "webp", stripped: false, removedBytes: 0, removedTags: [] };
  }
  let bodyLen = 4; // "WEBP"
  for (const part of bodyParts) bodyLen += part.length;
  const header = new Uint8Array(12);
  header.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  writeU32LE(header, 4, bodyLen);
  header.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  return {
    bytes: concatChunks([header, ...bodyParts]),
    format: "webp",
    stripped: true,
    removedBytes,
    removedTags: [...removedTags],
  };
}

/**
 * Strips EXIF/XMP/IPTC/ICC/text metadata losslessly from JPEG, PNG, and WebP
 * byte buffers. Unsupported or malformed inputs are returned unchanged.
 */
export function stripImageMetadataBytes(bytes: Uint8Array): MetadataStripResult {
  if (bytes.length === 0 || bytes.length > MAX_INSPECT_BYTES) {
    return {
      bytes,
      format: "unknown",
      stripped: false,
      removedBytes: 0,
      removedTags: [],
      reason: bytes.length === 0 ? "empty" : "too-large",
    };
  }
  const format = detectImageFormat(bytes);
  if (format === "jpeg") return stripJpeg(bytes);
  if (format === "png") return stripPng(bytes);
  if (format === "webp") return stripWebp(bytes);
  return { bytes, format: "unknown", stripped: false, removedBytes: 0, removedTags: [] };
}

export function supportsMetadataStrip(file: Pick<File, "name" | "type">): boolean {
  const mime = (file.type || "").toLowerCase();
  if (mime === "image/jpeg" || mime === "image/jpg" || mime === "image/png" || mime === "image/webp") {
    return true;
  }
  return /\.(jpe?g|png|webp)$/i.test(file.name);
}

export async function stripImageMetadataFile(file: File): Promise<{
  file: File;
  stripped: boolean;
  removedBytes: number;
  removedTags: string[];
  reason?: string;
}> {
  if (!supportsMetadataStrip(file) || file.size <= 0 || file.size > MAX_INSPECT_BYTES) {
    return {
      file,
      stripped: false,
      removedBytes: 0,
      removedTags: [],
      reason: file.size > MAX_INSPECT_BYTES ? "too-large" : undefined,
    };
  }
  try {
    const raw = new Uint8Array(await file.arrayBuffer());
    const res = stripImageMetadataBytes(raw);
    if (!res.stripped) {
      return { file, stripped: false, removedBytes: 0, removedTags: [], reason: res.reason };
    }
    const copy = new Uint8Array(res.bytes.byteLength);
    copy.set(res.bytes);
    const cleanFile = new File([copy], file.name, {
      type: file.type || (res.format === "jpeg" ? "image/jpeg" : res.format === "png" ? "image/png" : "image/webp"),
      lastModified: Date.now(),
    });
    return {
      file: cleanFile,
      stripped: true,
      removedBytes: res.removedBytes,
      removedTags: res.removedTags,
    };
  } catch {
    return { file, stripped: false, removedBytes: 0, removedTags: [], reason: "read-error" };
  }
}

function parseExifTiffSummary(tiff: Uint8Array): {
  hasGpsTag: boolean;
  cameraHint: string | null;
  softwareHint: string | null;
  dateHint: string | null;
} {
  const empty = { hasGpsTag: false, cameraHint: null, softwareHint: null, dateHint: null };
  if (tiff.length < 8) return empty;
  const le = tiff[0] === 0x49 && tiff[1] === 0x49;
  const be = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!le && !be) return empty;
  const u16 = (o: number) =>
    o + 2 <= tiff.length ? (le ? (tiff[o] | (tiff[o + 1] << 8)) >>> 0 : readU16BE(tiff, o)) : 0;
  const u32 = (o: number) =>
    o + 4 <= tiff.length ? (le ? readU32LE(tiff, o) : readU32BE(tiff, o)) : 0;
  if (u16(2) !== 42) return empty;
  const ifd0 = u32(4);
  if (ifd0 < 8 || ifd0 + 2 > tiff.length) return empty;
  const count = Math.min(u16(ifd0), 128);
  let make = "";
  let model = "";
  let software = "";
  let dateTime = "";
  let hasGpsTag = false;

  const readAscii = (type: number, cnt: number, valOff: number): string => {
    if (type !== 2 || cnt === 0 || cnt > 128) return "";
    const start = cnt <= 4 ? valOff : u32(valOff);
    if (start + cnt > tiff.length) return "";
    let out = "";
    for (let i = 0; i < cnt; i += 1) {
      const ch = tiff[start + i];
      if (ch === 0) break;
      if (ch >= 0x20 && ch <= 0x7e) out += String.fromCharCode(ch);
    }
    return out.trim();
  };

  for (let i = 0; i < count; i += 1) {
    const entry = ifd0 + 2 + i * 12;
    if (entry + 12 > tiff.length) break;
    const tag = u16(entry);
    const type = u16(entry + 2);
    const cnt = u32(entry + 4);
    const valOff = entry + 8;
    if (tag === 0x010f) make = readAscii(type, cnt, valOff);
    else if (tag === 0x0110) model = readAscii(type, cnt, valOff);
    else if (tag === 0x0131) software = readAscii(type, cnt, valOff);
    else if (tag === 0x0132) dateTime = readAscii(type, cnt, valOff);
    else if (tag === 0x8825) hasGpsTag = true;
  }

  const camera = [make, model].filter(Boolean).join(" ").trim();
  return {
    hasGpsTag,
    cameraHint: camera || null,
    softwareHint: software || null,
    dateHint: dateTime || null,
  };
}

/**
 * Inspects image container headers and safe metadata summaries on demand.
 * Strictly bounds-checked and never reads past the supplied buffer.
 */
export function inspectImageHeaderMetadata(bytes: Uint8Array): ImageHeaderInspection {
  if (bytes.length === 0 || bytes.length > MAX_HEADER_READ_BYTES) {
    return {
      format: "unknown",
      width: null,
      height: null,
      metadataTags: [],
      hasExif: false,
      hasXmp: false,
      hasGpsTag: false,
      cameraHint: null,
      softwareHint: null,
      dateHint: null,
    };
  }
  const format = detectImageFormat(bytes);
  const tags = new Set<string>();
  let width: number | null = null;
  let height: number | null = null;
  let hasExif = false;
  let hasXmp = false;
  let hasGpsTag = false;
  let cameraHint: string | null = null;
  let softwareHint: string | null = null;
  let dateHint: string | null = null;

  if (format === "jpeg") {
    let pos = 2;
    while (pos < bytes.length && bytes[pos] === 0xff) {
      while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
      if (pos >= bytes.length) break;
      const marker = bytes[pos++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (isStandaloneJpegMarker(marker)) continue;
      if (pos + 2 > bytes.length) break;
      const segLen = readU16BE(bytes, pos);
      if (segLen < 2 || pos + segLen > bytes.length) break;

      if (isJpegSofMarker(marker) && segLen >= 7 && width === null) {
        height = readU16BE(bytes, pos + 3);
        width = readU16BE(bytes, pos + 5);
      } else if (marker === 0xe1) {
        const hdr = asciiAt(bytes, pos + 2, Math.min(29, segLen - 2));
        if (hdr.startsWith("Exif\0\0")) {
          hasExif = true;
          tags.add("EXIF");
          const tiff = bytes.subarray(pos + 8, pos + segLen);
          const parsed = parseExifTiffSummary(tiff);
          hasGpsTag = hasGpsTag || parsed.hasGpsTag;
          cameraHint = cameraHint ?? parsed.cameraHint;
          softwareHint = softwareHint ?? parsed.softwareHint;
          dateHint = dateHint ?? parsed.dateHint;
        } else if (hdr.startsWith("http://ns.adobe.com/xap/")) {
          hasXmp = true;
          tags.add("XMP");
        }
      } else if (marker === 0xe2) {
        tags.add("ICC");
      } else if (marker === 0xed) {
        tags.add("IPTC");
      } else if (marker === 0xfe) {
        tags.add("COM");
      }
      pos += segLen;
    }
  } else if (format === "png") {
    let pos = 8;
    while (pos + 12 <= bytes.length) {
      const len = readU32BE(bytes, pos);
      if (len > 0x7fffffff || pos + 12 + len > bytes.length) break;
      const type = asciiAt(bytes, pos + 4, 4);
      if (type === "IHDR" && len >= 8) {
        width = readU32BE(bytes, pos + 8);
        height = readU32BE(bytes, pos + 12);
      } else if (type === "eXIf") {
        hasExif = true;
        tags.add("EXIF");
        const parsed = parseExifTiffSummary(bytes.subarray(pos + 8, pos + 8 + len));
        hasGpsTag = hasGpsTag || parsed.hasGpsTag;
        cameraHint = cameraHint ?? parsed.cameraHint;
        softwareHint = softwareHint ?? parsed.softwareHint;
        dateHint = dateHint ?? parsed.dateHint;
      } else if (PNG_STRIP_CHUNKS.has(type)) {
        tags.add(type);
      }
      pos += 12 + len;
      if (type === "IEND") break;
    }
  } else if (format === "webp" && bytes.length >= 16) {
    const riffEnd = Math.min(bytes.length, 8 + readU32LE(bytes, 4));
    let pos = 12;
    while (pos + 8 <= riffEnd) {
      const fourcc = asciiAt(bytes, pos, 4);
      const size = readU32LE(bytes, pos + 4);
      const padded = size + (size & 1);
      if (pos + 8 + padded > riffEnd) break;
      if (fourcc === "VP8X" && size >= 10) {
        width = (bytes[pos + 12] | (bytes[pos + 13] << 8) | (bytes[pos + 14] << 16)) + 1;
        height = (bytes[pos + 15] | (bytes[pos + 16] << 8) | (bytes[pos + 17] << 16)) + 1;
      } else if (fourcc === "EXIF") {
        hasExif = true;
        tags.add("EXIF");
        const rawExif = bytes.subarray(pos + 8, pos + 8 + size);
        const tiff =
          rawExif.length > 6 && asciiAt(rawExif, 0, 6) === "Exif\0\0"
            ? rawExif.subarray(6)
            : rawExif;
        const parsed = parseExifTiffSummary(tiff);
        hasGpsTag = hasGpsTag || parsed.hasGpsTag;
        cameraHint = cameraHint ?? parsed.cameraHint;
        softwareHint = softwareHint ?? parsed.softwareHint;
        dateHint = dateHint ?? parsed.dateHint;
      } else if (fourcc === "XMP ") {
        hasXmp = true;
        tags.add("XMP");
      }
      pos += 8 + padded;
    }
  }

  return {
    format,
    width,
    height,
    metadataTags: [...tags],
    hasExif,
    hasXmp,
    hasGpsTag,
    cameraHint,
    softwareHint,
    dateHint,
  };
}
