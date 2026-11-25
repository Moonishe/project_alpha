// Per-computer preferences: remembered in localStorage, read reactively by
// the components that need them.

import { refreshAllGlass } from "./liquidGlass/optics";

const KEY = "oxigram.settings";

export type TextSize = "small" | "normal" | "large";
export type GlassTier = "realistic" | "natural" | "soft";
export type Atmosphere = "classic" | "aurora" | "amber";
export type FolderPosition = "top" | "side";
export const ACCENT_PALETTES = ["glacier", "emerald", "violet", "amber", "rose", "graphite"] as const;
export type AccentPalette = (typeof ACCENT_PALETTES)[number];
export const BUBBLE_RADII = ["rounded", "modern", "compact"] as const;
export type BubbleRadius = (typeof BUBBLE_RADII)[number];
export const LIST_DENSITIES = ["comfortable", "compact"] as const;
export type ListDensity = (typeof LIST_DENSITIES)[number];
export type UndoSendMode = "delayed" | "revoke";
export const CHAT_WEEKDAY_MODES = ["off", "long", "short", "iso"] as const;
export type ChatWeekdayMode = (typeof CHAT_WEEKDAY_MODES)[number];
export const LINK_GUARD_MODES = ["off", "warn", "strict"] as const;
export type LinkGuardMode = (typeof LINK_GUARD_MODES)[number];
export type NeuralMoveDir = "up" | "down" | "left" | "right" | "none";
export type NeuralGlowColor = "iridescent" | "accent" | "cyan" | "violet";
export type NeuralCursorStyle = "orb" | "bar" | "underline" | "dot" | "none";

export type NeuralTypingSettings = {
  enabled: boolean;
  preset: number;
  cps: number;
  maxSec: number;
  glyphMs: number;
  blurLevel: number;
  moveDir: NeuralMoveDir;
  movePx: number;
  spring: number;
  scaleFrom: number;
  rotateDeg: number;
  scramble: boolean;
  glow: number;
  glowColor: NeuralGlowColor;
  byWords: boolean;
  cursorStyle: NeuralCursorStyle;
  cursorBlink: boolean;
  jitter: number;
  punctPause: boolean;
  onlyPrivate: boolean;
  animateIncoming: boolean;
  animateOutgoing: boolean;
  growBubble: boolean;
  maxActive: number;
};

type Stored = {
  textSize: TextSize;
  // What costs memory and traffic, each switchable in "Экономия памяти".
  /** GIFs and video stickers loop in place. */
  autoplayGifs: boolean;
  /** Profile photos; off shows the coloured letter only. */
  avatars: boolean;
  /** Pictures in chats load by themselves; off loads one on a click. */
  autoloadImages: boolean;
  /** Custom (premium) emoji reactions are drawn as pictures. */
  customEmoji: boolean;
  /** The chats at the top get their messages fetched ahead of time. */
  prefetchChats: boolean;
  // Visual texture & UI layout preferences.
  highQuality: boolean;
  glassTier: GlassTier;
  touchGlow: boolean;
  atmosphere: Atmosphere;
  folderPosition: FolderPosition;
  accentPalette: AccentPalette;
  bubbleRadius: BubbleRadius;
  listDensity: ListDensity;
  // Chat & media ergonomics.
  antiSpamCollapse: boolean;
  avatarInDm: boolean;
  hideDmHeaderAvatar: boolean;
  showBirthdaysPill: boolean;
  // Voice/round transcription via Groq Whisper.
  groqApiKey: string;
  groqModel: string;
  groqLanguage: string;
  // Wave 6: Plugins & Polish.
  showReadTimeUnderMessage: boolean;
  defaultJpegQuality: number;
  undoSendEnabled: boolean;
  undoSendSeconds: number;
  undoSendMode: UndoSendMode;
  roundClientBadge: boolean;
  roundClientDetails: boolean;
  showForwardCount: boolean;
  autoArchiveEnabled: boolean;
  autoArchiveMuted: boolean;
  autoArchiveNonContacts: boolean;
  autoArchiveBots: boolean;
  autoArchiveInactive: boolean;
  autoArchiveInactiveHours: number;
  autoArchiveSkipPinned: boolean;
  autoArchiveSkipUnread: boolean;
  autoArchiveOnlyPrivate: boolean;
  adBlockEnabled: boolean;
  adBlockKeywords: string;
  adBlockWhitelist: number[];
  localChannelsAutoCheck: boolean;
  localChannelsIntervalMin: number;
  localChannelsBarButton: boolean;
  localChannelsJoinButton: boolean;
  localChannelsNotify: boolean;
  neuralTyping: NeuralTypingSettings;
  // Wave 1.1: Plugin parity & scaling.
  chatWeekdayMode: ChatWeekdayMode;
  autoUpdateTrackingFilter: boolean;
  textScalePct: number;
  sendImagesCompressed: boolean;
  rememberImageCompression: boolean;
  linkGuardMode: LinkGuardMode;
  linkGuardAllowlist: string[];
  cleanUrlsOnSend: boolean;
  scamRegistryEnabled: boolean;
  floatingRoundVideo: boolean;
  floatingRoundScale: number;
};

