import { INCB_CONSONANT, INCB_EXTEND, INCB_LINKER } from "./indicConjunctData";

const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const NON_SPACE_ASCII_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const TAB_NEWLINE_RE = /[\u0009\u000A\u000D\u2028\u2029]+/g;
const BRAILLE_BLANK_RUN_RE = /\u2800+/g;
const NON_BASE_CHAR_RE = /^[\p{Mn}\p{Me}\p{Mc}\p{Z}\p{C}]$/u;
const COMBINING_MARK_RE = /^[\p{Mn}\p{Me}\p{Mc}]$/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

let unicodeShieldEnabled = true;

export function setUnicodeShieldEnabled(enabled: boolean): void {
  unicodeShieldEnabled = enabled;
}

export function isUnicodeShieldEnabled(): boolean {
  return unicodeShieldEnabled;
}

function isOversizedGlyph(cp: number): boolean {
  return (
    (cp >= 0x12000 && cp <= 0x1254f) ||
    (cp >= 0x13000 && cp <= 0x1467f) ||
    cp === 0xfdfa ||
    cp === 0xfdfb ||
    cp === 0xfdfd ||
    (cp >= 0xa9c1 && cp <= 0xa9c5) ||
    cp === 0x0bf5 ||
    cp === 0x0bf8 ||
    cp === 0x0c7f ||
    cp === 0x102a
  );
}

function isWideDash(cp: number): boolean {
  return cp === 0x2e3a || cp === 0x2e3b;
}

function isControlOrZeroWidth(cp: number): boolean {
  return (
    (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180f) ||
    (cp >= 0x200b && cp <= 0x200f && cp !== 0x200d) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x3164 ||
    (cp >= 0xfdd0 && cp <= 0xfdef) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    cp === 0xfffe ||
    cp === 0xffff ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f)
  );
}

function isFastSuspectBmp(cu: number): boolean {
  return (
    (cu >= 0x0300 && cu <= 0x036f) ||
    (cu >= 0x0483 && cu <= 0x0489) ||
    (cu >= 0x0591 && cu <= 0x05c7) ||
    (cu >= 0x0610 && cu <= 0x061a) ||
    (cu >= 0x064b && cu <= 0x065f) ||
    cu === 0x0670 ||
    (cu >= 0x06d6 && cu <= 0x06ed) ||
    cu === 0x0711 ||
    (cu >= 0x0730 && cu <= 0x074a) ||
    (cu >= 0x0900 && cu <= 0x0dff) ||
    (cu >= 0x0e31 && cu <= 0x0e4e) ||
    (cu >= 0x0eb1 && cu <= 0x0ecd) ||
    (cu >= 0x0f18 && cu <= 0x0fbc) ||
    (cu >= 0x102a && cu <= 0x109d) ||
    (cu >= 0x17b4 && cu <= 0x17dd) ||
    (cu >= 0x180b && cu <= 0x180f) ||
    cu === 0x18a9 ||
    (cu >= 0x1920 && cu <= 0x1b44) ||
    (cu >= 0x1ab0 && cu <= 0x1aff) ||
    (cu >= 0x1dc0 && cu <= 0x1dff) ||
    (cu >= 0x20d0 && cu <= 0x20ff) ||
    cu === 0x2800 ||
    (cu >= 0x2de0 && cu <= 0x2dff) ||
    (cu >= 0x302a && cu <= 0x302f) ||
    (cu >= 0x3099 && cu <= 0x309a) ||
    cu === 0x2e3a ||
    cu === 0x2e3b ||
    (cu >= 0xa66f && cu <= 0xa67f) ||
    (cu >= 0xa800 && cu <= 0xa8ff) ||
    (cu >= 0xa980 && cu <= 0xa9df) ||
    (cu >= 0xfdd0 && cu <= 0xfdef) ||
    (cu >= 0xfdfa && cu <= 0xfdfd) ||
    (cu >= 0xfe00 && cu <= 0xfe0f) ||
    (cu >= 0xfe20 && cu <= 0xfe2f) ||
    (cu >= 0xfff9 && cu <= 0xffff) ||
    cu === 0x200d ||
    isControlOrZeroWidth(cu)
  );
}

const SUPPLEMENTARY_COMBINING_RE = /\p{M}/u;

