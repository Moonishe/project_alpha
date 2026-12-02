// Per-computer preferences: remembered in localStorage, read reactively by
// the components that need them.

import { refreshAllGlass } from "./liquidGlass/optics";
import { ICON_PACKS, type IconPack } from "./iconPacks";
import { resolveDesktopIcon, syncDesktopAppearance } from "./desktopAppearance";
import { HIDE_PHONE_MODES, type HidePhoneMode } from "./phoneMask";
import { PLUGIN_PROTECTION_LEVELS, type PluginProtectionLevel } from "./plugins/types";
import { NOTIFY_SOUND_PRESETS, type NotifySoundPreset } from "./notifySound";
import { setUnicodeShieldEnabled } from "./textSanitize";

const KEY = "kyus.settings";

export type TextSize = "small" | "normal" | "large";
export type GlassTier = "realistic" | "natural" | "soft";
export type Atmosphere =
  | "classic"
  | "aurora"
  | "amber"
  | "glacier"
  | "emerald"
  | "amethyst"
  | "rose"
  | "graphite"
  | "accent"
  | "fog"
  | "apricot"
  | "moss"
  | "dusk";

export const ATMOSPHERE_OPTIONS: readonly { id: Atmosphere; label: string; swatch: string }[] = [
  { id: "aurora", label: "Аврора", swatch: "linear-gradient(135deg, #2a63ad, #29a38d)" },
  { id: "classic", label: "Ночь", swatch: "linear-gradient(135deg, #1b2838, #0e1621)" },
  { id: "glacier", label: "Ледник", swatch: "linear-gradient(135deg, #9ad2ff, #567ec2)" },
  { id: "amber", label: "Янтарь", swatch: "linear-gradient(135deg, #e09c5a, #693822)" },
  { id: "emerald", label: "Изумруд", swatch: "linear-gradient(135deg, #52b788, #1b4332)" },
  { id: "amethyst", label: "Аметист", swatch: "linear-gradient(135deg, #a78bfa, #3b1d6a)" },
  { id: "rose", label: "Рубин", swatch: "linear-gradient(135deg, #f472b6, #5e1b3b)" },
  { id: "graphite", label: "Графит", swatch: "linear-gradient(135deg, #64748b, #1e293b)" },
  { id: "accent", label: "Акцент", swatch: "linear-gradient(135deg, var(--accent), var(--bg-active))" },
  { id: "fog", label: "Туман", swatch: "linear-gradient(135deg, #eef1f6, #a9b4c6)" },
  { id: "apricot", label: "Абрикос", swatch: "linear-gradient(135deg, #ffe3cc, #ee7d52)" },
  { id: "moss", label: "Мох", swatch: "linear-gradient(135deg, #e3e9d6, #5f7a52)" },
  { id: "dusk", label: "Сумерки", swatch: "linear-gradient(135deg, #8d99ae, #23253a)" },
] as const;
export type FolderPosition = "top" | "side";
export const ACCENT_PALETTES = ["glacier", "emerald", "violet", "amber", "rose", "graphite", "custom"] as const;
export type AccentPalette = (typeof ACCENT_PALETTES)[number];
export const BUBBLE_RADII = ["rounded", "modern", "compact"] as const;
export type BubbleRadius = (typeof BUBBLE_RADII)[number];
export const LIST_DENSITIES = ["comfortable", "compact"] as const;
export type ListDensity = (typeof LIST_DENSITIES)[number];
export const ICON_TINT_MODES = ["adaptive", "accent", "mono"] as const;
export type IconTintMode = (typeof ICON_TINT_MODES)[number];
export type UndoSendMode = "delayed" | "revoke";
export const CHAT_WEEKDAY_MODES = ["off", "long", "short", "iso"] as const;
export type ChatWeekdayMode = (typeof CHAT_WEEKDAY_MODES)[number];
export const LINK_GUARD_MODES = ["off", "warn", "strict"] as const;
export type LinkGuardMode = (typeof LINK_GUARD_MODES)[number];
export const OVERSCROLL_PRESETS = ["default", "minimal", "strong", "off"] as const;
export type OverscrollPreset = (typeof OVERSCROLL_PRESETS)[number];
export const CHAT_HEADER_STYLES = ["capsule", "bar"] as const;
export type ChatHeaderStyle = (typeof CHAT_HEADER_STYLES)[number];
export type NeuralMoveDir = "up" | "down" | "left" | "right" | "none";
export type NeuralGlowColor = "iridescent" | "accent" | "cyan" | "violet";
export type NeuralCursorStyle = "orb" | "bar" | "underline" | "dot" | "none";
export const DOUBLE_TAP_ACTIONS = ["reply", "none", "react", "copy", "edit", "save", "repeat"] as const;
export type DoubleTapAction = (typeof DOUBLE_TAP_ACTIONS)[number];
export const DOUBLE_TAP_INCOMING_OPTIONS: readonly { id: DoubleTapAction; label: string }[] = [
  { id: "reply", label: "Ответить" },
  { id: "react", label: "Быстрая реакция" },
  { id: "copy", label: "Копировать текст" },
  { id: "save", label: "В «Избранное»" },
  { id: "repeat", label: "Повторить (переслать сюда)" },
  { id: "none", label: "Ничего" },
];
export const DOUBLE_TAP_OUTGOING_OPTIONS: readonly { id: DoubleTapAction; label: string }[] = [
  { id: "reply", label: "Ответить" },
  { id: "edit", label: "Редактировать" },
  { id: "react", label: "Быстрая реакция" },
  { id: "copy", label: "Копировать текст" },
  { id: "save", label: "В «Избранное»" },
  { id: "repeat", label: "Повторить (переслать сюда)" },
  { id: "none", label: "Ничего" },
];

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