const DEFAULT_NEURAL_TYPING: NeuralTypingSettings = {
  enabled: true,
  preset: 0,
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
  glow: 0.78,
  glowColor: "iridescent",
  byWords: false,
  cursorStyle: "orb",
  cursorBlink: true,
  jitter: 0.15,
  punctPause: true,
  onlyPrivate: false,
  animateIncoming: true,
  animateOutgoing: true,
  growBubble: true,
  maxActive: 6,
};

const DEFAULTS: Stored = {
  textSize: "normal",
  autoplayGifs: true,
  avatars: true,
  autoloadImages: true,
  customEmoji: false,
  prefetchChats: true,
  highQuality: true,
  glassTier: "realistic",
  touchGlow: true,
  atmosphere: "aurora",
  folderPosition: "side",
  accentPalette: "glacier",
  bubbleRadius: "rounded",
  listDensity: "comfortable",
  antiSpamCollapse: true,
  avatarInDm: true,
  hideDmHeaderAvatar: false,
  showBirthdaysPill: true,
  groqApiKey: "",
  groqModel: "whisper-large-v3-turbo",
  groqLanguage: "ru",
  showReadTimeUnderMessage: true,
  defaultJpegQuality: 88,
  undoSendEnabled: false,
  undoSendSeconds: 5,
  undoSendMode: "delayed",
  roundClientBadge: true,
  roundClientDetails: true,
  showForwardCount: true,
  autoArchiveEnabled: false,
  autoArchiveMuted: false,
  autoArchiveNonContacts: false,
  autoArchiveBots: false,
  autoArchiveInactive: true,
  autoArchiveInactiveHours: 168,
  autoArchiveSkipPinned: true,
  autoArchiveSkipUnread: true,
  autoArchiveOnlyPrivate: false,
  adBlockEnabled: true,
  adBlockKeywords: "",
  adBlockWhitelist: [],
  localChannelsAutoCheck: true,
  localChannelsIntervalMin: 5,
  localChannelsBarButton: false,
  localChannelsJoinButton: true,
  localChannelsNotify: true,
  neuralTyping: { ...DEFAULT_NEURAL_TYPING },
  chatWeekdayMode: "off",
  autoUpdateTrackingFilter: true,
  textScalePct: 100,
  sendImagesCompressed: true,
  rememberImageCompression: false,
  linkGuardMode: "warn",
  linkGuardAllowlist: [],
  cleanUrlsOnSend: false,
  scamRegistryEnabled: false,
  floatingRoundVideo: false,
  floatingRoundScale: 130,
};

