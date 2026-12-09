import type {
  NeuralCursorStyle,
  NeuralGlowColor,
  NeuralMoveDir,
  NeuralScrambleScript,
  NeuralTypingSettings,
} from "./settings.svelte";

export type NeuralPreset = {
  id: number;
  name: string;
  patch: Partial<NeuralTypingSettings>;
};

export const NEURAL_PRESETS: readonly NeuralPreset[] = [
  {
    id: 0,
    name: "Нейросеть",
    patch: {
      cps: 52,
      maxSec: 4.5,
      glyphMs: 28,
      blurLevel: 5,
      moveDir: "up",
      movePx: 8,
      spring: 0.72,
      scaleFrom: 0.92,
      rotateDeg: 0,
      scramble: false,
      scrambleScript: "cyber",
      glow: 0.78,
      glowColor: "iridescent",
      byWords: false,
      cursorStyle: "orb",
      cursorBlink: true,
      jitter: 0.15,
      punctPause: true,
    },
  },
  {
    id: 1,
    name: "Печатная машинка",
    patch: {
      cps: 34,
      maxSec: 5.5,
      glyphMs: 18,
      blurLevel: 0,
      moveDir: "none",
      movePx: 0,
      spring: 0.25,
      scaleFrom: 1,
      rotateDeg: 0,
      scramble: false,
      scrambleScript: "cyber",
      glow: 0.15,
      glowColor: "accent",
      byWords: false,
      cursorStyle: "bar",
      cursorBlink: true,
      jitter: 0.28,
      punctPause: true,
    },
  },
  {
    id: 2,
    name: "Волна",
    patch: {
      cps: 48,
      maxSec: 4.5,
      glyphMs: 32,
      blurLevel: 3,
      moveDir: "up",
      movePx: 10,
      spring: 0.85,
      scaleFrom: 0.88,
      rotateDeg: 0,
      scramble: false,
      scrambleScript: "cyber",
      glow: 0.65,
      glowColor: "cyan",
      byWords: false,
      cursorStyle: "orb",
      cursorBlink: true,
      jitter: 0.08,
      punctPause: false,
    },
  },
  {
    id: 3,
    name: "Всплытие",
    patch: {
      cps: 46,
      maxSec: 4.5,
      glyphMs: 30,
      blurLevel: 4,
      moveDir: "up",
      movePx: 12,
      spring: 0.75,
      scaleFrom: 0.9,
      rotateDeg: 0,
      scramble: false,
      scrambleScript: "cyber",
      glow: 0.5,
      glowColor: "accent",
      byWords: false,
      cursorStyle: "dot",
      cursorBlink: true,
      jitter: 0.1,
      punctPause: true,
    },
  },
  {
    id: 4,
    name: "Падение",
    patch: {
      cps: 46,
      maxSec: 4.5,
      glyphMs: 30,
      blurLevel: 4,
      moveDir: "down",
      movePx: 12,
      spring: 0.78,
      scaleFrom: 1.08,
      rotateDeg: 0,
      scramble: false,
      scrambleScript: "cyber",
      glow: 0.5,
      glowColor: "violet",
      byWords: false,
      cursorStyle: "underline",
      cursorBlink: true,
      jitter: 0.1,
      punctPause: true,
    },
  },
  {
    id: 5,
    name: "Туман",
    patch: {
      cps: 40,
      maxSec: 5.0,
      glyphMs: 40,
      blurLevel: 9,
      moveDir: "none",
      movePx: 2,
      spring: 0.45,
      scaleFrom: 0.96,
      rotateDeg: 0,
      scramble: false,
      scrambleScript: "cyber",
      glow: 0.7,
      glowColor: "cyan",
      byWords: false,
      cursorStyle: "orb",
      cursorBlink: false,
      jitter: 0.05,
      punctPause: true,
    },
  },
  {
    id: 6,
    name: "Вихрь",
    patch: {
      cps: 54,
      maxSec: 4.0,
      glyphMs: 28,
      blurLevel: 4,
      moveDir: "left",
      movePx: 10,
      spring: 0.88,
      scaleFrom: 0.84,
      rotateDeg: 14,
      scramble: false,
      scrambleScript: "cyber",
      glow: 0.75,
      glowColor: "iridescent",
      byWords: false,
      cursorStyle: "orb",
      cursorBlink: true,
      jitter: 0.12,
      punctPause: false,
    },
  },
  {
    id: 7,
    name: "Расшифровка",
    patch: {
      cps: 50,
      maxSec: 4.5,
      glyphMs: 30,
      blurLevel: 2,
      moveDir: "none",
      movePx: 0,
      spring: 0.55,
      scaleFrom: 0.96,
      rotateDeg: 0,
      scramble: true,
      scrambleScript: "cyber",
      glow: 0.82,
      glowColor: "cyan",
      byWords: false,
      cursorStyle: "bar",
      cursorBlink: true,
      jitter: 0.18,
      punctPause: true,
    },
  },
  {
    id: 8,
    name: "Свечение",
    patch: {
      cps: 48,
      maxSec: 4.5,
      glyphMs: 34,
      blurLevel: 6,
      moveDir: "up",
      movePx: 4,
      spring: 0.65,
      scaleFrom: 0.95,
      rotateDeg: 0,
      scramble: false,
      scrambleScript: "cyber",
      glow: 1.0,
      glowColor: "iridescent",
      byWords: false,
      cursorStyle: "orb",
      cursorBlink: true,
      jitter: 0.1,
      punctPause: true,
    },
  },
  {
    id: 9,
    name: "По словам",
    patch: {
      cps: 36,
      maxSec: 4.5,
      glyphMs: 42,
      blurLevel: 5,
      moveDir: "up",
      movePx: 9,
      spring: 0.74,
      scaleFrom: 0.92,
      rotateDeg: 0,
      scramble: false,
      scrambleScript: "cyber",
      glow: 0.68,
      glowColor: "iridescent",
      byWords: true,
      cursorStyle: "orb",
      cursorBlink: true,
      jitter: 0.1,
      punctPause: true,
    },
  },
  {
    id: 11,
    name: "Эллада",
    patch: {
      cps: 38,
      maxSec: 5.2,
      glyphMs: 36,
      blurLevel: 3,
      moveDir: "up",
      movePx: 5,
      spring: 0.68,
      scaleFrom: 0.94,
      rotateDeg: 0,
      scramble: true,
      scrambleScript: "hellas",
      glow: 0.84,
      glowColor: "marble",
      byWords: false,
      cursorStyle: "orb",
      cursorBlink: true,
      jitter: 0.12,
      punctPause: true,
    },
  },
  {
    id: 10,
    name: "Свой",
    patch: {},
  },
];