export const CURRENCY_LENS_TARGETS = ["RUB", "USD", "EUR", "UAH", "KZT", "GBP", "TRY", "BYN", "USDT", "TON"] as const;
export type CurrencyLensTarget = (typeof CURRENCY_LENS_TARGETS)[number];
export const PRESS_STYLES = ["soft", "spring", "jelly", "off"] as const;
export type PressStyle = (typeof PRESS_STYLES)[number];
export const ANIM_SPEEDS = ["fast", "normal", "smooth"] as const;
export type AnimSpeed = (typeof ANIM_SPEEDS)[number];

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
  glassTransparency: number;
  atmosphere: Atmosphere;
  folderPosition: FolderPosition;
  accentPalette: AccentPalette;
  customAccentColor: string;
  iconPack: IconPack;
  iconTint: IconTintMode;
  bubbleRadius: BubbleRadius;
  bubbleRadiusPct: number;
  listDensity: ListDensity;
  listDensityPct: number;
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
  theLookerEnabled: boolean;
  // iOS Overscroll 2.0, chat header & photo picker.
  overscrollPreset: OverscrollPreset;
  overscrollBounce: boolean;
  overscrollZoom: boolean;
  chatHeaderStyle: ChatHeaderStyle;
  chatHeaderUnreadBadge: boolean;
  chatEnterAnim: boolean;
  photoPickerPlus: boolean;
  photoPickerDatePill: boolean;
  photoPickerCustomFolders: string[];
  // Wave 1 (Nagram / exteraGram UX & Visual).
  doubleTapIncoming: DoubleTapAction;
  doubleTapOutgoing: DoubleTapAction;
  zalgoFilter: boolean;
  codeSyntaxHighlight: boolean;
  hideBotsInBlacklist: boolean;
  currencyLensEnabled: boolean;
  currencyLensTarget: CurrencyLensTarget;
  avatarRadiusPct: number;
  hideBubbleTails: boolean;
  replaceEditedWithIcon: boolean;
  showPillStack: boolean;
  emojiKeepOpen: boolean;
  wideChannelPosts: boolean;
  hidePhoneMode: HidePhoneMode;
  keepLocallyPeers: number[];
  // Wave 3B (Smart flood, Keyword Radar, Inline preview, Inline Math, Context menu).
  smartFloodCollapse: boolean;
  keywordRadarEnabled: boolean;
  keywordRadarWords: string;
  keywordRadarAutoSelf: boolean;
  keywordRadarBreakMute: boolean;
  inlineTextPreview: boolean;
  inlineMathEnabled: boolean;
  contextQuickActions: QuickContextActionId[];
  doubleRmbAction: DoubleRmbAction;
  // Wave 3C (PluginGuard protection level & SHA-256 blocklist).
  pluginProtectionLevel: PluginProtectionLevel;
  pluginBlockedHashes: string[];
  // Wave 3D (Channel Feed 2.0, Round/Sticker sizes, View-Once auto-save, Notify sound/delay).
  feedCategories: FeedCategory[];
  feedHiddenPeers: number[];
  feedIncludeArchived: boolean;
  roundVideoSize: RoundVideoSize;
  stickerSizePx: number;
  autoSaveTtlDownloads: boolean;
  customNotifySound: NotifySoundPreset;
  zeroNotifyDelay: boolean;
  countMutedInFolders: boolean;
  glassGlareEnabled: boolean;
  glassGlareIntensity: number;
  pressStyle: PressStyle;
  animSpeed: AnimSpeed;
  glassTouchShine: boolean;
  glassSelectionFrame: boolean;
  pauseAnimationsOnScroll: boolean;
  filterExcludePrivate: boolean;
  filterExcludeGroups: boolean;
  filterExcludeChannels: boolean;
  // Wave 6 (Adaptive peer tint, profile accent, collapsible header, timeline scrubber, record mute).
  peerTintedGlass: boolean;
  profileAccentBackground: boolean;
  collapseHeaderOnScroll: boolean;
  chatTimelineScrubber: boolean;
  muteSystemOnRecord: boolean;
};

export type FeedCategory = {
  id: string;
  name: string;
  emoji: string;
  peerIds: number[];
};

export const ROUND_VIDEO_SIZES = ["default", "large", "xlarge"] as const;
export type RoundVideoSize = (typeof ROUND_VIDEO_SIZES)[number];

export function roundVideoSizeToPx(size: RoundVideoSize): number {
  return size === "xlarge" ? 400 : size === "large" ? 320 : 240;
}

export const QUICK_CONTEXT_ACTION_IDS = [
  "reply",
  "copy",
  "forward",
  "pin",
  "delete",
  "edit",
  "select",
] as const;
export type QuickContextActionId = (typeof QUICK_CONTEXT_ACTION_IDS)[number];

export const DOUBLE_RMB_ACTIONS = [
  "none",
  "reply",
  "copy",
  "forward",
  "pin",
  "delete",
  "select",
] as const;
export type DoubleRmbAction = (typeof DOUBLE_RMB_ACTIONS)[number];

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
  glassTransparency: 65,
  atmosphere: "aurora",
  folderPosition: "side",
  accentPalette: "glacier",
  customAccentColor: "#5ea5e8",
  iconPack: "default",
  iconTint: "adaptive",
  bubbleRadius: "rounded",
  bubbleRadiusPct: 70,
  listDensity: "comfortable",
  listDensityPct: 50,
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
  theLookerEnabled: true,
  overscrollPreset: "default",
  overscrollBounce: true,
  overscrollZoom: true,
  chatHeaderStyle: "capsule",
  chatHeaderUnreadBadge: true,
  chatEnterAnim: true,
  photoPickerPlus: true,
  photoPickerDatePill: true,
  photoPickerCustomFolders: [],
  doubleTapIncoming: "reply",
  doubleTapOutgoing: "reply",
  zalgoFilter: true,
  codeSyntaxHighlight: true,
  hideBotsInBlacklist: true,
  currencyLensEnabled: true,
  currencyLensTarget: "RUB",
  avatarRadiusPct: 50,
  hideBubbleTails: false,
  replaceEditedWithIcon: false,
  showPillStack: false,
  emojiKeepOpen: false,
  wideChannelPosts: false,
  hidePhoneMode: "off",
  keepLocallyPeers: [],
  smartFloodCollapse: false,
  keywordRadarEnabled: false,
  keywordRadarWords: "",
  keywordRadarAutoSelf: true,
  keywordRadarBreakMute: false,
  inlineTextPreview: true,
  inlineMathEnabled: true,
  contextQuickActions: ["reply", "copy", "forward", "pin", "delete"],
  doubleRmbAction: "none",
  pluginProtectionLevel: "standard",
  pluginBlockedHashes: [],
  feedCategories: [],
  feedHiddenPeers: [],
  feedIncludeArchived: false,
  roundVideoSize: "default",
  stickerSizePx: 168,
  autoSaveTtlDownloads: false,
  customNotifySound: "default",
  zeroNotifyDelay: false,
  countMutedInFolders: false,
  glassGlareEnabled: true,
  glassGlareIntensity: 78,
  pressStyle: "spring",
  animSpeed: "normal",
  glassTouchShine: true,
  glassSelectionFrame: true,
  pauseAnimationsOnScroll: true,
  filterExcludePrivate: false,
  filterExcludeGroups: false,
  filterExcludeChannels: false,
  peerTintedGlass: true,
  profileAccentBackground: true,
  collapseHeaderOnScroll: false,
  chatTimelineScrubber: true,
  muteSystemOnRecord: true,
};

const SIZES: readonly TextSize[] = ["small", "normal", "large"];
const GLASS_TIERS: readonly GlassTier[] = ["realistic", "natural", "soft"];
const ATMOSPHERES: readonly Atmosphere[] = [
  "classic",
  "aurora",
  "amber",
  "glacier",
  "emerald",
  "amethyst",
  "rose",
  "graphite",
  "accent",
  "fog",
  "apricot",
  "moss",
  "dusk",
];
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
  "theLookerEnabled",
  "overscrollBounce",
  "overscrollZoom",
  "chatHeaderUnreadBadge",
  "chatEnterAnim",
  "photoPickerPlus",
  "photoPickerDatePill",
  "zalgoFilter",
  "codeSyntaxHighlight",
  "hideBotsInBlacklist",
  "currencyLensEnabled",
  "hideBubbleTails",
  "replaceEditedWithIcon",
  "showPillStack",
  "emojiKeepOpen",
  "wideChannelPosts",
  "smartFloodCollapse",
  "keywordRadarEnabled",
  "keywordRadarAutoSelf",
  "keywordRadarBreakMute",
  "inlineTextPreview",
  "inlineMathEnabled",
  "feedIncludeArchived",
  "autoSaveTtlDownloads",
  "zeroNotifyDelay",
  "countMutedInFolders",
  "glassGlareEnabled",
  "glassTouchShine",
  "glassSelectionFrame",
  "pauseAnimationsOnScroll",
  "filterExcludePrivate",
  "filterExcludeGroups",
  "filterExcludeChannels",
  "peerTintedGlass",
  "profileAccentBackground",
  "collapseHeaderOnScroll",
  "chatTimelineScrubber",
  "muteSystemOnRecord",
] as const;