/** O(N) zero-allocation check for combining marks, Zalgo, bidi overrides, oversized glyphs, or invisible filler floods. */
export function hasZalgoOrControl(text: string): boolean {
  let hasSupplementary = false;
  for (let i = 0; i < text.length; i++) {
    const cu = text.charCodeAt(i);
    if (isFastSuspectBmp(cu)) {
      return true;
    }
    if (cu >= 0xd800 && cu <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = text.codePointAt(i)!;
        if (
          (cp >= 0x12000 && cp <= 0x1467f) ||
          (cp >= 0x1d165 && cp <= 0x1d1ad) ||
          (cp >= 0xe0000 && cp <= 0xe01ef)
        ) {
          return true;
        }
        hasSupplementary = true;
        i++;
      }
    }
  }
  return hasSupplementary && SUPPLEMENTARY_COMBINING_RE.test(text);
}

const EMPTY_ENTITIES: readonly { offset: number; length: number }[] = [];

/**
 * Strips Zalgo stacks (>2 combining marks per base char), bidi overrides,
 * ASCII/C1 controls (excluding whitespace), repeated ZWJ/VS floods, invisible
 * zero-width fillers, and oversized/layout-breaking glyphs while remapping
 * UTF-16 entity ranges without offset drift.
 */
export function sanitizeTextWithEntities<T extends { offset: number; length: number }>(
  text: string,
  entities: readonly T[],
): { text: string; entities: T[] } {
  if (!unicodeShieldEnabled || !text || !hasZalgoOrControl(text)) {
    return { text, entities: entities as T[] };
  }

  const len = text.length;
  const shift = entities.length > 0 ? new Int32Array(len + 1) : null;
  let out = "";
  let markRun = 0;
  let zwjRun = 0;
  let vsRun = 0;
  let wideRun = 0;
  let brailleBlankRun = 0;

  let i = 0;
  while (i < len) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + step);

    if (shift) {
      shift[i] = out.length;
      if (step === 2) shift[i + 1] = out.length;
    }

    if (isControlOrZeroWidth(cp)) {
      i += step;
      continue;
    }

    if (isOversizedGlyph(cp)) {
      markRun = 0;
      zwjRun = 0;
      vsRun = 0;
      brailleBlankRun = 0;
      if (wideRun < 3) {
        out += "□";
        wideRun += 1;
      }
    } else if (isWideDash(cp)) {
      markRun = 0;
      zwjRun = 0;
      vsRun = 0;
      brailleBlankRun = 0;
      if (wideRun < 3) {
        out += "—";
        wideRun += 1;
      }
    } else if (cp === 0x2800) {
      markRun = 0;
      zwjRun = 0;
      vsRun = 0;
      wideRun = 0;
      if (brailleBlankRun < 2) {
        out += ch;
        brailleBlankRun += 1;
      }
    } else if (cp === 0x200d) {
      wideRun = 0;
      brailleBlankRun = 0;
      if (zwjRun < 1) {
        out += ch;
        zwjRun += 1;
      }
    } else if (cp === 0xfe0e || cp === 0xfe0f) {
      wideRun = 0;
      brailleBlankRun = 0;
      if (vsRun < 1) {
        out += ch;
        vsRun += 1;
      }
    } else if (COMBINING_MARK_RE.test(ch)) {
      wideRun = 0;
      brailleBlankRun = 0;
      if (markRun < 2) {
        out += ch;
        markRun += 1;
      }
    } else {
      out += ch;
      markRun = 0;
      zwjRun = 0;
      vsRun = 0;
      wideRun = 0;
      brailleBlankRun = 0;
    }

    i += step;
  }
  if (shift) shift[len] = out.length;

  if (!shift || entities.length === 0) {
    return { text: out, entities: entities as T[] };
  }

  const remapped: T[] = [];
  for (const entity of entities) {
    const start = Math.max(0, Math.min(len, entity.offset));
    const end = Math.max(start, Math.min(len, entity.offset + entity.length));
    const nextOffset = shift[start];
    const nextLen = shift[end] - nextOffset;
    if (nextLen > 0) {
      remapped.push({ ...entity, offset: nextOffset, length: nextLen });
    }
  }
  return { text: out, entities: remapped };
}

function isShortDisplayDecorativeAllowed(cp: number): boolean {
  // Preserve legitimate decorative title brackets (꧁ ꧂) and Egyptian Hieroglyphs (𓂀 𓆣)
  // in short display names while still capping repeats/total count to prevent floods.
  return cp === 0xa9c1 || cp === 0xa9c2 || (cp >= 0x13000 && cp <= 0x1342f);
}

function isOrnamentalFrameGlyph(cp: number): boolean {
  return cp === 0xa9c1 || cp === 0xa9c2;
}

function isLoneSurrogateCodeUnit(cu: number): boolean {
  return cu >= 0xd800 && cu <= 0xdfff;
}