export const CUSTOM_NEURAL_PRESET_ID = 10;
export const HELLAS_NEURAL_PRESET_ID = 11;

export function applyNeuralPreset(
  presetId: number,
  current: NeuralTypingSettings,
): NeuralTypingSettings {
  const found = NEURAL_PRESETS.find((p) => p.id === presetId);
  if (!found) return { ...current, preset: CUSTOM_NEURAL_PRESET_ID };
  return {
    ...current,
    ...found.patch,
    preset: found.id,
  };
}

export function isNeuralMotionReduced(): boolean {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root?.getAttribute("data-reduced-motion") === "true") return true;
    if (root?.getAttribute("data-eco") === "true") return true;
    if (root?.getAttribute("data-bg-idle") === "true") return true;
    if (root?.getAttribute("data-hq") === "false") return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return true;
    } catch {
      // Ignore matchMedia errors in test environments.
    }
  }
  return false;
}

let cachedGraphemeSegmenter: Intl.Segmenter | null | undefined;

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (cachedGraphemeSegmenter === undefined) {
    cachedGraphemeSegmenter =
      typeof Intl !== "undefined" && "Segmenter" in Intl
        ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
        : null;
  }
  if (cachedGraphemeSegmenter) {
    return Array.from(cachedGraphemeSegmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

export function tokenizeNeuralText(text: string, byWords: boolean): string[] {
  if (!text) return [];
  if (byWords) {
    // Keep spaces attached to the preceding word so wrapping stays natural.
    return text.match(/\S+\s*|\s+/g) ?? [text];
  }
  return splitGraphemes(text);
}

export type NeuralWordGroup = {
  kind: "word" | "space";
  items: Array<{ tok: string; index: number }>;
};

export function groupTokensIntoWords(tokens: readonly string[]): NeuralWordGroup[] {
  const groups: NeuralWordGroup[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    const kind: NeuralWordGroup["kind"] = /^\s+$/.test(tok) ? "space" : "word";
    const prev = groups[groups.length - 1];
    if (prev && prev.kind === kind) {
      prev.items.push({ tok, index: i });
    } else {
      groups.push({ kind, items: [{ tok, index: i }] });
    }
  }
  return groups;
}

const CIPHER_GLYPHS = "░▒▓アイウエオカキクケコ0123456789#$%&*+";

// Classical, archaic epigraphic (Ϙ Ϡ Ϝ), and polytonic Ancient Greek letters — 100% present in Windows Segoe UI.
export const HELLAS_UPPER_GLYPHS = "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩϘϠϜ";
export const HELLAS_LOWER_GLYPHS = "αβγδεζηθικλμνξοπρστυφχψωἀἁἐἔἠἥἰἴὀὄὐὕὠὤᾶῆῖῦῶ";

const UNICODE_LETTER_RE = /\p{L}/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

export function cipherGlyphAt(index: number, tick: number): string {
  const idx = Math.abs(index * 7 + tick * 13) % CIPHER_GLYPHS.length;
  return CIPHER_GLYPHS[idx] ?? "*";
}

function isLetterGrapheme(grapheme: string): boolean {
  return Boolean(grapheme) && UNICODE_LETTER_RE.test(grapheme) && !EXTENDED_PICTOGRAPHIC_RE.test(grapheme);
}

/** True when a token contains at least one transliterable script letter (even if paired with emoji/punctuation). */
export function isTransliterableLetter(token: string): boolean {
  if (!token || !UNICODE_LETTER_RE.test(token)) return false;
  if (!EXTENDED_PICTOGRAPHIC_RE.test(token)) return true;
  return splitGraphemes(token).some(isLetterGrapheme);
}

function mapSingleLetterToHellas(grapheme: string, index: number, step: number): string {
  if (!isLetterGrapheme(grapheme)) return grapheme;
  const isUpper = grapheme === grapheme.toUpperCase() && grapheme !== grapheme.toLowerCase();
  const pool = isUpper ? HELLAS_UPPER_GLYPHS : HELLAS_LOWER_GLYPHS;
  const seed = grapheme.codePointAt(0) ?? 0;
  const idx = Math.abs(seed * 5 + index * 11 + step * 7) % pool.length;
  return pool[idx] ?? "α";
}

/** Maps a single grapheme or word token into case-matched Ancient Greek glyphs, keeping punctuation & ZWJ emoji intact. */
export function hellasGlyphFor(token: string, index: number, step: number): string {
  if (!token || !isTransliterableLetter(token)) return token;
  const graphemes = splitGraphemes(token);
  if (graphemes.length === 1) {
    return mapSingleLetterToHellas(graphemes[0] ?? token, index, step);
  }
  let out = "";
  for (let i = 0; i < graphemes.length; i += 1) {
    out += mapSingleLetterToHellas(graphemes[i] ?? "", index + i * 3, step);
  }
  return out;
}

export type HellasMorphState = {
  stage: "greek" | "morph" | "done";
  progress: number;
  glyphStep: number;
};

/** Computes Ancient Greek hold + smooth cross-morph progress (`0..1`) for a revealed token. */
export function hellasMorphProgress(
  elapsedMs: number,
  holdMs: number,
  morphMs: number,
): HellasMorphState {
  const safeHold = Math.max(40, Number.isFinite(holdMs) ? holdMs : 300);
  const safeMorph = Math.max(60, Number.isFinite(morphMs) ? morphMs : 300);
  const t = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  if (t < safeHold) {
    return {
      stage: "greek",
      progress: 0,
      glyphStep: Math.floor(t / 135),
    };
  }
  const morphElapsed = t - safeHold;
  if (morphElapsed < safeMorph) {
    const u = Math.max(0, Math.min(1, morphElapsed / safeMorph));
    // Smoothstep easing for gentle optical transition from Ancient Greek to final text.
    const progress = u * u * (3 - 2 * u);
    return {
      stage: "morph",
      progress,
      glyphStep: Math.floor(safeHold / 135),
    };
  }
  return { stage: "done", progress: 1, glyphStep: 0 };
}

export function isHellasScramble(cfg: Pick<NeuralTypingSettings, "scramble" | "scrambleScript">): boolean {
  return Boolean(cfg.scramble && (cfg.scrambleScript as NeuralScrambleScript | undefined) === "hellas");
}

export function effectiveCps(tokenCount: number, cfg: NeuralTypingSettings): number {
  const baseCps = cfg.byWords ? Math.max(4, cfg.cps / 4.2) : Math.max(8, cfg.cps);
  const maxSec = Math.max(0.4, cfg.maxSec);
  const minNeeded = tokenCount / maxSec;
  return Math.max(baseCps, minNeeded);
}

export function tokenDelayMs(
  token: string,
  cps: number,
  cfg: NeuralTypingSettings,
  index: number,
): number {
  let delay = 1000 / Math.max(1, cps);
  if (cfg.punctPause && /[.!?;:,\n]/.test(token)) {
    delay *= /[.!?\n]/.test(token) ? 2.4 : 1.6;
  }
  if (cfg.jitter > 0) {
    // Deterministic pseudo-random jitter in [-jitter, +jitter].
    const hash = Math.sin((index + 1) * 12.9898) * 43758.5453;
    const frac = hash - Math.floor(hash);
    const factor = 1 + (frac * 2 - 1) * Math.min(0.6, cfg.jitter);
    delay *= Math.max(0.35, factor);
  }
  return delay;
}

export function moveOffset(
  dir: NeuralMoveDir,
  px: number,
  _index: number,
): { x: number; y: number } {
  switch (dir) {
    case "up":
      return { x: 0, y: px };
    case "down":
      return { x: 0, y: -px };
    case "left":
      return { x: px, y: 0 };
    case "right":
      return { x: -px, y: 0 };
    default:
      return { x: 0, y: 0 };
  }
}

export function glowPalette(color: NeuralGlowColor): { primary: string; secondary: string } {
  switch (color) {
    case "cyan":
      return { primary: "rgb(82 224 255 / 68%)", secondary: "rgb(56 178 255 / 38%)" };
    case "violet":
      return { primary: "rgb(186 142 255 / 68%)", secondary: "rgb(138 92 246 / 38%)" };
    case "accent":
      return { primary: "var(--accent)", secondary: "color-mix(in srgb, var(--accent) 45%, transparent)" };
    case "marble":
      return { primary: "rgb(236 202 132 / 74%)", secondary: "rgb(154 206 255 / 46%)" };
    case "iridescent":
    default:
      return { primary: "rgb(110 220 255 / 70%)", secondary: "rgb(186 142 255 / 48%)" };
  }
}

export function cursorGlyph(style: NeuralCursorStyle): string {
  switch (style) {
    case "bar":
      return "▍";
    case "underline":
      return "▁";
    case "dot":
      return "●";
    default:
      return "";
  }
}