function pickEnum<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  return typeof raw === "string" && (allowed as readonly string[]).includes(raw)
    ? (raw as T)
    : fallback;
}

function pickNum(raw: unknown, min: number, max: number, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? Math.min(max, Math.max(min, raw)) : fallback;
}

/** Normalizes a `#rrggbb` or `#rgb` hex color string, returning `fallback` when invalid. */
export function normalizeHexColor(raw: unknown, fallback = "#5ea5e8"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  return fallback;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = normalizeHexColor(hex);
  return [
    parseInt(n.slice(1, 3), 16),
    parseInt(n.slice(3, 5), 16),
    parseInt(n.slice(5, 7), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360 / 360;
  const sn = Math.max(0, Math.min(1, s));
  const ln = Math.max(0, Math.min(1, l));
  if (sn === 0) {
    const v = Math.round(ln * 255);
    return [v, v, v];
  }
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  const hue2rgb = (tIn: number) => {
    let t = tIn;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [
    Math.round(hue2rgb(hn + 1 / 3) * 255),
    Math.round(hue2rgb(hn) * 255),
    Math.round(hue2rgb(hn - 1 / 3) * 255),
  ];
}

function relLum([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function wcagContrast(a: [number, number, number], b: [number, number, number]): number {
  const la = relLum(a);
  const lb = relLum(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function tuneHslContrast(
  h: number,
  s: number,
  startL: number,
  against: [number, number, number],
  minContrast: number,
  direction: "up" | "down",
): [number, number, number] {
  let l = startL;
  let rgb = hslToRgb(h, s, l);
  for (let i = 0; i < 48 && wcagContrast(rgb, against) < minContrast; i++) {
    l = direction === "up" ? Math.min(0.96, l + 0.02) : Math.max(0.10, l - 0.02);
    rgb = hslToRgb(h, s, l);
  }
  return rgb;
}

export type CustomAccentTokens = {
  accent: string;
  accentText: string;
  bgActive: string;
  bubbleOut: string;
  link: string;
  iridCyan: string;
  iridViolet: string;
  stageAccent: string;
};

/** Derives a contrast-safe palette for the user's custom hex accent in dark and light themes. */
export function deriveCustomAccentTokens(hex: string, theme: "dark" | "light"): CustomAccentTokens {
  const clean = normalizeHexColor(hex, DEFAULTS.customAccentColor);
  const baseRgb = hexToRgb(clean);
  const [h, s, l] = rgbToHsl(...baseRgb);
  const sat = Math.max(0.18, s);

  if (theme === "light") {
    const white: [number, number, number] = [255, 255, 255];
    const darkInk: [number, number, number] = [9, 37, 64];
    const accentRgb = tuneHslContrast(h, sat, Math.min(0.46, Math.max(0.24, l)), white, 4.7, "down");
    const linkRgb = tuneHslContrast(h, sat, Math.min(0.44, Math.max(0.22, l)), white, 4.7, "down");
    const bubbleRgb = hslToRgb(h, Math.min(0.82, sat), 0.56);
    const activeRgb = hslToRgb(h, Math.min(0.84, sat), 0.50);
    const bubbleContrastDark = wcagContrast(bubbleRgb, darkInk);
    const bubbleFinalRgb = bubbleContrastDark >= 4.6 ? bubbleRgb : tuneHslContrast(h, sat, 0.58, darkInk, 4.6, "up");
    const onAccentWhite = wcagContrast(accentRgb, white);
    const accentText = onAccentWhite >= 4.5 ? "#ffffff" : "#06121f";
    const irid1 = hslToRgb(h, Math.min(0.9, sat + 0.1), 0.62);
    const irid2 = hslToRgb(h + 38, Math.min(0.9, sat + 0.1), 0.64);
    const stageRgb = hslToRgb(h, sat, Math.min(0.58, Math.max(0.36, l)));
    return {
      accent: rgbToHex(...accentRgb),
      accentText,
      bgActive: rgbToHex(...activeRgb),
      bubbleOut: rgbToHex(...bubbleFinalRgb),
      link: rgbToHex(...linkRgb),
      iridCyan: `rgb(${irid1[0]} ${irid1[1]} ${irid1[2]} / 22%)`,
      iridViolet: `rgb(${irid2[0]} ${irid2[1]} ${irid2[2]} / 18%)`,
      stageAccent: rgbToHex(...stageRgb),
    };
  }

  const darkRaised: [number, number, number] = [23, 33, 43]; // #17212b
  const white: [number, number, number] = [255, 255, 255];
  const darkInk: [number, number, number] = [6, 18, 31];
  const accentRgb = tuneHslContrast(h, sat, Math.max(0.56, Math.min(0.76, l)), darkRaised, 4.8, "up");
  const linkRgb = tuneHslContrast(h, sat, Math.max(0.62, Math.min(0.80, l + 0.04)), darkRaised, 5.0, "up");
  const bubbleRgb = tuneHslContrast(h, Math.min(0.66, sat * 0.85), 0.30, white, 5.2, "down");
  const accentText = wcagContrast(accentRgb, darkInk) >= wcagContrast(accentRgb, white) ? "#06121f" : "#ffffff";
  const irid1 = hslToRgb(h, Math.min(0.92, sat + 0.12), 0.70);
  const irid2 = hslToRgb(h + 38, Math.min(0.92, sat + 0.12), 0.72);
  return {
    accent: rgbToHex(...accentRgb),
    accentText,
    bgActive: rgbToHex(...bubbleRgb),
    bubbleOut: rgbToHex(...bubbleRgb),
    link: rgbToHex(...linkRgb),
    iridCyan: `rgb(${irid1[0]} ${irid1[1]} ${irid1[2]} / 26%)`,
    iridViolet: `rgb(${irid2[0]} ${irid2[1]} ${irid2[2]} / 22%)`,
    stageAccent: rgbToHex(...accentRgb),
  };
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

const BUBBLE_RADIUS_PCT: Record<BubbleRadius, number> = {
  compact: 30,
  modern: 50,
  rounded: 70,
};

export function bubbleRadiusToPct(radius: BubbleRadius): number {
  return BUBBLE_RADIUS_PCT[radius] ?? 70;
}

export function pctToBubbleRadius(pct: number): BubbleRadius {
  if (pct <= 40) return "compact";
  if (pct <= 60) return "modern";
  return "rounded";
}

export function bubblePctToPx(pct: number): { outer: number; inner: number } {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 70));
  const outer = Math.round((4 + (clamped / 100) * 20) * 10) / 10;
  const inner = Math.round((2 + (clamped / 100) * 6) * 10) / 10;
  return { outer, inner };
}

const LIST_DENSITY_PCT: Record<ListDensity, number> = {
  compact: 0,
  comfortable: 50,
};

export function listDensityToPct(d: ListDensity): number {
  return LIST_DENSITY_PCT[d] ?? 50;
}

export function pctToListDensity(pct: number): ListDensity {
  return pct <= 25 ? "compact" : "comfortable";
}

function lerpRounded(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

export function listDensityPctToMetrics(pct: number): {
  rowHeight: number;
  avatarSize: number;
  padX: number;
  gap: number;
  radius: number;
} {
  const p = Math.max(0, Math.min(100, Number.isFinite(pct) ? pct : 50));
  if (p <= 50) {
    const t = p / 50;
    return {
      rowHeight: lerpRounded(54, 66, t),
      avatarSize: lerpRounded(40, 48, t),
      padX: lerpRounded(8, 10, t),
      gap: lerpRounded(10, 12, t),
      radius: lerpRounded(12, 14, t),
    };
  }
  const t = (p - 50) / 50;
  return {
    rowHeight: lerpRounded(66, 76, t),
    avatarSize: lerpRounded(48, 52, t),
    padX: lerpRounded(10, 12, t),
    gap: lerpRounded(12, 14, t),
    radius: lerpRounded(14, 16, t),
  };
}

function load(): Stored {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
    const out: Stored = {
      ...DEFAULTS,
      adBlockWhitelist: [...DEFAULTS.adBlockWhitelist],
      keepLocallyPeers: [...DEFAULTS.keepLocallyPeers],
      contextQuickActions: [...DEFAULTS.contextQuickActions],
      pluginBlockedHashes: [...DEFAULTS.pluginBlockedHashes],
      feedCategories: [],
      feedHiddenPeers: [],
      linkGuardAllowlist: [...DEFAULTS.linkGuardAllowlist],
      photoPickerCustomFolders: [...DEFAULTS.photoPickerCustomFolders],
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
    out.glassTransparency = Math.round(
      pickNum(raw.glassTransparency, 0, 100, DEFAULTS.glassTransparency),
    );
    out.atmosphere = pickEnum(raw.atmosphere, ATMOSPHERES, DEFAULTS.atmosphere);
    out.folderPosition = pickEnum(raw.folderPosition, FOLDER_POSITIONS, DEFAULTS.folderPosition);
    out.accentPalette = pickEnum(raw.accentPalette, ACCENT_PALETTES, DEFAULTS.accentPalette);
    out.customAccentColor = normalizeHexColor(raw.customAccentColor, DEFAULTS.customAccentColor);
    out.iconPack = pickEnum(raw.iconPack, ICON_PACKS, DEFAULTS.iconPack);
    out.iconTint = pickEnum(raw.iconTint, ICON_TINT_MODES, DEFAULTS.iconTint);
    out.bubbleRadius = pickEnum(raw.bubbleRadius, BUBBLE_RADII, DEFAULTS.bubbleRadius);
    if (typeof raw.bubbleRadiusPct === "number" && Number.isFinite(raw.bubbleRadiusPct)) {
      out.bubbleRadiusPct = Math.round(pickNum(raw.bubbleRadiusPct, 0, 100, DEFAULTS.bubbleRadiusPct));
      out.bubbleRadius = pctToBubbleRadius(out.bubbleRadiusPct);
    } else {
      out.bubbleRadiusPct = bubbleRadiusToPct(out.bubbleRadius);
    }
    out.listDensity = pickEnum(raw.listDensity, LIST_DENSITIES, DEFAULTS.listDensity);
    if (typeof raw.listDensityPct === "number" && Number.isFinite(raw.listDensityPct)) {
      out.listDensityPct = Math.round(pickNum(raw.listDensityPct, 0, 100, DEFAULTS.listDensityPct));
      out.listDensity = pctToListDensity(out.listDensityPct);
    } else {
      out.listDensityPct = listDensityToPct(out.listDensity);
    }
    out.undoSendMode = pickEnum(raw.undoSendMode, UNDO_MODES, DEFAULTS.undoSendMode);
    out.chatWeekdayMode = pickEnum(raw.chatWeekdayMode, CHAT_WEEKDAY_MODES, DEFAULTS.chatWeekdayMode);
    out.linkGuardMode = pickEnum(raw.linkGuardMode, LINK_GUARD_MODES, DEFAULTS.linkGuardMode);
    out.hidePhoneMode = pickEnum(raw.hidePhoneMode, HIDE_PHONE_MODES, DEFAULTS.hidePhoneMode);
    out.doubleRmbAction = pickEnum(raw.doubleRmbAction, DOUBLE_RMB_ACTIONS, DEFAULTS.doubleRmbAction);
    if (typeof raw.keywordRadarWords === "string" && raw.keywordRadarWords.length <= 2048) {
      out.keywordRadarWords = raw.keywordRadarWords;
    }
    if (Array.isArray(raw.contextQuickActions)) {
      const picked: QuickContextActionId[] = [];
      for (const id of raw.contextQuickActions) {
        if (
          typeof id === "string" &&
          (QUICK_CONTEXT_ACTION_IDS as readonly string[]).includes(id) &&
          !picked.includes(id as QuickContextActionId)
        ) {
          picked.push(id as QuickContextActionId);
          if (picked.length >= 5) break;
        }
      }
      out.contextQuickActions = picked;
    }
    out.pluginProtectionLevel = pickEnum(
      raw.pluginProtectionLevel,
      PLUGIN_PROTECTION_LEVELS,
      DEFAULTS.pluginProtectionLevel,
    );
    if (Array.isArray(raw.pluginBlockedHashes)) {
      const uniq = new Set<string>();
      for (const h of raw.pluginBlockedHashes) {
        if (typeof h === "string") {
          const norm = h.trim().toLowerCase();
          if (/^[0-9a-f]{16,64}$/.test(norm)) {
            uniq.add(norm);
            if (uniq.size >= 200) break;
          }
        }
      }
      out.pluginBlockedHashes = [...uniq];
    }
    out.roundVideoSize = pickEnum(raw.roundVideoSize, ROUND_VIDEO_SIZES, DEFAULTS.roundVideoSize);
    out.stickerSizePx = Math.round(pickNum(raw.stickerSizePx, 120, 260, DEFAULTS.stickerSizePx));
    out.customNotifySound = pickEnum(raw.customNotifySound, NOTIFY_SOUND_PRESETS, DEFAULTS.customNotifySound);
    if (Array.isArray(raw.feedHiddenPeers)) {
      const uniq = new Set<number>();
      for (const id of raw.feedHiddenPeers) {
        if (typeof id === "number" && Number.isSafeInteger(id)) {
          uniq.add(id);
          if (uniq.size >= 500) break;
        }
      }
      out.feedHiddenPeers = [...uniq];
    }
    if (Array.isArray(raw.feedCategories)) {
      const cats: FeedCategory[] = [];
      for (const c of raw.feedCategories) {
        if (!c || typeof c !== "object") continue;
        const obj = c as Partial<FeedCategory>;
        const id = typeof obj.id === "string" ? obj.id.trim().slice(0, 32) : "";
        const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 32) : "";
        const emoji = typeof obj.emoji === "string" ? obj.emoji.trim().slice(0, 8) : "📁";
        const peerIds = Array.isArray(obj.peerIds)
          ? [...new Set(obj.peerIds.filter((p): p is number => typeof p === "number" && Number.isSafeInteger(p)))].slice(0, 200)
          : [];
        if (id && name) {
          cats.push({ id, name, emoji: emoji || "📁", peerIds });
          if (cats.length >= 20) break;
        }
      }
      out.feedCategories = cats;
    }
    out.overscrollPreset = pickEnum(raw.overscrollPreset, OVERSCROLL_PRESETS, DEFAULTS.overscrollPreset);
    out.chatHeaderStyle = pickEnum(raw.chatHeaderStyle, CHAT_HEADER_STYLES, DEFAULTS.chatHeaderStyle);
    out.doubleTapIncoming = pickEnum(
      raw.doubleTapIncoming,
      DOUBLE_TAP_ACTIONS.filter((a) => a !== "edit") as DoubleTapAction[],
      DEFAULTS.doubleTapIncoming,
    );
    out.doubleTapOutgoing = pickEnum(raw.doubleTapOutgoing, DOUBLE_TAP_ACTIONS, DEFAULTS.doubleTapOutgoing);
    for (const key of BOOL_KEYS) {
      if (typeof raw[key] === "boolean") out[key] = raw[key] as boolean;
    }
    out.defaultJpegQuality = Math.round(pickNum(raw.defaultJpegQuality, 1, 100, DEFAULTS.defaultJpegQuality));
    out.avatarRadiusPct = Math.round(pickNum(raw.avatarRadiusPct, 0, 50, DEFAULTS.avatarRadiusPct));
    out.undoSendSeconds = Math.round(pickNum(raw.undoSendSeconds, 1, 60, DEFAULTS.undoSendSeconds));
    out.autoArchiveInactiveHours = Math.round(
      pickNum(raw.autoArchiveInactiveHours, 1, 8760, DEFAULTS.autoArchiveInactiveHours),
    );
    out.localChannelsIntervalMin = Math.round(
      pickNum(raw.localChannelsIntervalMin, 1, 1440, DEFAULTS.localChannelsIntervalMin),
    );
    out.floatingRoundScale = Math.round(pickNum(raw.floatingRoundScale, 100, 200, DEFAULTS.floatingRoundScale));
    out.glassGlareIntensity = Math.round(pickNum(raw.glassGlareIntensity, 0, 100, DEFAULTS.glassGlareIntensity));
    if (typeof raw.adBlockKeywords === "string" && raw.adBlockKeywords.length <= 4096) {
      out.adBlockKeywords = raw.adBlockKeywords;
    }
    if (Array.isArray(raw.adBlockWhitelist)) {
      out.adBlockWhitelist = raw.adBlockWhitelist.filter(
        (id): id is number => typeof id === "number" && Number.isFinite(id),
      );
    }
    if (Array.isArray(raw.keepLocallyPeers)) {
      const uniq = new Set<number>();
      for (const id of raw.keepLocallyPeers) {
        if (typeof id === "number" && Number.isSafeInteger(id)) {
          uniq.add(id);
          if (uniq.size >= 500) break;
        }
      }
      out.keepLocallyPeers = [...uniq];
    }
    if (Array.isArray(raw.linkGuardAllowlist)) {
      out.linkGuardAllowlist = raw.linkGuardAllowlist
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0)
        .slice(0, 500);
    }
    if (Array.isArray(raw.photoPickerCustomFolders)) {
      out.photoPickerCustomFolders = raw.photoPickerCustomFolders
        .filter((item): item is string => typeof item === "string")
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s.length <= 512)
        .slice(0, 20);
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
      keepLocallyPeers: [...DEFAULTS.keepLocallyPeers],
      contextQuickActions: [...DEFAULTS.contextQuickActions],
      pluginBlockedHashes: [...DEFAULTS.pluginBlockedHashes],
      feedCategories: [],
      feedHiddenPeers: [],
      linkGuardAllowlist: [...DEFAULTS.linkGuardAllowlist],
      photoPickerCustomFolders: [...DEFAULTS.photoPickerCustomFolders],
      neuralTyping: { ...DEFAULT_NEURAL_TYPING },
    };
  }
}

function parseFromRaw(raw: Record<string, unknown>): Stored {
  const out: Stored = {
    ...DEFAULTS,
    adBlockWhitelist: [...DEFAULTS.adBlockWhitelist],
    keepLocallyPeers: [...DEFAULTS.keepLocallyPeers],
    contextQuickActions: [...DEFAULTS.contextQuickActions],
    pluginBlockedHashes: [...DEFAULTS.pluginBlockedHashes],
    feedCategories: [],
    feedHiddenPeers: [],
    linkGuardAllowlist: [...DEFAULTS.linkGuardAllowlist],
    photoPickerCustomFolders: [...DEFAULTS.photoPickerCustomFolders],
    neuralTyping: { ...DEFAULT_NEURAL_TYPING },
  };
  out.textSize = pickEnum(raw.textSize, SIZES, DEFAULTS.textSize);
  if (typeof raw.textScalePct === "number" && Number.isFinite(raw.textScalePct)) {
    out.textScalePct = Math.round(pickNum(raw.textScalePct, 0, 200, DEFAULTS.textScalePct));
  } else {
    out.textScalePct = textSizeToPct(out.textSize);
  }
  out.glassTier = pickEnum(raw.glassTier, GLASS_TIERS, DEFAULTS.glassTier);
  out.glassTransparency = Math.round(
    pickNum(raw.glassTransparency, 0, 100, DEFAULTS.glassTransparency),
  );
  out.atmosphere = pickEnum(raw.atmosphere, ATMOSPHERES, DEFAULTS.atmosphere);
  out.folderPosition = pickEnum(raw.folderPosition, FOLDER_POSITIONS, DEFAULTS.folderPosition);
  out.accentPalette = pickEnum(raw.accentPalette, ACCENT_PALETTES, DEFAULTS.accentPalette);
  out.customAccentColor = normalizeHexColor(raw.customAccentColor, DEFAULTS.customAccentColor);
  out.iconPack = pickEnum(raw.iconPack, ICON_PACKS, DEFAULTS.iconPack);
  out.iconTint = pickEnum(raw.iconTint, ICON_TINT_MODES, DEFAULTS.iconTint);
  out.bubbleRadius = pickEnum(raw.bubbleRadius, BUBBLE_RADII, DEFAULTS.bubbleRadius);
  if (typeof raw.bubbleRadiusPct === "number" && Number.isFinite(raw.bubbleRadiusPct)) {
    out.bubbleRadiusPct = Math.round(pickNum(raw.bubbleRadiusPct, 0, 100, DEFAULTS.bubbleRadiusPct));
    out.bubbleRadius = pctToBubbleRadius(out.bubbleRadiusPct);
  } else {
    out.bubbleRadiusPct = bubbleRadiusToPct(out.bubbleRadius);
  }
  out.listDensity = pickEnum(raw.listDensity, LIST_DENSITIES, DEFAULTS.listDensity);
  if (typeof raw.listDensityPct === "number" && Number.isFinite(raw.listDensityPct)) {
    out.listDensityPct = Math.round(pickNum(raw.listDensityPct, 0, 100, DEFAULTS.listDensityPct));
    out.listDensity = pctToListDensity(out.listDensityPct);
  } else {
    out.listDensityPct = listDensityToPct(out.listDensity);
  }
  out.undoSendMode = pickEnum(raw.undoSendMode, UNDO_MODES, DEFAULTS.undoSendMode);
  out.chatWeekdayMode = pickEnum(raw.chatWeekdayMode, CHAT_WEEKDAY_MODES, DEFAULTS.chatWeekdayMode);
  out.linkGuardMode = pickEnum(raw.linkGuardMode, LINK_GUARD_MODES, DEFAULTS.linkGuardMode);
  out.hidePhoneMode = pickEnum(raw.hidePhoneMode, HIDE_PHONE_MODES, DEFAULTS.hidePhoneMode);
  out.currencyLensTarget = pickEnum(raw.currencyLensTarget, CURRENCY_LENS_TARGETS, DEFAULTS.currencyLensTarget);
  out.pressStyle = pickEnum(raw.pressStyle, PRESS_STYLES, DEFAULTS.pressStyle);
  out.animSpeed = pickEnum(raw.animSpeed, ANIM_SPEEDS, DEFAULTS.animSpeed);
  out.doubleRmbAction = pickEnum(raw.doubleRmbAction, DOUBLE_RMB_ACTIONS, DEFAULTS.doubleRmbAction);
  if (typeof raw.keywordRadarWords === "string" && raw.keywordRadarWords.length <= 2048) {
    out.keywordRadarWords = raw.keywordRadarWords;
  }
  if (Array.isArray(raw.contextQuickActions)) {
    const picked: QuickContextActionId[] = [];
    for (const id of raw.contextQuickActions) {
      if (
        typeof id === "string" &&
        (QUICK_CONTEXT_ACTION_IDS as readonly string[]).includes(id) &&
        !picked.includes(id as QuickContextActionId)
      ) {
        picked.push(id as QuickContextActionId);
        if (picked.length >= 5) break;
      }
    }
    out.contextQuickActions = picked;
  }
  out.pluginProtectionLevel = pickEnum(
    raw.pluginProtectionLevel,
    PLUGIN_PROTECTION_LEVELS,
    DEFAULTS.pluginProtectionLevel,
  );
  if (Array.isArray(raw.pluginBlockedHashes)) {
    const uniq = new Set<string>();
    for (const h of raw.pluginBlockedHashes) {
      if (typeof h === "string") {
        const norm = h.trim().toLowerCase();
        if (/^[0-9a-f]{16,64}$/.test(norm)) {
          uniq.add(norm);
          if (uniq.size >= 200) break;
        }
      }
    }
    out.pluginBlockedHashes = [...uniq];
  }
  out.roundVideoSize = pickEnum(raw.roundVideoSize, ROUND_VIDEO_SIZES, DEFAULTS.roundVideoSize);
  out.stickerSizePx = Math.round(pickNum(raw.stickerSizePx, 120, 260, DEFAULTS.stickerSizePx));
  out.customNotifySound = pickEnum(raw.customNotifySound, NOTIFY_SOUND_PRESETS, DEFAULTS.customNotifySound);
  if (Array.isArray(raw.feedHiddenPeers)) {
    const uniq = new Set<number>();
    for (const id of raw.feedHiddenPeers) {
      if (typeof id === "number" && Number.isSafeInteger(id)) {
        uniq.add(id);
        if (uniq.size >= 500) break;
      }
    }
    out.feedHiddenPeers = [...uniq];
  }
  if (Array.isArray(raw.feedCategories)) {
    const cats: FeedCategory[] = [];
    for (const c of raw.feedCategories) {
      if (!c || typeof c !== "object") continue;
      const obj = c as Partial<FeedCategory>;
      const id = typeof obj.id === "string" ? obj.id.trim().slice(0, 32) : "";
      const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 32) : "";
      const emoji = typeof obj.emoji === "string" ? obj.emoji.trim().slice(0, 8) : "📁";
      const peerIds = Array.isArray(obj.peerIds)
        ? [...new Set(obj.peerIds.filter((p): p is number => typeof p === "number" && Number.isSafeInteger(p)))].slice(0, 200)
        : [];
      if (id && name) {
        cats.push({ id, name, emoji: emoji || "📁", peerIds });
        if (cats.length >= 20) break;
      }
    }
    out.feedCategories = cats;
  }
  out.overscrollPreset = pickEnum(raw.overscrollPreset, OVERSCROLL_PRESETS, DEFAULTS.overscrollPreset);
  out.chatHeaderStyle = pickEnum(raw.chatHeaderStyle, CHAT_HEADER_STYLES, DEFAULTS.chatHeaderStyle);
  out.doubleTapIncoming = pickEnum(
    raw.doubleTapIncoming,
    DOUBLE_TAP_ACTIONS.filter((a) => a !== "edit") as DoubleTapAction[],
    DEFAULTS.doubleTapIncoming,
  );
  out.doubleTapOutgoing = pickEnum(raw.doubleTapOutgoing, DOUBLE_TAP_ACTIONS, DEFAULTS.doubleTapOutgoing);
  for (const key of BOOL_KEYS) {
    if (typeof raw[key] === "boolean") out[key] = raw[key] as boolean;
  }
  out.defaultJpegQuality = Math.round(pickNum(raw.defaultJpegQuality, 1, 100, DEFAULTS.defaultJpegQuality));
  out.avatarRadiusPct = Math.round(pickNum(raw.avatarRadiusPct, 0, 50, DEFAULTS.avatarRadiusPct));
  out.undoSendSeconds = Math.round(pickNum(raw.undoSendSeconds, 1, 60, DEFAULTS.undoSendSeconds));
  out.autoArchiveInactiveHours = Math.round(
    pickNum(raw.autoArchiveInactiveHours, 1, 8760, DEFAULTS.autoArchiveInactiveHours),
  );
  out.localChannelsIntervalMin = Math.round(
    pickNum(raw.localChannelsIntervalMin, 1, 1440, DEFAULTS.localChannelsIntervalMin),
  );
  out.floatingRoundScale = Math.round(pickNum(raw.floatingRoundScale, 100, 200, DEFAULTS.floatingRoundScale));
  out.glassGlareIntensity = Math.round(pickNum(raw.glassGlareIntensity, 0, 100, DEFAULTS.glassGlareIntensity));
  if (typeof raw.adBlockKeywords === "string" && raw.adBlockKeywords.length <= 4096) {
    out.adBlockKeywords = raw.adBlockKeywords;
  }
  if (Array.isArray(raw.adBlockWhitelist)) {
    out.adBlockWhitelist = raw.adBlockWhitelist.filter(
      (id): id is number => typeof id === "number" && Number.isFinite(id),
    );
  }
  if (Array.isArray(raw.keepLocallyPeers)) {
    const uniq = new Set<number>();
    for (const id of raw.keepLocallyPeers) {
      if (typeof id === "number" && Number.isSafeInteger(id)) {
        uniq.add(id);
        if (uniq.size >= 500) break;
      }
    }
    out.keepLocallyPeers = [...uniq];
  }
  if (Array.isArray(raw.linkGuardAllowlist)) {
    out.linkGuardAllowlist = raw.linkGuardAllowlist
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0)
      .slice(0, 500);
  }
  if (Array.isArray(raw.photoPickerCustomFolders)) {
    out.photoPickerCustomFolders = raw.photoPickerCustomFolders
      .filter((item): item is string => typeof item === "string")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.length <= 512)
      .slice(0, 20);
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
}

export const settings = $state<Stored>(load());
setUnicodeShieldEnabled(settings.zalgoFilter);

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
  const style = document.documentElement.style;
  ds.hq = settings.highQuality ? "true" : "false";
  const tier = pickEnum(settings.glassTier, GLASS_TIERS, DEFAULTS.glassTier);
  ds.glass = tier;
  const transparencyPct = Math.round(pickNum(settings.glassTransparency, 0, 100, DEFAULTS.glassTransparency));
  const t = transparencyPct / 100;
  ds.glassTransparency = String(transparencyPct);
  style.setProperty("--glass-transparency", String(Number(t.toFixed(3))));
  style.setProperty("--glass-frost", String(Number((1 - t).toFixed(3))));
  // Continuous transparency modulation: crystal clarity in realistic tier + rich depth in natural/soft.
  const isLight = ds.theme === "light";
  const surfaceMin = tier === "realistic" ? (isLight ? 0.24 : 0.13) : tier === "natural" ? (isLight ? 0.44 : 0.30) : (isLight ? 0.70 : 0.64);
  const surfaceMax = tier === "realistic" ? (isLight ? 0.78 : 0.68) : tier === "natural" ? (isLight ? 0.88 : 0.84) : (isLight ? 0.96 : 0.94);
  const panelMin = tier === "realistic" ? (isLight ? 0.46 : 0.36) : tier === "natural" ? (isLight ? 0.60 : 0.50) : (isLight ? 0.82 : 0.78);
  const panelMax = 0.94;
  const elevatedMin = tier === "realistic" ? (isLight ? 0.62 : 0.50) : tier === "natural" ? (isLight ? 0.76 : 0.66) : (isLight ? 0.90 : 0.88);
  const elevatedMax = 0.96;
  const drawerMin = tier === "realistic" ? (isLight ? 0.70 : 0.60) : tier === "natural" ? (isLight ? 0.82 : 0.74) : 0.90;
  const drawerMax = 0.96;

  const surfaceAlpha = surfaceMax + (surfaceMin - surfaceMax) * t;
  const panelAlpha = panelMax + (panelMin - panelMax) * t;
  const elevatedAlpha = elevatedMax + (elevatedMin - elevatedMax) * t;
  const drawerAlpha = drawerMax + (drawerMin - drawerMax) * t;

  const baseBlur = tier === "realistic" ? 8 : tier === "natural" ? 16 : 24;
  const blurPx = Math.max(tier === "realistic" ? 7 : 12, Math.round((baseBlur + (tier === "realistic" ? 8 : 6) * (1 - t)) * 10) / 10);
  const panelBlurPx = Math.max(14, Math.round((baseBlur + 7 + 8 * (1 - t)) * 10) / 10);
  const sat = tier === "realistic" ? (isLight ? 2.0 : 2.2) : tier === "natural" ? (isLight ? 1.6 : 1.75) : 1.15;
  const bright = tier === "realistic" ? (isLight ? 1.04 : 1.08) : isLight ? 1.01 : 1.03;
  const contrastPart = tier === "realistic" ? (isLight ? " contrast(1.03)" : " contrast(1.06)") : "";

  style.setProperty("--glass-surface-alpha", surfaceAlpha.toFixed(3));
  style.setProperty("--glass-panel-alpha", panelAlpha.toFixed(3));
  style.setProperty("--glass-elevated-alpha", elevatedAlpha.toFixed(3));
  style.setProperty("--glass-drawer-alpha", drawerAlpha.toFixed(3));
  if (!settings.highQuality || ds.eco === "true") {
    style.removeProperty("--glass-blur");
    style.removeProperty("--glass-panel-blur");
  } else {
    style.setProperty("--glass-blur", `blur(${blurPx}px) saturate(${sat})${contrastPart} brightness(${bright})`);
    style.setProperty("--glass-panel-blur", `blur(${panelBlurPx}px) saturate(${Math.max(1.1, sat - 0.1).toFixed(2)})${contrastPart} brightness(${bright})`);
  }
  ds.atmosphere = pickEnum(settings.atmosphere, ATMOSPHERES, DEFAULTS.atmosphere);
  ds.folders = pickEnum(settings.folderPosition, FOLDER_POSITIONS, DEFAULTS.folderPosition);
  const iconPack = pickEnum(settings.iconPack, ICON_PACKS, DEFAULTS.iconPack);
  ds.iconPack = iconPack;
  ds.iconTint = pickEnum(settings.iconTint, ICON_TINT_MODES, DEFAULTS.iconTint);
  const accent = pickEnum(settings.accentPalette, ACCENT_PALETTES, DEFAULTS.accentPalette);
  ds.accent = accent;
  if (accent === "custom") {
    const cleanHex = normalizeHexColor(settings.customAccentColor, DEFAULTS.customAccentColor);
    const derived = deriveCustomAccentTokens(cleanHex, isLight ? "light" : "dark");
    style.setProperty("--accent", derived.accent);
    style.setProperty("--accent-text", derived.accentText);
    style.setProperty("--bg-active", derived.bgActive);
    style.setProperty("--bubble-out", derived.bubbleOut);
    style.setProperty("--link", derived.link);
    style.setProperty("--irid-cyan", derived.iridCyan);
    style.setProperty("--irid-violet", derived.iridViolet);
    style.setProperty("--stage-accent", derived.stageAccent);
  } else {
    for (const prop of ["--accent", "--accent-text", "--bg-active", "--bubble-out", "--link", "--irid-cyan", "--irid-violet", "--stage-accent"]) {
      style.removeProperty(prop);
    }
  }
  const enumRadius = pickEnum(settings.bubbleRadius, BUBBLE_RADII, DEFAULTS.bubbleRadius);
  let bubblePct = Math.round(pickNum(settings.bubbleRadiusPct, 0, 100, bubbleRadiusToPct(enumRadius)));
  if (pctToBubbleRadius(bubblePct) !== enumRadius) {
    bubblePct = bubbleRadiusToPct(enumRadius);
    settings.bubbleRadiusPct = bubblePct;
  }
  const { outer, inner } = bubblePctToPx(bubblePct);
  style.setProperty("--bubble-radius", `${outer}px`);
  style.setProperty("--bubble-inner-radius", `${inner}px`);
  const enumDensity = pickEnum(settings.listDensity, LIST_DENSITIES, DEFAULTS.listDensity);
  let densityPct = Math.round(pickNum(settings.listDensityPct, 0, 100, listDensityToPct(enumDensity)));
  if (pctToListDensity(densityPct) !== enumDensity) {
    densityPct = listDensityToPct(enumDensity);
    settings.listDensityPct = densityPct;
  }
  ds.density = enumDensity;
  const densityMetrics = listDensityPctToMetrics(densityPct);
  style.setProperty("--list-row-height", `${densityMetrics.rowHeight}px`);
  style.setProperty("--list-avatar-size", `${densityMetrics.avatarSize}px`);
  style.setProperty("--list-row-pad-x", `${densityMetrics.padX}px`);
  style.setProperty("--list-row-gap", `${densityMetrics.gap}px`);
  style.setProperty("--list-row-radius", `${densityMetrics.radius}px`);
  const avatarRadius = Math.round(pickNum(settings.avatarRadiusPct, 0, 50, DEFAULTS.avatarRadiusPct));
  style.setProperty("--avatar-radius", `${avatarRadius}%`);
  const roundPx = roundVideoSizeToPx(pickEnum(settings.roundVideoSize, ROUND_VIDEO_SIZES, DEFAULTS.roundVideoSize));
  style.setProperty("--round-size", `${roundPx}px`);
  const stickerPx = Math.round(pickNum(settings.stickerSizePx, 120, 260, DEFAULTS.stickerSizePx));
  style.setProperty("--sticker-size", `${stickerPx}px`);
  ds.hideBubbleTails = settings.hideBubbleTails ? "true" : "false";
  setUnicodeShieldEnabled(settings.zalgoFilter);
  const glarePct = Math.round(pickNum(settings.glassGlareIntensity, 0, 100, DEFAULTS.glassGlareIntensity));
  const glareFactor = settings.glassGlareEnabled ? glarePct / 100 : 0;
  ds.glare = glareFactor > 0 ? "on" : "off";
  style.setProperty("--glass-glare-opacity", (0.78 * glareFactor).toFixed(3));
  style.setProperty("--glass-panel-glare-opacity", (0.72 * glareFactor).toFixed(3));
  style.setProperty("--glass-chromatic-glare-opacity", (0.86 * glareFactor).toFixed(3));
  const pressStyle = pickEnum(settings.pressStyle, PRESS_STYLES, DEFAULTS.pressStyle);
  const animSpeed = pickEnum(settings.animSpeed, ANIM_SPEEDS, DEFAULTS.animSpeed);
  ds.pressStyle = pressStyle;
  ds.animSpeed = animSpeed;
  ds.touchShine = settings.glassTouchShine && settings.highQuality && ds.eco !== "true" ? "on" : "off";
  ds.glassSelection = settings.glassSelectionFrame ? "on" : "off";
  style.setProperty("--anim-speed-scale", animSpeed === "fast" ? "0.72" : animSpeed === "smooth" ? "1.35" : "1");
  syncDesktopAppearance(document.documentElement, resolveDesktopIcon(iconPack));
  refreshAllGlass();
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function persistSettingsNow() {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // Kept for this session only.
  }
}

/** Schedules settings persistence without blocking continuous slider drags. */
export function saveSettingsDebounced(delayMs = 180) {
  if (persistTimer !== null) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistSettingsNow();
  }, delayMs);
}