function hasLoneSurrogate(segment: string): boolean {
  for (let i = 0; i < segment.length; i++) {
    const cu = segment.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = segment.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return true;
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const INCB_CONSONANT_RE = new RegExp(INCB_CONSONANT, "u");
const INCB_EXTEND_RE = new RegExp(INCB_EXTEND, "u");
const INCB_LINKER_RE = new RegExp(INCB_LINKER, "u");

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

// Unicode UAX #29 GB6–GB8, including extended Korean Jamo and precomposed
// LV/LVT syllables. Keep equivalent rules in the built-in text-tools sandbox.
function hangulType(cp: number): "L" | "V" | "T" | "LV" | "LVT" | "" {
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0xa960 && cp <= 0xa97c)) return "L";
  if ((cp >= 0x1160 && cp <= 0x11a7) || (cp >= 0xd7b0 && cp <= 0xd7c6)) return "V";
  if ((cp >= 0x11a8 && cp <= 0x11ff) || (cp >= 0xd7cb && cp <= 0xd7fb)) return "T";
  if (cp >= 0xac00 && cp <= 0xd7a3) return (cp - 0xac00) % 28 === 0 ? "LV" : "LVT";
  return "";
}

function joinsHangul(prev: number, cp: number): boolean {
  const a = hangulType(prev), b = hangulType(cp);
  return (a === "L" && (b === "L" || b === "V" || b === "LV" || b === "LVT")) ||
    ((a === "LV" || a === "V") && (b === "V" || b === "T")) ||
    ((a === "LVT" || a === "T") && b === "T");
}

export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (GRAPHEME_SEGMENTER) {
    return Array.from(GRAPHEME_SEGMENTER.segment(text), (part) => part.segment);
  }
  const points = Array.from(text);
  const graphemes: string[] = [];
  let regionalIndicators = 0;
  // GB11 state: 0 = none, 1 = Extended_Pictographic Extend*, 2 = Extended_Pictographic Extend* ZWJ
  let extPicState = 0;
  // GB9c: 1 = consonant, 2 = consonant followed by at least one linker.
  let incbState = 0;
  let prevCp = -1;
  for (const point of points) {
    const cp = point.codePointAt(0)!;
    const isRegionalIndicator = cp >= 0x1f1e6 && cp <= 0x1f1ff;
    const isEmojiModifier = cp >= 0x1f3fb && cp <= 0x1f3ff;
    const isTag = cp >= 0xe0020 && cp <= 0xe007f;
    const incbConsonant = INCB_CONSONANT_RE.test(point);
    const incbLinker = INCB_LINKER_RE.test(point);
    const incbExtend = INCB_EXTEND_RE.test(point);
    const isExtend =
      (incbExtend && cp !== 0x200d) ||
      incbLinker ||
      COMBINING_MARK_RE.test(point) ||
      isEmojiModifier ||
      isTag ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef) ||
      cp === 0x20e3 ||
      cp === 0x200c;
    const isZwj = cp === 0x200d;
    const isExtPic = EXTENDED_PICTOGRAPHIC_RE.test(point);
    const isCrlf = prevCp === 0x0d && cp === 0x0a;
    if (
      graphemes.length > 0 &&
      (isCrlf ||
        joinsHangul(prevCp, cp) ||
        isExtend ||
        isZwj ||
        (extPicState === 2 && isExtPic) ||
        (incbState === 2 && incbConsonant) ||
        (isRegionalIndicator && regionalIndicators % 2 === 1))
    ) {
      graphemes[graphemes.length - 1] += point;
    } else {
      graphemes.push(point);
    }
    if (isExtPic) extPicState = 1;
    else if (isExtend) extPicState = extPicState === 1 ? 1 : 0;
    else if (isZwj) extPicState = extPicState === 1 ? 2 : 0;
    else extPicState = 0;
    if (incbConsonant) incbState = 1;
    else if (incbLinker) incbState = incbState ? 2 : 0;
    else if (!incbExtend) incbState = 0;
    if (isRegionalIndicator) regionalIndicators += 1;
    else regionalIndicators = 0;
    prevCp = cp;
  }
  return graphemes;
}

