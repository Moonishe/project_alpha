/** Entity range slice used for spoiler masking (Telegram UTF-16 offsets). */
export type SpoilerEntityLike = {
  kind: string;
  offset: number;
  length: number;
};

/** Text payload paired with optional Telegram formatting entities. */
export type SpoilerMaskableText = {
  text: string;
  entities?: readonly SpoilerEntityLike[] | null;
};

export const SPOILER_MASK_CHAR = "•";

export type MaskMessageSpoilersOptions = {
  /**
   * When true, emit `maskChar.repeat(step)` for masked code points so astral
   * surrogate pairs keep 2 UTF-16 code units and original UTF-16 entity
   * offsets stay aligned with the returned string.
   */
  preserveUtf16Length?: boolean;
};

/**
 * Replaces every `kind === "spoiler"` entity range (UTF-16 offsets) in
 * `part.text` with `maskChar`, stepping by Unicode code point so surrogate
 * pairs are never split and preserving `\r`/`\n` so line-based previews stay
 * on line 0. Safe when `entities` is absent/empty or out of bounds.
 */
export function maskMessageSpoilers(
  part: SpoilerMaskableText,
  maskChar = SPOILER_MASK_CHAR,
  options?: MaskMessageSpoilersOptions,
): string {
  const entities = part.entities;
  const text = part.text;
  if (!text || !entities || entities.length === 0) return text;
  const len = text.length;
  const ranges: [number, number][] = [];
  for (const e of entities) {
    if (e.kind !== "spoiler" || e.length <= 0) continue;
    const start = Math.max(0, Math.min(len, e.offset));
    const end = Math.max(start, Math.min(len, e.offset + e.length));
    if (end > start) ranges.push([start, end]);
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [ranges[0]];
  for (let idx = 1; idx < ranges.length; idx++) {
    const [s, e] = ranges[idx];
    const last = merged[merged.length - 1];
    if (s <= last[1]) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }

  const preserveUtf16Length = options?.preserveUtf16Length === true;
  let out = "";
  let r = 0;
  let i = 0;
  while (i < len) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const next = i + step;
    while (r < merged.length && merged[r][1] <= i) r++;
    const inSpoiler = r < merged.length && i < merged[r][1] && next > merged[r][0];
    if (inSpoiler && cp !== 0x0a && cp !== 0x0d) {
      out += preserveUtf16Length ? maskChar.repeat(step) : maskChar;
    } else {
      out += text.slice(i, next);
    }
    i = next;
  }
  return out;
}

/**
 * Masks spoiler ranges BEFORE splitting on newlines, returning the safe first
 * line for reply quotes, pinned banners, search hits, dialog previews, and
 * notifications.
 */
export function safeSpoilerPreview(
  part: SpoilerMaskableText,
  maskChar = SPOILER_MASK_CHAR,
): string {
  if (!part.text) return "";
  return maskMessageSpoilers(part, maskChar).split(/\r?\n/)[0];
}
