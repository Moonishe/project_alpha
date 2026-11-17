// Telegram's stripped thumbnails (photoStrippedSize) are a standard JPEG
// scan payload missing its header: byte 0 is a version marker (1), bytes 1
// and 2 are the height and width, the rest is the entropy-coded scan. The
// fixed header below (from tdlib's PhotoSize.cpp, the reference client)
// carries the standard Huffman/quant tables; splicing it around the payload
// with the dimensions patched into the SOF0 segment yields a JPEG any
// decoder can read — an instant blurry placeholder while the real thumbnail
// downloads, at zero network cost.

const HEADER_B64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDACgcHiMeGSgjISMtKygwPGRBPDc3PHtYXUlkkYCZlo+AjIqgtObDoKrarYqMyP/L2u71////m8H////6/+b9//j/2wBDASstLTw1PHZBQXb4pYyl+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj/wAARCAAAAAADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwA=";

// SOF0 dimension low bytes: height at 164, width at 166 (the high bytes at
// 163/165 stay zero — stripped thumbnails are at most 255 pixels a side).
const HEIGHT_AT = 164;
const WIDTH_AT = 166;

let headerBytes: Uint8Array | null = null;

function header(): Uint8Array {
  if (!headerBytes) {
    const bin = atob(HEADER_B64);
    headerBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) headerBytes[i] = bin.charCodeAt(i);
  }
  return headerBytes;
}

/** Decodes base64 stripped bytes (as MessageRow.stripped carries them). */
export function strippedBytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    if (bin.length < 3 || bin.charCodeAt(0) !== 1) return null;
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * Assembles a viewable JPEG from the stripped bytes and returns an object
 * URL, or null when the payload is not a v1 stripped thumbnail. The caller
 * owns the URL and must revoke it when the picture unmounts.
 */
export function strippedToJpegUrl(packed: Uint8Array): string | null {
  if (packed.length < 3 || packed[0] !== 1) return null;
  const h = header();
  const payload = packed.subarray(3);
  const out = new Uint8Array(h.length + payload.length + 2);
  out.set(h, 0);
  out[HEIGHT_AT] = packed[1];
  out[WIDTH_AT] = packed[2];
  out.set(payload, h.length);
  out[out.length - 2] = 0xff; // EOI
  out[out.length - 1] = 0xd9;
  return URL.createObjectURL(new Blob([out], { type: "image/jpeg" }));
}