function sanitizeShortLabelText(raw: string): string {
  const len = raw.length;
  let out = "";
  let markRun = 0;
  let zwjRun = 0;
  let vsRun = 0;
  let wideRun = 0;
  let brailleBlankRun = 0;
  let lastDecorativeCp = -1;
  let decorativeRun = 0;
  let decorativeTotal = 0;

  let i = 0;
  while (i < len) {
    const cp = raw.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = raw.slice(i, i + step);

    // Strip any lone UTF-16 surrogates so initials/labels never carry broken halves.
    if (step === 1 && isLoneSurrogateCodeUnit(cp)) {
      i += 1;
      continue;
    }

    if (isControlOrZeroWidth(cp)) {
      i += step;
      continue;
    }

    if (isShortDisplayDecorativeAllowed(cp)) {
      markRun = 0;
      zwjRun = 0;
      vsRun = 0;
      wideRun = 0;
      brailleBlankRun = 0;
      decorativeRun = cp === lastDecorativeCp ? decorativeRun + 1 : 1;
      lastDecorativeCp = cp;
      if (decorativeRun <= 2 && decorativeTotal < 6) {
        out += ch;
        decorativeTotal += 1;
      }
      i += step;
      continue;
    }

    lastDecorativeCp = -1;
    decorativeRun = 0;

    if (isOversizedGlyph(cp)) {
      markRun = 0;
      zwjRun = 0;
      vsRun = 0;
      brailleBlankRun = 0;
      if (wideRun < 3) {
        out += "□";
        wideRun += 1;
      }
    } else if (isWideDash(cp)) {
      markRun = 0;
      zwjRun = 0;
      vsRun = 0;
      brailleBlankRun = 0;
      if (wideRun < 3) {
        out += "—";
        wideRun += 1;
      }
    } else if (cp === 0x2800) {
      markRun = 0;
      zwjRun = 0;
      vsRun = 0;
      wideRun = 0;
      if (brailleBlankRun < 2) {
        out += ch;
        brailleBlankRun += 1;
      }
    } else if (cp === 0x200d) {
      wideRun = 0;
      brailleBlankRun = 0;
      if (zwjRun < 1) {
        out += ch;
        zwjRun += 1;
      }
    } else if (cp === 0xfe0e || cp === 0xfe0f) {
      wideRun = 0;
      brailleBlankRun = 0;
      if (vsRun < 1) {
        out += ch;
        vsRun += 1;
      }
    } else if (COMBINING_MARK_RE.test(ch)) {
      wideRun = 0;
      brailleBlankRun = 0;
      if (markRun < 2) {
        out += ch;
        markRun += 1;
      }
    } else {
      out += ch;
      markRun = 0;
      zwjRun = 0;
      vsRun = 0;
      wideRun = 0;
      brailleBlankRun = 0;
    }

    i += step;
  }

  return out;
}

/**
 * Dedicated short display-name sanitizer (preserves legitimate decorative title
 * signs like `꧁Имя꧂` and `𓂀𓆣` with strict repeat/count caps while stripping
 * controls, bidi overrides, Zalgo stacks, lone surrogates, and cuneiform/ligature floods).
 * Does NOT alter message sanitization or entity offsets.
 */
export function sanitizeDisplayLabel(raw: string): string {
  if (!raw) return "";
  if (!unicodeShieldEnabled) {
    return raw.replace(NON_SPACE_ASCII_CONTROL_RE, "").replace(TAB_NEWLINE_RE, " ");
  }
  const collapsed = raw
    .replace(BIDI_CONTROL_RE, "")
    .replace(NON_SPACE_ASCII_CONTROL_RE, "")
    .replace(TAB_NEWLINE_RE, " ")
    .replace(BRAILLE_BLANK_RUN_RE, " ");
  if (!hasZalgoOrControl(collapsed) && !hasLoneSurrogate(collapsed)) {
    return collapsed;
  }
  return sanitizeShortLabelText(collapsed);
}

/**
 * Extracts a safe first printable grapheme cluster for avatar initials using
 * Intl.Segmenter (with surrogate-safe fallback). Keeps ZWJ sequences, variation
 * selectors, skin-tone modifiers, flag pairs, and combining diacritics intact,
 * skips invisible/control/placeholder/frame clusters, and bounds uppercase expansion.
 */
export function safeInitial(title: string): string {
  const clean = sanitizeDisplayLabel(title).trim();
  for (const grapheme of splitGraphemes(clean)) {
    if (!grapheme || hasLoneSurrogate(grapheme)) continue;
    const hasPrintableBase = Array.from(grapheme).some((cp) => {
      const code = cp.codePointAt(0)!;
      return cp !== "□" && !isOrnamentalFrameGlyph(code) && !NON_BASE_CHAR_RE.test(cp);
    });
    if (!hasPrintableBase) continue;
    const upper = grapheme.toUpperCase();
    return splitGraphemes(upper).length <= 1 ? upper : grapheme;
  }
  return "?";
}

/** Strips Zalgo towers, zero-width/filler floods, and bidi controls in O(N). */
export function stripZalgo(text: string): string {
  return sanitizeTextWithEntities(text, EMPTY_ENTITIES).text;
}