export function saveSettings() {
  applyTextSize();
  applyVisualSettings();
  persistSettingsNow();
}

export function getSettingsDefaultsSnapshot(): Record<string, unknown> {
  return {
    ...DEFAULTS,
    adBlockWhitelist: [...DEFAULTS.adBlockWhitelist],
    keepLocallyPeers: [...DEFAULTS.keepLocallyPeers],
    contextQuickActions: [...DEFAULTS.contextQuickActions],
    pluginBlockedHashes: [...DEFAULTS.pluginBlockedHashes],
    feedCategories: [],
    feedHiddenPeers: [],
    linkGuardAllowlist: [...DEFAULTS.linkGuardAllowlist],
    photoPickerCustomFolders: [...DEFAULTS.photoPickerCustomFolders],
    neuralTyping: { ...DEFAULT_NEURAL_TYPING },
  };
}

const BACKUP_APPEARANCE_KEYS = [
  "textSize", "textScalePct", "highQuality", "glassTier", "glassTransparency", "atmosphere",
  "folderPosition", "accentPalette", "customAccentColor", "iconPack", "iconTint",
  "bubbleRadius", "bubbleRadiusPct", "listDensity", "listDensityPct", "avatarRadiusPct",
  "hideBubbleTails", "chatHeaderStyle", "chatHeaderUnreadBadge", "chatEnterAnim",
  "overscrollPreset", "overscrollBounce", "overscrollZoom", "roundVideoSize", "stickerSizePx",
] as const satisfies readonly (keyof Stored)[];