const SIZES: readonly TextSize[] = ["small", "normal", "large"];
const GLASS_TIERS: readonly GlassTier[] = ["realistic", "natural", "soft"];
const ATMOSPHERES: readonly Atmosphere[] = ["classic", "aurora", "amber"];
const FOLDER_POSITIONS: readonly FolderPosition[] = ["top", "side"];
const UNDO_MODES: readonly UndoSendMode[] = ["delayed", "revoke"];
const NEURAL_MOVE_DIRS: readonly NeuralMoveDir[] = ["up", "down", "left", "right", "none"];
const NEURAL_GLOW_COLORS: readonly NeuralGlowColor[] = ["iridescent", "accent", "cyan", "violet"];
const NEURAL_CURSOR_STYLES: readonly NeuralCursorStyle[] = ["orb", "bar", "underline", "dot", "none"];

const BOOL_KEYS = [
  "autoplayGifs",
  "avatars",
  "autoloadImages",
  "customEmoji",
  "prefetchChats",
  "highQuality",
  "touchGlow",
  "antiSpamCollapse",
  "avatarInDm",
  "hideDmHeaderAvatar",
  "showBirthdaysPill",
  "showReadTimeUnderMessage",
  "undoSendEnabled",
  "roundClientBadge",
  "roundClientDetails",
  "showForwardCount",
  "autoArchiveEnabled",
  "autoArchiveMuted",
  "autoArchiveNonContacts",
  "autoArchiveBots",
  "autoArchiveInactive",
  "autoArchiveSkipPinned",
  "autoArchiveSkipUnread",
  "autoArchiveOnlyPrivate",
  "adBlockEnabled",
  "localChannelsAutoCheck",
  "localChannelsBarButton",
  "localChannelsJoinButton",
  "localChannelsNotify",
  "autoUpdateTrackingFilter",
  "sendImagesCompressed",
  "rememberImageCompression",
  "cleanUrlsOnSend",
  "scamRegistryEnabled",
  "floatingRoundVideo",
] as const;

function pickEnum<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  return typeof raw === "string" && (allowed as readonly string[]).includes(raw)
    ? (raw as T)
    : fallback;
}

function pickNum(raw: unknown, min: number, max: number, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.min(max, Math.max(min, raw)) : fallback;
}

function loadNeuralTyping(raw: unknown): NeuralTypingSettings {
  const out: NeuralTypingSettings = { ...DEFAULT_NEURAL_TYPING };
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  for (const key of [
    "enabled",
    "scramble",
    "byWords",
    "cursorBlink",
    "punctPause",
    "onlyPrivate",
    "animateIncoming",
    "animateOutgoing",
    "growBubble",
  ] as const) {
    if (typeof r[key] === "boolean") out[key] = r[key] as boolean;
  }
  out.preset = Math.round(pickNum(r.preset, 0, 20, DEFAULT_NEURAL_TYPING.preset));
  out.cps = pickNum(r.cps, 5, 300, DEFAULT_NEURAL_TYPING.cps);
  out.maxSec = pickNum(r.maxSec, 0.5, 20, DEFAULT_NEURAL_TYPING.maxSec);
  out.glyphMs = pickNum(r.glyphMs, 5, 200, DEFAULT_NEURAL_TYPING.glyphMs);
  out.blurLevel = pickNum(r.blurLevel, 0, 20, DEFAULT_NEURAL_TYPING.blurLevel);
  out.moveDir = pickEnum(r.moveDir, NEURAL_MOVE_DIRS, DEFAULT_NEURAL_TYPING.moveDir);
  out.movePx = pickNum(r.movePx, 0, 40, DEFAULT_NEURAL_TYPING.movePx);
  out.spring = pickNum(r.spring, 0, 2, DEFAULT_NEURAL_TYPING.spring);
  out.scaleFrom = pickNum(r.scaleFrom, 0.5, 1.5, DEFAULT_NEURAL_TYPING.scaleFrom);
  out.rotateDeg = pickNum(r.rotateDeg, -45, 45, DEFAULT_NEURAL_TYPING.rotateDeg);
  out.glow = pickNum(r.glow, 0, 2, DEFAULT_NEURAL_TYPING.glow);
  out.glowColor = pickEnum(r.glowColor, NEURAL_GLOW_COLORS, DEFAULT_NEURAL_TYPING.glowColor);
  out.cursorStyle = pickEnum(r.cursorStyle, NEURAL_CURSOR_STYLES, DEFAULT_NEURAL_TYPING.cursorStyle);
  out.jitter = pickNum(r.jitter, 0, 1, DEFAULT_NEURAL_TYPING.jitter);
  out.maxActive = Math.round(pickNum(r.maxActive, 1, 12, DEFAULT_NEURAL_TYPING.maxActive));
  return out;
}

const TEXT_SIZE_PCT: Record<TextSize, number> = { small: 90, normal: 100, large: 112 };

export function textSizeToPct(size: TextSize): number {
  return TEXT_SIZE_PCT[size] ?? 100;
}

export function pctToTextSize(pct: number): TextSize {
  if (pct <= 95) return "small";
  if (pct >= 106) return "large";
  return "normal";
}

function load(): Stored {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
    const out: Stored = {
      ...DEFAULTS,
      adBlockWhitelist: [...DEFAULTS.adBlockWhitelist],
      linkGuardAllowlist: [...DEFAULTS.linkGuardAllowlist],
      neuralTyping: { ...DEFAULT_NEURAL_TYPING },
    };
    // Corrupt/foreign values must not reach CSS: an unknown textSize used to
    // produce `--scale: "undefined"`, and a string boolean flipped truthiness.
    out.textSize = pickEnum(raw.textSize, SIZES, DEFAULTS.textSize);
    if (typeof raw.textScalePct === "number" && Number.isFinite(raw.textScalePct)) {
      out.textScalePct = Math.round(pickNum(raw.textScalePct, 0, 200, DEFAULTS.textScalePct));
    } else {
      out.textScalePct = textSizeToPct(out.textSize);
    }
    out.glassTier = pickEnum(raw.glassTier, GLASS_TIERS, DEFAULTS.glassTier);
    out.atmosphere = pickEnum(raw.atmosphere, ATMOSPHERES, DEFAULTS.atmosphere);
    out.folderPosition = pickEnum(raw.folderPosition, FOLDER_POSITIONS, DEFAULTS.folderPosition);
    out.accentPalette = pickEnum(raw.accentPalette, ACCENT_PALETTES, DEFAULTS.accentPalette);
    out.bubbleRadius = pickEnum(raw.bubbleRadius, BUBBLE_RADII, DEFAULTS.bubbleRadius);
    out.listDensity = pickEnum(raw.listDensity, LIST_DENSITIES, DEFAULTS.listDensity);
    out.undoSendMode = pickEnum(raw.undoSendMode, UNDO_MODES, DEFAULTS.undoSendMode);
    out.chatWeekdayMode = pickEnum(raw.chatWeekdayMode, CHAT_WEEKDAY_MODES, DEFAULTS.chatWeekdayMode);
    out.linkGuardMode = pickEnum(raw.linkGuardMode, LINK_GUARD_MODES, DEFAULTS.linkGuardMode);
    for (const key of BOOL_KEYS) {
      if (typeof raw[key] === "boolean") out[key] = raw[key] as boolean;
    }
    out.defaultJpegQuality = Math.round(pickNum(raw.defaultJpegQuality, 1, 100, DEFAULTS.defaultJpegQuality));
    out.undoSendSeconds = Math.round(pickNum(raw.undoSendSeconds, 1, 60, DEFAULTS.undoSendSeconds));
    out.autoArchiveInactiveHours = Math.round(
      pickNum(raw.autoArchiveInactiveHours, 1, 8760, DEFAULTS.autoArchiveInactiveHours),
    );
    out.localChannelsIntervalMin = Math.round(
      pickNum(raw.localChannelsIntervalMin, 1, 1440, DEFAULTS.localChannelsIntervalMin),
    );
    out.floatingRoundScale = Math.round(pickNum(raw.floatingRoundScale, 100, 200, DEFAULTS.floatingRoundScale));
    if (typeof raw.adBlockKeywords === "string" && raw.adBlockKeywords.length <= 4096) {
      out.adBlockKeywords = raw.adBlockKeywords;
    }
    if (Array.isArray(raw.adBlockWhitelist)) {
      out.adBlockWhitelist = raw.adBlockWhitelist.filter(
        (id): id is number => typeof id === "number" && Number.isFinite(id),
      );
    }
    if (Array.isArray(raw.linkGuardAllowlist)) {
      out.linkGuardAllowlist = raw.linkGuardAllowlist
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0)
        .slice(0, 500);
    }
    out.neuralTyping = loadNeuralTyping(raw.neuralTyping);
    if (typeof raw.groqApiKey === "string" && raw.groqApiKey.length <= 256) {
      out.groqApiKey = raw.groqApiKey.trim();
    }
    if (
      typeof raw.groqModel === "string" &&
      raw.groqModel.trim().length > 0 &&
      raw.groqModel.trim().length <= 128
    ) {
      out.groqModel = raw.groqModel.trim();
    }
    if (typeof raw.groqLanguage === "string" && raw.groqLanguage.trim().length <= 16) {
      out.groqLanguage = raw.groqLanguage.trim();
    }
    return out;
  } catch {
    return {
      ...DEFAULTS,
      adBlockWhitelist: [...DEFAULTS.adBlockWhitelist],
      linkGuardAllowlist: [...DEFAULTS.linkGuardAllowlist],
      neuralTyping: { ...DEFAULT_NEURAL_TYPING },
    };
  }
}