export function exportSettingsJson(includeTheme = true, theme?: "dark" | "light"): string {
  const snapshot: Record<string, unknown> = {
    ...settings,
    adBlockWhitelist: [...settings.adBlockWhitelist],
    keepLocallyPeers: [...settings.keepLocallyPeers],
    contextQuickActions: [...settings.contextQuickActions],
    pluginBlockedHashes: [...settings.pluginBlockedHashes],
    feedCategories: settings.feedCategories.map((c) => ({ ...c, peerIds: [...c.peerIds] })),
    feedHiddenPeers: [...settings.feedHiddenPeers],
    linkGuardAllowlist: [...settings.linkGuardAllowlist],
    photoPickerCustomFolders: [...settings.photoPickerCustomFolders],
    neuralTyping: { ...settings.neuralTyping },
    // Redact sensitive API token from portable backups.
    groqApiKey: "",
  };
  if (!includeTheme) {
    for (const key of BACKUP_APPEARANCE_KEYS) delete snapshot[key];
  }
  return JSON.stringify({ schemaVersion: 1, themeIncluded: includeTheme, theme: includeTheme ? theme : undefined, settings: snapshot }, null, 2);
}

export function importSettingsJson(rawJson: string): "dark" | "light" | undefined {
  if (!rawJson.trim() || rawJson.length > 512 * 1024) {
    throw new Error("Некорректный размер файла настроек");
  }
  const parsed = JSON.parse(rawJson) as { schemaVersion?: unknown; themeIncluded?: unknown; theme?: unknown; settings?: unknown };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Некорректный JSON настроек");
  }
  let wrapped = false;
  let payload: Record<string, unknown>;
  if ("schemaVersion" in parsed && parsed.schemaVersion !== undefined) {
    if (parsed.schemaVersion !== 1) {
      throw new Error(`Неподдерживаемая версия файла настроек (${String(parsed.schemaVersion)})`);
    }
    if (!parsed.settings || typeof parsed.settings !== "object" || Array.isArray(parsed.settings)) {
      throw new Error("Неверная структура файла настроек");
    }
    wrapped = true;
    payload = parsed.settings as Record<string, unknown>;
  } else {
    payload = parsed as Record<string, unknown>;
    if (!Object.keys(payload).some((key) => Object.prototype.hasOwnProperty.call(DEFAULTS, key))) {
      throw new Error("Файл не содержит известных настроек Kyus");
    }
  }
  const preservedGroqKey = settings.groqApiKey;
  const input = { ...payload };
  if (wrapped && parsed.themeIncluded === false) {
    for (const key of BACKUP_APPEARANCE_KEYS) input[key] = settings[key];
  }
  const next = parseFromRaw(input);
  if (!next.groqApiKey && preservedGroqKey) {
    next.groqApiKey = preservedGroqKey;
  }
  Object.assign(settings, next);
  saveSettings();
  if (wrapped && parsed.themeIncluded !== false && (parsed.theme === "light" || parsed.theme === "dark")) {
    return parsed.theme;
  }
}