export const settings = $state<Stored>(load());

/** Applies the text size to the whole interface. */
export function applyTextSize() {
  const rawPct =
    typeof settings.textScalePct === "number" && Number.isFinite(settings.textScalePct)
      ? settings.textScalePct
      : textSizeToPct(pickEnum(settings.textSize, SIZES, DEFAULTS.textSize));
  const pct = Math.max(0, Math.min(200, Math.round(rawPct)));
  const textScale = pct >= 50 ? pct / 100 : 0.35 + (pct / 50) * 0.15;
  const textScaleStr = String(Number(textScale.toFixed(4)));
  const uiScaleStr = String(Number(Math.max(0.85, Math.min(1.35, pct / 100)).toFixed(4)));
  const style = document.documentElement.style;
  style.setProperty("--scale", textScaleStr);
  style.setProperty("--text-scale", textScaleStr);
  style.setProperty("--ui-scale", uiScaleStr);
}

/** Applies visual texture, glow, atmosphere, and folder layout attributes to `:root`. */
export function applyVisualSettings() {
  const ds = document.documentElement.dataset;
  ds.hq = settings.highQuality ? "true" : "false";
  ds.glass = pickEnum(settings.glassTier, GLASS_TIERS, DEFAULTS.glassTier);
  ds.touchGlow = settings.touchGlow ? "true" : "false";
  ds.atmosphere = pickEnum(settings.atmosphere, ATMOSPHERES, DEFAULTS.atmosphere);
  ds.folders = pickEnum(settings.folderPosition, FOLDER_POSITIONS, DEFAULTS.folderPosition);
  ds.accent = pickEnum(settings.accentPalette, ACCENT_PALETTES, DEFAULTS.accentPalette);
  const radius = pickEnum(settings.bubbleRadius, BUBBLE_RADII, DEFAULTS.bubbleRadius);
  document.documentElement.style.setProperty(
    "--bubble-radius",
    radius === "compact" ? "10px" : radius === "modern" ? "14px" : "18px",
  );
  ds.density = pickEnum(settings.listDensity, LIST_DENSITIES, DEFAULTS.listDensity);
  refreshAllGlass();
}

export function saveSettings() {
  applyTextSize();
  applyVisualSettings();
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // Kept for this session only.
  }
}
