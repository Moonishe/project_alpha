// Per-computer preferences: remembered in localStorage, read reactively by
// the components that need them.

import { refreshAllGlass } from "./liquidGlass/optics";
import { createIdleTimer } from "./idleTimer";
import { ICON_PACKS, type IconPack } from "./iconPacks";
import { readMigratedStorage } from "./storageMigration";
import { desktopAppearanceNeedsRetry, resolveDesktopIcon, syncDesktopAppearance } from "./desktopAppearance";
import {
  TRAY_SURFACE_BACKGROUNDS,
  buildAccentSurfaceBackgrounds,
  computeGlassSurfaceAlphas,
  resolveAdaptiveGradient,
  resolveAdaptiveGradientForGlass,
} from "./adaptiveGradient";
import { HIDE_PHONE_MODES, type HidePhoneMode } from "./phoneMask";
import { PLUGIN_PROTECTION_LEVELS, type PluginProtectionLevel } from "./plugins/types";
import { NOTIFY_SOUND_PRESETS, type NotifySoundPreset } from "./notifySound";
import { AUDIO_CROSSFADE_OPTIONS, type AudioCrossfadeMs } from "./audioCrossfade";
import { setUnicodeShieldEnabled } from "./textSanitize";
import { normalizeWallpaperOpacity, normalizeWallpaperPattern, wallpaperBackground, WALLPAPER_DEFAULT_OPACITY, type WallpaperPattern } from "./wallpaperPattern";
import { isWallpaperStorageAvailable, loadWallpaperCustom, normalizeWallpaperCustom, storeWallpaperCustom } from "./wallpaperUpload";
import { decodeOverrides, hydrateOverrides, type Overrides } from "./commandsCatalog";

const KEY = "project_alpha.settings";
const LEGACY_KEY = "kyus.settings";
export const COMMAND_OVERRIDES_PENDING_KEY = "project_alpha.commandOverrides.pending";
let legacyWallpaperToMigrate = "";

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
  { id: "aurora", label: "Перламутр", swatch: "linear-gradient(135deg, #fff, #aab8cb)" },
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
export type IconGradient = [start: string, end: string];

export type IconGradientPreset = {
  id: "ice" | "lagoon" | "hellas" | "iris" | "rose";
  label: string;
  dark: IconGradient;
  light: IconGradient;
};

export const ICON_GRADIENT_PRESETS: readonly IconGradientPreset[] = [
  { id: "ice", label: "Лёд", dark: ["#dceeff", "#7ba7f0"], light: ["#365577", "#3268b2"] },
  { id: "lagoon", label: "Лагуна", dark: ["#93e7dc", "#5ba4f5"], light: ["#176b66", "#2b62a8"] },
  { id: "hellas", label: "Эллада", dark: ["#f4dfb0", "#7ea9e8"], light: ["#8f6524", "#2f5f9e"] },
  { id: "iris", label: "Ирис", dark: ["#d4c4ff", "#8db5ff"], light: ["#6650a5", "#315f9b"] },
  { id: "rose", label: "Роза", dark: ["#f4bbd7", "#b5abff"], light: ["#97506f", "#5c57a4"] },
];

export function resolveDefaultIconGradient(theme: "dark" | "light", accentHex: string): IconGradient {
  const start = theme === "light" ? "#536884" : "#e7eefb";
  const end = normalizeHexColor(accentHex, theme === "light" ? "#2f6bb0" : "#9bc8ff");
  return [start, end];
}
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
export type NeuralGlowColor = "iridescent" | "accent" | "cyan" | "violet" | "marble";
export type NeuralCursorStyle = "orb" | "bar" | "underline" | "dot" | "none";
export type NeuralScrambleScript = "cyber" | "hellas";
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
  scrambleScript: NeuralScrambleScript;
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
  chatWallpaperPattern: WallpaperPattern;
  chatWallpaperOpacity: number;
  chatWallpaperCustom: string;
  folderPosition: FolderPosition;
  accentPalette: AccentPalette;
  customAccentColor: string;
  iconPack: IconPack;
  iconTint: IconTintMode;
  iconGradients: Record<"dark" | "light", IconGradient | null>;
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
  // Independent playback speeds for voice/round notes vs music/audio files.
  voicePlaybackRate: number;
  audioPlaybackRate: number;
  // Instant privacy toggle masking phone, username, avatars, previews, tray, notifications, PiP.
  streamerMode: boolean;
  // Opt-in Windows DWM accent color sync (explicit palette always takes priority when false).
  systemAccentSync: boolean;
  // Prompt warning before opening a Telegram Story when Ghost Stories is off.
  warnStoryWithoutGhost: boolean;
  // Enabled Rust linear-time regex ad/spam preset packs & custom rules.
  adRegexPresets: string[];
  adRegexCustom: string[];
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
  sendWithCtrlEnter: boolean;
  photoPickerPlus: boolean;
  photoPickerDatePill: boolean;
  photoPickerCustomFolders: string[];
  // Wave 1 (Nagram / exteraGram UX & Visual).
  doubleTapIncoming: DoubleTapAction;
  doubleTapOutgoing: DoubleTapAction;
  zalgoFilter: boolean;
  codeSyntaxHighlight: boolean;
  renderLatex: boolean;
  composerMarkdownHighlight: boolean;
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
  commandOverrides: Overrides;
  commandOverridesMigrated: boolean;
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
  customNotifications: boolean;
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
  // Wave 7 (Native AyuGram plugin adaptations).
  stripMediaMetadata: boolean;
  showForwardDate: boolean;
  reactionsTotalMode: ReactionsTotalMode;
  betterPreviews: boolean;
  showOwedRings: boolean;
  showMentionAvatars: boolean;
  audioCrossfadeMs: AudioCrossfadeMs;
  touchRippleFx: boolean;
  // Wave 8 (MawGram adaptations: smooth wheel scroll, Quick Chats Dock).
  smoothWheelScroll: boolean;
  smoothWheelSpeed: number;
  quickChatsBarEnabled: boolean;
  quickChatsBarShowNames: boolean;
  quickChatsBarPeersBySlot: Record<string, number[]>;
};

export const REACTIONS_TOTAL_MODES = ["off", "heart", "number"] as const;
export type ReactionsTotalMode = (typeof REACTIONS_TOTAL_MODES)[number];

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
  scrambleScript: "cyber",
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
  chatWallpaperPattern: "none",
  chatWallpaperOpacity: WALLPAPER_DEFAULT_OPACITY,
  chatWallpaperCustom: "",
  folderPosition: "side",
  accentPalette: "glacier",
  customAccentColor: "#e8edf7",
  iconPack: "default",
  iconTint: "adaptive",
  iconGradients: { dark: null, light: null },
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
  voicePlaybackRate: 1,
  audioPlaybackRate: 1,
  streamerMode: false,
  systemAccentSync: false,
  warnStoryWithoutGhost: false,
  adRegexPresets: [],
  adRegexCustom: [],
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
  sendWithCtrlEnter: false,
  photoPickerPlus: true,
  photoPickerDatePill: true,
  photoPickerCustomFolders: [],
  doubleTapIncoming: "reply",
  doubleTapOutgoing: "reply",
  zalgoFilter: true,
  codeSyntaxHighlight: true,
  renderLatex: true,
  composerMarkdownHighlight: true,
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
  commandOverrides: {},
  commandOverridesMigrated: false,
  pluginProtectionLevel: "standard",
  pluginBlockedHashes: [],
  feedCategories: [],
  feedHiddenPeers: [],
  feedIncludeArchived: false,
  roundVideoSize: "default",
  stickerSizePx: 168,
  autoSaveTtlDownloads: false,
  customNotifySound: "default",
  customNotifications: true,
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
  peerTintedGlass: false,
  profileAccentBackground: false,
  collapseHeaderOnScroll: false,
  chatTimelineScrubber: true,
  muteSystemOnRecord: true,
  stripMediaMetadata: false,
  showForwardDate: true,
  reactionsTotalMode: "off",
  betterPreviews: false,
  showOwedRings: false,
  showMentionAvatars: false,
  audioCrossfadeMs: 0,
  touchRippleFx: false,
  smoothWheelScroll: true,
  smoothWheelSpeed: 1.0,
  quickChatsBarEnabled: true,
  quickChatsBarShowNames: true,
  quickChatsBarPeersBySlot: {},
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
const NEURAL_GLOW_COLORS: readonly NeuralGlowColor[] = ["iridescent", "accent", "cyan", "violet", "marble"];
const NEURAL_CURSOR_STYLES: readonly NeuralCursorStyle[] = ["orb", "bar", "underline", "dot", "none"];
const NEURAL_SCRAMBLE_SCRIPTS: readonly NeuralScrambleScript[] = ["cyber", "hellas"];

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
  "sendWithCtrlEnter",
  "photoPickerPlus",
  "photoPickerDatePill",
  "zalgoFilter",
  "codeSyntaxHighlight",
  "renderLatex",
  "composerMarkdownHighlight",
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
  "customNotifications",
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
  "stripMediaMetadata",
  "showForwardDate",
  "betterPreviews",
  "showOwedRings",
  "showMentionAvatars",
  "touchRippleFx",
  "smoothWheelScroll",
  "quickChatsBarEnabled",
  "quickChatsBarShowNames",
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
    const activeRgb = tuneHslContrast(h, Math.min(0.84, sat), 0.44, white, 4.9, "down");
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
  const bubbleSaturation = Math.min(0.66, sat * 0.85);
  const activeRgb = tuneHslContrast(h, bubbleSaturation, 0.30, white, 5.2, "down");
  // The white highlight on outgoing bubbles reduces the contrast of their text.
  const bubbleRgb = tuneHslContrast(h, bubbleSaturation, 0.30, white, 7.6, "down");
  const accentText = wcagContrast(accentRgb, darkInk) >= wcagContrast(accentRgb, white) ? "#06121f" : "#ffffff";
  const irid1 = hslToRgb(h, Math.min(0.92, sat + 0.12), 0.70);
  const irid2 = hslToRgb(h + 38, Math.min(0.92, sat + 0.12), 0.72);
  return {
    accent: rgbToHex(...accentRgb),
    accentText,
    bgActive: rgbToHex(...activeRgb),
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
  const defaultScript: NeuralScrambleScript = out.preset === 11 ? "hellas" : DEFAULT_NEURAL_TYPING.scrambleScript;
  out.scrambleScript = pickEnum(r.scrambleScript, NEURAL_SCRAMBLE_SCRIPTS, defaultScript);
  out.jitter = pickNum(r.jitter, 0, 1, DEFAULT_NEURAL_TYPING.jitter);
  out.maxActive = Math.round(pickNum(r.maxActive, 1, 12, DEFAULT_NEURAL_TYPING.maxActive));
  return out;
}

const TEXT_SIZE_PCT: Record<TextSize, number> = { small: 90, normal: 100, large: 112 };
export const MIN_TEXT_SCALE_PCT = 80;
export const MAX_TEXT_SCALE_PCT = 200;

export function normalizeTextScalePct(pct: number): number {
  if (!Number.isFinite(pct)) return DEFAULTS.textScalePct;
  return Math.max(MIN_TEXT_SCALE_PCT, Math.min(MAX_TEXT_SCALE_PCT, Math.round(pct)));
}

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

function readPendingCommandOverrides(): { commandOverrides: Overrides; commandOverridesMigrated: true } | null {
  try {
    const raw = localStorage.getItem(COMMAND_OVERRIDES_PENDING_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const decoded = decodeOverrides(obj.commandOverrides);
    if (decoded === null) return null;
    return { commandOverrides: decoded, commandOverridesMigrated: true };
  } catch {
    return null;
  }
}

function applyPendingCommandOverrides(loaded: Stored): Stored {
  const pending = readPendingCommandOverrides();
  if (pending) {
    loaded.commandOverrides = pending.commandOverrides;
    loaded.commandOverridesMigrated = pending.commandOverridesMigrated;
  }
  return loaded;
}

export function loadSettings(): Stored {
  let rawStr: string | null = null;
  try {
    rawStr = readMigratedStorage(KEY, LEGACY_KEY);
    const parsed: unknown = JSON.parse(rawStr ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Settings root is not an object");
    }
    const raw = parsed as Record<string, unknown>;
    if (typeof raw.chatWallpaperCustom === "string" && raw.chatWallpaperCustom) {
      legacyWallpaperToMigrate = raw.chatWallpaperCustom;
    }
    return applyPendingCommandOverrides(parseFromRaw(raw));
  } catch {
    const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (!isTauri && rawStr && rawStr.trim().length > 0) {
      try {
        localStorage.setItem(`${KEY}.corrupt`, rawStr);
      } catch {
        // Ignore storage quota/access errors while backing up corrupt settings.
      }
    }
    return applyPendingCommandOverrides(parseFromRaw({}));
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
    commandOverrides: {},
    quickChatsBarPeersBySlot: {},
  };
  out.textSize = pickEnum(raw.textSize, SIZES, DEFAULTS.textSize);
  if (typeof raw.textScalePct === "number" && Number.isFinite(raw.textScalePct)) {
    out.textScalePct = normalizeTextScalePct(raw.textScalePct);
    out.textSize = pctToTextSize(out.textScalePct);
  } else {
    out.textScalePct = textSizeToPct(out.textSize);
  }
  out.glassTier = pickEnum(raw.glassTier, GLASS_TIERS, DEFAULTS.glassTier);
  out.glassTransparency = Math.round(
    pickNum(raw.glassTransparency, 0, 100, DEFAULTS.glassTransparency),
  );
  out.atmosphere = pickEnum(raw.atmosphere, ATMOSPHERES, DEFAULTS.atmosphere);
  out.chatWallpaperPattern = normalizeWallpaperPattern(raw.chatWallpaperPattern);
  out.chatWallpaperOpacity = normalizeWallpaperOpacity(raw.chatWallpaperOpacity);
  out.chatWallpaperCustom = normalizeWallpaperCustom(raw.chatWallpaperCustom);
  out.folderPosition = pickEnum(raw.folderPosition, FOLDER_POSITIONS, DEFAULTS.folderPosition);
  out.accentPalette = pickEnum(raw.accentPalette, ACCENT_PALETTES, DEFAULTS.accentPalette);
  out.customAccentColor = normalizeHexColor(raw.customAccentColor, DEFAULTS.customAccentColor);
  out.iconPack = pickEnum(raw.iconPack, ICON_PACKS, DEFAULTS.iconPack);
  out.iconTint = pickEnum(raw.iconTint, ICON_TINT_MODES, DEFAULTS.iconTint);
  const savedGradients = raw.iconGradients as Partial<Record<"dark" | "light", unknown>> | undefined;
  const parseGradient = (value: unknown): IconGradient | null => {
    if (!Array.isArray(value) || value.length !== 2) return null;
    const start = normalizeHexColor(value[0], "");
    const end = normalizeHexColor(value[1], "");
    return start && end ? [start, end] : null;
  };
  out.iconGradients = {
    dark: parseGradient(savedGradients?.dark),
    light: parseGradient(savedGradients?.light),
  };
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
  out.reactionsTotalMode = pickEnum(
    raw.reactionsTotalMode,
    REACTIONS_TOTAL_MODES,
    DEFAULTS.reactionsTotalMode,
  );
  if (
    typeof raw.audioCrossfadeMs === "number" &&
    (AUDIO_CROSSFADE_OPTIONS as readonly number[]).includes(raw.audioCrossfadeMs)
  ) {
    out.audioCrossfadeMs = raw.audioCrossfadeMs as AudioCrossfadeMs;
  }
  out.doubleRmbAction = pickEnum(raw.doubleRmbAction, DOUBLE_RMB_ACTIONS, DEFAULTS.doubleRmbAction);
  const catalogRaw = Object.prototype.hasOwnProperty.call(raw, "commandOverrides") ? raw.commandOverrides : undefined;
  const hydratedCommands = hydrateOverrides(catalogRaw, out.doubleRmbAction, raw.commandOverridesMigrated === true);
  if (hydratedCommands === null) {
    out.commandOverrides = {};
    out.commandOverridesMigrated = true;
  } else {
    out.commandOverrides = hydratedCommands.overrides;
    out.commandOverridesMigrated = hydratedCommands.migrationComplete;
  }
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
        if (/^[0-9a-f]{64}$/.test(norm)) {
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
    const seenIds = new Set<string>();
    for (const c of raw.feedCategories) {
      if (!c || typeof c !== "object") continue;
      const obj = c as Partial<FeedCategory>;
      const id = typeof obj.id === "string" ? [...obj.id.trim()].slice(0, 32).join("") : "";
      const name = typeof obj.name === "string" ? [...obj.name.trim()].slice(0, 32).join("") : "";
      const emoji = typeof obj.emoji === "string" ? [...obj.emoji.trim()].slice(0, 8).join("") : "📁";
      const peerIds = Array.isArray(obj.peerIds)
        ? [...new Set(obj.peerIds.filter((p): p is number => typeof p === "number" && Number.isSafeInteger(p)))].slice(0, 200)
        : [];
      if (id && name && !seenIds.has(id)) {
        seenIds.add(id);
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
    const uniq = new Set<number>();
    for (const id of raw.adBlockWhitelist) {
      if (typeof id === "number" && Number.isSafeInteger(id) && id !== 0) {
        uniq.add(id);
        if (uniq.size >= 500) break;
      }
    }
    out.adBlockWhitelist = [...uniq];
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
  out.smoothWheelSpeed = Math.round(pickNum(raw.smoothWheelSpeed, 0.5, 2.0, DEFAULTS.smoothWheelSpeed) * 20) / 20;
  if (raw.quickChatsBarPeersBySlot && typeof raw.quickChatsBarPeersBySlot === "object" && !Array.isArray(raw.quickChatsBarPeersBySlot)) {
    const map: Record<string, number[]> = {};
    for (const [slotKey, list] of Object.entries(raw.quickChatsBarPeersBySlot as Record<string, unknown>)) {
      if (typeof slotKey !== "string" || slotKey.length > 64 || !Array.isArray(list)) continue;
      const uniq: number[] = [];
      for (const id of list) {
        if (typeof id === "number" && Number.isSafeInteger(id) && !uniq.includes(id)) {
          uniq.push(id);
          if (uniq.length >= 24) break;
        }
      }
      if (uniq.length > 0) map[slotKey] = uniq;
    }
    out.quickChatsBarPeersBySlot = map;
  }
  if (typeof raw.voicePlaybackRate === "number" && [0.75, 1, 1.25, 1.5, 1.75, 2].includes(raw.voicePlaybackRate)) {
    out.voicePlaybackRate = raw.voicePlaybackRate;
  }
  if (typeof raw.audioPlaybackRate === "number" && [0.75, 1, 1.25, 1.5, 1.75, 2].includes(raw.audioPlaybackRate)) {
    out.audioPlaybackRate = raw.audioPlaybackRate;
  }
  if (typeof raw.streamerMode === "boolean") {
    out.streamerMode = raw.streamerMode;
  }
  if (typeof raw.systemAccentSync === "boolean") {
    out.systemAccentSync = raw.systemAccentSync;
  }
  if (typeof raw.warnStoryWithoutGhost === "boolean") {
    out.warnStoryWithoutGhost = raw.warnStoryWithoutGhost;
  }
  if (Array.isArray(raw.adRegexPresets)) {
    out.adRegexPresets = raw.adRegexPresets
      .filter((s): s is string => typeof s === "string")
      .slice(0, 32);
  }
  if (Array.isArray(raw.adRegexCustom)) {
    out.adRegexCustom = raw.adRegexCustom
      .filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 512)
      .slice(0, 128);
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

export const settings = $state<Stored>(loadSettings());
setUnicodeShieldEnabled(settings.zalgoFilter);

let wallpaperStoredInIndexedDb = false;
let wallpaperStorageRevision = 0;
let wallpaperHydrationPending = false;

/** Persist a custom tile outside the settings JSON before saving its selection. */
export async function storeCustomWallpaperAsset(
  value: string,
  revision = cancelPendingWallpaperPersistence(),
): Promise<string> {
  if (!isWallpaperStorageAvailable()) throw new Error("Локальное хранилище обоев недоступно.");
  const write = wallpaperWriteChain.catch(() => undefined).then(async () => {
    if (revision !== wallpaperStorageRevision) return settings.chatWallpaperCustom;
    const stored = await storeWallpaperCustom(value);
    if (revision !== wallpaperStorageRevision) {
      // A newer import or a manual selection won while the transaction was open.
      // Restore the still-active asset before the next queued writer starts.
      await storeWallpaperCustom(settings.chatWallpaperCustom);
      return settings.chatWallpaperCustom;
    }
    wallpaperStoredInIndexedDb = true;
    legacyWallpaperToMigrate = "";
    return stored;
  });
  wallpaperWriteChain = write.then(() => undefined, () => undefined);
  return write;
}

export function cancelPendingWallpaperPersistence(): number {
  wallpaperHydrationPending = false;
  return ++wallpaperStorageRevision;
}

export function getWallpaperPersistenceRevision(): number {
  return wallpaperStorageRevision;
}

let wallpaperWriteChain: Promise<void> = Promise.resolve();

function hydrateCustomWallpaper() {
  if (typeof window === "undefined" || !isWallpaperStorageAvailable()) return;
  const legacyAsset = legacyWallpaperToMigrate;
  const revision = ++wallpaperStorageRevision;
  wallpaperHydrationPending = true;
  if (legacyAsset) {
    const write = storeCustomWallpaperAsset(legacyAsset, revision);
    void write.then((stored) => {
      if (revision !== wallpaperStorageRevision) return;
      wallpaperHydrationPending = false;
      settings.chatWallpaperCustom = stored;
      applyVisualSettings();
      persistSettingsNow();
    }).catch(() => {
      if (revision === wallpaperStorageRevision) wallpaperHydrationPending = false;
      // Keep the legacy inline value in localStorage if migration cannot finish.
    });
    return;
  }
  void loadWallpaperCustom().then((asset) => {
    if (revision !== wallpaperStorageRevision) return;
    wallpaperHydrationPending = false;
    wallpaperStoredInIndexedDb = true;
    if (asset) {
      settings.chatWallpaperCustom = asset;
      applyVisualSettings();
    } else if (settings.chatWallpaperPattern === "custom") {
      settings.chatWallpaperPattern = "doodles";
      applyVisualSettings();
    }
  }).catch(() => {
    if (revision === wallpaperStorageRevision) wallpaperHydrationPending = false;
    // Keep the empty settings field until IndexedDB is available again.
  });
}

function setVar(name: string, value: string) {
  const style = document.documentElement.style;
  if (style.getPropertyValue(name) !== value) style.setProperty(name, value);
}

/** Applies the text size to the whole interface. */
export function applyTextSize() {
  const rawPct =
    typeof settings.textScalePct === "number" && Number.isFinite(settings.textScalePct)
      ? settings.textScalePct
      : textSizeToPct(pickEnum(settings.textSize, SIZES, DEFAULTS.textSize));
  const pct = normalizeTextScalePct(rawPct);
  const textScale = pct / 100;
  const textScaleStr = String(Number(textScale.toFixed(4)));
  const uiScaleStr = String(Number(Math.max(0.85, Math.min(1.35, pct / 100)).toFixed(4)));
  setVar("--scale", textScaleStr);
  setVar("--text-scale", textScaleStr);
  setVar("--ui-scale", uiScaleStr);
}

export const visualTransition = $state({
  prevChatBg: "",
  seq: 0,
});

let lastAtmosphere: string | null = null;
let lastTheme: string | null = null;
let lastAppliedChatBg = "";
let chatBgReadFrame = 0;
let themeReadyScheduled = false;
let atmClearTimer: ReturnType<typeof setTimeout> | null = null;

let lastGlassInputs = "";
let lastPaletteInputs = "";
const NAMED_ACCENTS = {
  light: { glacier: "#2c558c", emerald: "#12784e", violet: "#6338c8", amber: "#a35600", rose: "#b82555", graphite: "#434e5a" },
  dark: { glacier: "#9bc8ff", emerald: "#3ecf8e", violet: "#a78bfa", amber: "#f0a43c", rose: "#f47296", graphite: "#b6c2cf" },
};

/** Applies visual texture, glow, atmosphere, and folder layout attributes to `:root`. */
export function applyVisualSettings(themeOverride?: "dark" | "light") {
  if (typeof document === "undefined") return;
  const ds = document.documentElement.dataset;
  const style = document.documentElement.style;
  const removeVar = (name: string) => {
    if (style.getPropertyValue(name)) style.removeProperty(name);
  };
  const setData = (key: string, value: string) => {
    if (ds[key] !== value) ds[key] = value;
  };
  const isLight = (themeOverride ?? ds.theme) === "light";
  const currentTheme = isLight ? "light" : "dark";
  setVar("--chat-pattern", wallpaperBackground(settings.chatWallpaperPattern, settings.chatWallpaperOpacity, currentTheme, settings.chatWallpaperCustom));
  const nextAtm = pickEnum(settings.atmosphere, ATMOSPHERES, DEFAULTS.atmosphere);
  const backgroundChanged = lastAtmosphere !== nextAtm || lastTheme !== currentTheme;
  if (backgroundChanged && ds.themeReady === "true" && lastTheme !== null &&
      ds.reducedMotion !== "true" && ds.eco !== "true" && ds.bgIdle !== "true" &&
      !(typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)) {
    const prevChatBg =
      lastAppliedChatBg ||
      getComputedStyle(document.documentElement).getPropertyValue("--chat-bg").trim();
    if (prevChatBg) {
      visualTransition.prevChatBg = prevChatBg;
      visualTransition.seq += 1;
      if (atmClearTimer !== null) clearTimeout(atmClearTimer);
      atmClearTimer = setTimeout(() => {
        atmClearTimer = null;
        visualTransition.prevChatBg = "";
      }, 600);
    }
  }

  setData("hq", settings.highQuality ? "true" : "false");
  const tier = pickEnum(settings.glassTier, GLASS_TIERS, DEFAULTS.glassTier);
  setData("glass", tier);
  const transparencyPct = Math.round(pickNum(settings.glassTransparency, 0, 100, DEFAULTS.glassTransparency));
  const t = transparencyPct / 100;
  setData("glassTransparency", String(transparencyPct));
  setVar("--glass-transparency", String(Number(t.toFixed(3))));
  setVar("--glass-frost", String(Number((1 - t).toFixed(3))));
  const glassEnabled = settings.highQuality && transparencyPct > 0;
  const { surfaceAlpha, panelAlpha, elevatedAlpha, drawerAlpha } =
    computeGlassSurfaceAlphas(tier, transparencyPct, currentTheme);

  const baseBlur = tier === "realistic" ? 8 : tier === "natural" ? 16 : 24;
  const blurPx = Math.max(tier === "realistic" ? 7 : 12, Math.round((baseBlur + (tier === "realistic" ? 8 : 6) * (1 - t)) * 10) / 10);
  const panelBlurPx = Math.max(14, Math.round((baseBlur + 7 + 8 * (1 - t)) * 10) / 10);
  const sat = tier === "realistic" ? (isLight ? 2.0 : 2.2) : tier === "natural" ? (isLight ? 1.6 : 1.75) : 1.15;
  const bright = tier === "realistic" ? (isLight ? 1.04 : 1.08) : isLight ? 1.01 : 1.03;
  const contrastPart = tier === "realistic" ? (isLight ? " contrast(1.03)" : " contrast(1.06)") : "";

  setVar("--glass-surface-alpha", surfaceAlpha.toFixed(3));
  setVar("--glass-panel-alpha", panelAlpha.toFixed(3));
  setVar("--glass-elevated-alpha", elevatedAlpha.toFixed(3));
  setVar("--glass-drawer-alpha", drawerAlpha.toFixed(3));
  // Eco suppresses these filters in CSS. Keep the latest settings ready for restore.
  if (!settings.highQuality) {
    removeVar("--glass-blur");
    removeVar("--glass-panel-blur");
  } else if (!glassEnabled) {
    setVar("--glass-blur", "none");
    setVar("--glass-panel-blur", "none");
  } else {
    setVar("--glass-blur", `blur(${blurPx}px) saturate(${sat})${contrastPart} brightness(${bright})`);
    setVar("--glass-panel-blur", `blur(${panelBlurPx}px) saturate(${Math.max(1.1, sat - 0.1).toFixed(2)})${contrastPart} brightness(${bright})`);
  }
  setData("atmosphere", nextAtm);
  lastAtmosphere = nextAtm;
  lastTheme = currentTheme;
  if (!themeReadyScheduled) {
    themeReadyScheduled = true;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        document.documentElement.dataset.themeReady = "true";
      });
    } else {
      ds.themeReady = "true";
    }
  }
  setData("folders", pickEnum(settings.folderPosition, FOLDER_POSITIONS, DEFAULTS.folderPosition));
  const enumRadius = pickEnum(settings.bubbleRadius, BUBBLE_RADII, DEFAULTS.bubbleRadius);
  let bubblePct = Math.round(pickNum(settings.bubbleRadiusPct, 0, 100, bubbleRadiusToPct(enumRadius)));
  if (pctToBubbleRadius(bubblePct) !== enumRadius) {
    bubblePct = bubbleRadiusToPct(enumRadius);
  }
  const { outer, inner } = bubblePctToPx(bubblePct);
  setVar("--bubble-radius", `${outer}px`);
  setVar("--bubble-inner-radius", `${inner}px`);
  const enumDensity = pickEnum(settings.listDensity, LIST_DENSITIES, DEFAULTS.listDensity);
  let densityPct = Math.round(pickNum(settings.listDensityPct, 0, 100, listDensityToPct(enumDensity)));
  if (pctToListDensity(densityPct) !== enumDensity) {
    densityPct = listDensityToPct(enumDensity);
  }
  setData("density", enumDensity);
  const densityMetrics = listDensityPctToMetrics(densityPct);
  setVar("--list-row-height", `${densityMetrics.rowHeight}px`);
  setVar("--list-avatar-size", `${densityMetrics.avatarSize}px`);
  setVar("--list-row-pad-x", `${densityMetrics.padX}px`);
  setVar("--list-row-gap", `${densityMetrics.gap}px`);
  setVar("--list-row-radius", `${densityMetrics.radius}px`);
  const avatarRadius = Math.round(pickNum(settings.avatarRadiusPct, 0, 50, DEFAULTS.avatarRadiusPct));
  setVar("--avatar-radius", `${avatarRadius}%`);
  const roundPx = roundVideoSizeToPx(pickEnum(settings.roundVideoSize, ROUND_VIDEO_SIZES, DEFAULTS.roundVideoSize));
  setVar("--round-size", `${roundPx}px`);
  const stickerPx = Math.round(pickNum(settings.stickerSizePx, 120, 260, DEFAULTS.stickerSizePx));
  setVar("--sticker-size", `${stickerPx}px`);
  setData("hideBubbleTails", settings.hideBubbleTails ? "true" : "false");
  setUnicodeShieldEnabled(settings.zalgoFilter);
  const glarePct = Math.round(pickNum(settings.glassGlareIntensity, 0, 100, DEFAULTS.glassGlareIntensity));
  const glareFactor = glassEnabled && settings.glassGlareEnabled ? glarePct / 100 : 0;
  setData("glare", glareFactor > 0 ? "on" : "off");
  setVar("--glass-glare-opacity", (0.78 * glareFactor).toFixed(3));
  setVar("--glass-panel-glare-opacity", (0.72 * glareFactor).toFixed(3));
  setVar("--glass-chromatic-glare-opacity", (0.86 * glareFactor).toFixed(3));
  const pressStyle = pickEnum(settings.pressStyle, PRESS_STYLES, DEFAULTS.pressStyle);
  const animSpeed = pickEnum(settings.animSpeed, ANIM_SPEEDS, DEFAULTS.animSpeed);
  setData("pressStyle", pressStyle);
  setData("animSpeed", animSpeed);
  setData("touchShine", settings.glassTouchShine && glassEnabled ? "on" : "off");
  setData("glassSelection", settings.glassSelectionFrame ? "on" : "off");
  setVar("--anim-speed-scale", animSpeed === "fast" ? "0.72" : animSpeed === "smooth" ? "1.35" : "1");
  // perfEco evicts on hide and refreshes once on restore, using the current settings.
  const glassInputs = [glassEnabled, tier].join("|");
  if (lastGlassInputs !== glassInputs) {
    if (ds.eco !== "true") refreshAllGlass();
    lastGlassInputs = glassInputs;
  }

  const iconPack = pickEnum(settings.iconPack, ICON_PACKS, DEFAULTS.iconPack);
  setData("iconPack", iconPack);
  const iconTint = pickEnum(settings.iconTint, ICON_TINT_MODES, DEFAULTS.iconTint);
  setData("iconTint", iconTint);
  const accent = pickEnum(settings.accentPalette, ACCENT_PALETTES, DEFAULTS.accentPalette);
  setData("accent", accent);
  const effectiveGradient = iconTint !== "mono" ? settings.iconGradients[currentTheme] : null;
  const desktopTheme = (ds.iconTheme ?? ds.theme) === "light" ? "light" : "dark";
  const rawDesktopGradient = iconTint !== "mono" ? settings.iconGradients[desktopTheme] : null;
  // Keep only the last values. Gradient pairs can be edited in place.
  const paletteInputs = JSON.stringify([
    currentTheme, ds.theme, desktopTheme, iconPack, iconTint, accent,
    accent === "custom" ? settings.customAccentColor : null,
    effectiveGradient, rawDesktopGradient, effectiveGradient && tier, effectiveGradient && transparencyPct,
  ]);
  if (!backgroundChanged && paletteInputs === lastPaletteInputs && !desktopAppearanceNeedsRetry) return;
  const derived = accent === "custom" ? deriveCustomAccentTokens(settings.customAccentColor, currentTheme) : null;
  if (derived) {
    setVar("--accent", derived.accent);
    setVar("--accent-text", derived.accentText);
    setVar("--bg-active", derived.bgActive);
    setVar("--bubble-out", derived.bubbleOut);
    setVar("--link", derived.link);
    setVar("--stage-accent", derived.stageAccent);
  } else {
    for (const prop of ["--accent", "--accent-text", "--bg-active", "--bubble-out", "--link", "--stage-accent"]) {
      removeVar(prop);
    }
  }
  if (effectiveGradient) {
    const tintStrength = iconTint === "accent" ? "accent" : "adaptive";
    const resolved = resolveAdaptiveGradientForGlass({
      source: effectiveGradient,
      theme: currentTheme,
      tint: tintStrength,
      surfaceAlpha,
      elevatedAlpha,
    });
    const [iStart, iEnd] = resolved.icon;
    const [gStart, gEnd] = resolved.glass;
    const [pStart, pEnd] = resolved.prism;
    const activeAccentHex = accent === "custom" ? derived!.accent : NAMED_ACCENTS[currentTheme][accent];
    const accentResolved = resolveAdaptiveGradient({
      source: effectiveGradient,
      theme: currentTheme,
      tint: tintStrength,
      backgrounds: buildAccentSurfaceBackgrounds(activeAccentHex),
    });
    setData("iconGradientBacking", resolved.useBacking ? "true" : "false");
    setVar("--icon-gradient-start", iStart);
    setVar("--icon-gradient-end", iEnd);
    setVar("--icon-gradient-start-default", iStart);
    setVar("--icon-gradient-end-default", iEnd);
    setVar("--icon-gradient-start-on-accent", accentResolved.icon[0]);
    setVar("--icon-gradient-end-on-accent", accentResolved.icon[1]);
    setVar(
      "--theme-glass-tint",
      `linear-gradient(132deg, color-mix(in srgb, ${gStart} ${isLight ? "6%" : "8%"}, transparent), transparent 50%, color-mix(in srgb, ${gEnd} ${isLight ? "5%" : "7%"}, transparent))`,
    );
    setVar(
      "--theme-glass-tint-panel",
      `linear-gradient(135deg, color-mix(in srgb, ${gStart} ${isLight ? "4%" : "5%"}, transparent), transparent 52%, color-mix(in srgb, ${gEnd} ${isLight ? "3.5%" : "4.5%"}, transparent))`,
    );
    setVar(
      "--theme-glass-tint-static",
      `linear-gradient(140deg, color-mix(in srgb, ${gStart} ${isLight ? "2.5%" : "3.5%"}, transparent), transparent 56%, color-mix(in srgb, ${gEnd} ${isLight ? "2%" : "3%"}, transparent))`,
    );
    setVar("--irid-cyan", `color-mix(in srgb, ${pStart} ${isLight ? "12%" : "18%"}, transparent)`);
    setVar("--irid-violet", `color-mix(in srgb, ${pEnd} ${isLight ? "10%" : "14%"}, transparent)`);
  } else {
    if (derived) {
      setVar("--irid-cyan", derived.iridCyan);
      setVar("--irid-violet", derived.iridViolet);
    } else {
      removeVar("--irid-cyan");
      removeVar("--irid-violet");
    }
    setData("iconGradientBacking", "false");
    removeVar("--icon-gradient-start");
    removeVar("--icon-gradient-end");
    removeVar("--icon-gradient-start-default");
    removeVar("--icon-gradient-end-default");
    removeVar("--icon-gradient-start-on-accent");
    removeVar("--icon-gradient-end-on-accent");
    removeVar("--theme-glass-tint");
    removeVar("--theme-glass-tint-panel");
    removeVar("--theme-glass-tint-static");
  }
  const tray = rawDesktopGradient && resolveAdaptiveGradient({
    source: rawDesktopGradient,
    theme: desktopTheme,
    tint: iconTint === "accent" ? "accent" : "adaptive",
    backgrounds: TRAY_SURFACE_BACKGROUNDS[desktopTheme],
  });
  syncDesktopAppearance(document.documentElement, resolveDesktopIcon(iconPack), tray && [...tray.icon]);
  lastPaletteInputs = paletteInputs;
  // Several chat backgrounds reference the active accent or gradient via CSS variables.
  // Defer the computed read by a frame to avoid forcing synchronous full-document
  // style recalc right after updating dozens of root variables/attributes.
  if (typeof getComputedStyle === "function") {
    if (typeof requestAnimationFrame === "function") {
      if (chatBgReadFrame) cancelAnimationFrame(chatBgReadFrame);
      chatBgReadFrame = requestAnimationFrame(() => {
        chatBgReadFrame = 0;
        lastAppliedChatBg = getComputedStyle(document.documentElement).getPropertyValue("--chat-bg").trim();
      });
    } else {
      lastAppliedChatBg = getComputedStyle(document.documentElement).getPropertyValue("--chat-bg").trim();
    }
  }
}

const persistTimer = createIdleTimer(180, persistSettingsNow);

let confirmedMirroredGroqKey: string | null = null;
let pendingMirroredGroqKey: string | null = null;
let secretsHydrated = false;
let groqKeyGen = 0;
let secretChain: Promise<void> = Promise.resolve();
let vaultHydration: Promise<void> | null = null;

export const groqKeyVaultState = $state<{ error: string | null; saving: boolean }>({
  error: null,
  saving: false,
});

/** Only direct edits can supersede an outstanding read from the OS vault. */
export function editGroqKey(raw: string): Promise<boolean> {
  settings.groqApiKey = raw.trim();
  const res = mirrorGroqKeyToVault(settings.groqApiKey, true);
  saveSettings();
  return res;
}

/** Retries persisting the current in-memory Groq API key to the OS vault after a write error. */
export function retryGroqKeyVaultSave(): Promise<boolean> {
  return mirrorGroqKeyToVault(settings.groqApiKey, true);
}

function mirrorGroqKeyToVault(keyVal: string, explicit = false): Promise<boolean> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    groqKeyVaultState.error = null;
    groqKeyVaultState.saving = false;
    return Promise.resolve(true);
  }
  const trimmed = keyVal.trim();
  // Before the first vault read the in-memory value may be stale legacy data.
  if (!secretsHydrated && !explicit && groqKeyGen === 0) return Promise.resolve(true);
  if (trimmed === confirmedMirroredGroqKey && pendingMirroredGroqKey === null && !groqKeyVaultState.error) {
    return Promise.resolve(true);
  }
  if (trimmed === pendingMirroredGroqKey) return secretChain.then(() => !groqKeyVaultState.error);
  pendingMirroredGroqKey = trimmed;
  const myGen = ++groqKeyGen;
  if (explicit) {
    groqKeyVaultState.error = null;
    groqKeyVaultState.saving = true;
  }
  const write = secretChain.then(async (): Promise<boolean> => {
    if (myGen !== groqKeyGen) return true;
    const { api, describeError } = await import("./ipc");
    if (myGen !== groqKeyGen) return true;
    try {
      if (trimmed) await api.secretSet("groq_api_key", trimmed);
      else await api.secretDelete("groq_api_key");
      if (myGen === groqKeyGen) {
        confirmedMirroredGroqKey = trimmed;
        pendingMirroredGroqKey = null;
        groqKeyVaultState.error = null;
        groqKeyVaultState.saving = false;
        if (!secretsHydrated) {
          secretsHydrated = true;
          persistSettingsNow();
        }
      }
      return true;
    } catch (err) {
      // Clear pending marker so retry / next `saveSettings()` can retry failed IPC.
      if (myGen === groqKeyGen) {
        pendingMirroredGroqKey = null;
        groqKeyVaultState.saving = false;
        if (explicit) {
          groqKeyVaultState.error = describeError(err);
        }
      }
      return false;
    }
  });
  secretChain = write.then(
    () => {},
    () => {},
  );
  return write;
}

/** Hydrates groqApiKey from the DPAPI-encrypted Rust vault and scrubs any legacy plaintext localStorage copy. */
export async function hydrateSettingsSecretsFromVault(): Promise<void> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  if (vaultHydration) return vaultHydration;
  try {
    localStorage.removeItem(`${KEY}.corrupt`);
  } catch {
    // Ignore storage access errors while scrubbing legacy corrupt backup.
  }
  const startGen = groqKeyGen;
  const run = secretChain
    .then(async () => {
      const { api } = await import("./ipc");
      const vaulted = (await api.secretGet("groq_api_key"))?.trim() ?? "";
      if (startGen !== groqKeyGen || (!secretsHydrated && startGen > 0)) return;
      const inMem = settings.groqApiKey.trim();
      if (vaulted && !inMem) {
        confirmedMirroredGroqKey = vaulted;
        pendingMirroredGroqKey = null;
        secretsHydrated = true;
        settings.groqApiKey = vaulted;
        if (settingsStorage.status === "deferred") persistSettingsNow();
      } else if (!vaulted && inMem) {
        await api.secretSet("groq_api_key", inMem);
        if (startGen !== groqKeyGen) return;
        confirmedMirroredGroqKey = inMem;
        pendingMirroredGroqKey = null;
        secretsHydrated = true;
        persistSettingsNow();
      } else if (vaulted) {
        // Prefer the authoritative OS-vaulted key over any stale legacy localStorage copy.
        confirmedMirroredGroqKey = vaulted;
        pendingMirroredGroqKey = null;
        secretsHydrated = true;
        settings.groqApiKey = vaulted;
        persistSettingsNow();
      } else {
        confirmedMirroredGroqKey = "";
        pendingMirroredGroqKey = null;
        secretsHydrated = true;
        if (settingsStorage.status === "deferred") persistSettingsNow();
      }
    })
    .catch(() => {
      // Vault unavailable: leave `secretsHydrated = false` so unrelated saves never wipe it.
    });
  secretChain = run;
  vaultHydration = run;
  try {
    await run;
  } finally {
    if (vaultHydration === run) vaultHydration = null;
  }
}

/** Resets secret hydration tracking and returns the pending queue (tests only). */
export function _resetSettingsSecretsForTest(): void {
  confirmedMirroredGroqKey = null;
  groqKeyVaultState.error = null;
  groqKeyVaultState.saving = false;
  pendingMirroredGroqKey = null;
  secretsHydrated = false;
  groqKeyGen = 0;
  secretChain = Promise.resolve();
  vaultHydration = null;
}

export function _flushSettingsSecretsForTest(): Promise<void> {
  return secretChain;
}

export type PersistStatus = "written" | "deferred" | "failed";
export const settingsStorage = $state<{ failed: boolean; status: PersistStatus }>({ failed: false, status: "written" });

function persistSettingsNow(): PersistStatus {
  persistTimer.cancel();
  try {
    let settingsCopy: Record<string, unknown> = { ...settings };
    const pendingLegacyWallpaper = !wallpaperStoredInIndexedDb ? legacyWallpaperToMigrate : "";
    const { chatWallpaperCustom: _wallpaper, ...withoutWallpaper } = settingsCopy;
    settingsCopy = pendingLegacyWallpaper ? { ...withoutWallpaper, chatWallpaperCustom: pendingLegacyWallpaper } : withoutWallpaper;
    const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
    if (inTauri) {
      mirrorGroqKeyToVault(settings.groqApiKey);
      // Do not rewrite a legacy plaintext record until a durable copy exists.
      // No new plaintext copy is created. A successful migration flushes the pending preferences.
      if (!secretsHydrated && JSON.parse(localStorage.getItem(KEY) ?? "{}")?.groqApiKey) {
        settingsStorage.status = "deferred";
        return "deferred";
      }
      const { groqApiKey: _redacted, ...safeCopy } = settingsCopy;
      localStorage.setItem(KEY, JSON.stringify(safeCopy));
    } else {
      localStorage.setItem(KEY, JSON.stringify(settingsCopy));
    }
    try {
      localStorage.removeItem(COMMAND_OVERRIDES_PENDING_KEY);
    } catch {
      // Ignore cleanup failures after the main settings record is safely written.
    }
    settingsStorage.failed = false;
    settingsStorage.status = "written";
    return "written";
  } catch {
    settingsStorage.failed = true;
    settingsStorage.status = "failed";
    return "failed";
  }
}

let settingsRevision = 0;

/** Monotonic counter incremented whenever settings are mutated/scheduled/saved. */
export function getSettingsRevision(): number {
  return settingsRevision;
}

/** Schedules settings persistence without blocking continuous slider drags. */
export function saveSettingsDebounced(delayMs?: number) {
  settingsRevision += 1;
  persistTimer.schedule(delayMs);
}

export function flushSettings() {
  if (persistTimer.pending || settingsStorage.failed) {
    settingsRevision += 1;
    persistSettingsNow();
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushSettings);
}

export function saveSettingsOnly() {
  settingsRevision += 1;
  persistSettingsNow();
}

/** Validates, persists, and propagates write errors for command override changes. */
export function saveCommandOverrides(next: Overrides): void {
  const decoded = decodeOverrides(next);
  if (decoded === null) {
    throw new Error("Некорректные настройки сочетаний команд.");
  }
  const previousOverrides = settings.commandOverrides;
  const previousMigrated = settings.commandOverridesMigrated;
  settings.commandOverrides = decoded;
  settings.commandOverridesMigrated = true;
  settingsRevision += 1;
  const status = persistSettingsNow();
  if (status === "deferred") {
    try {
      localStorage.setItem(
        COMMAND_OVERRIDES_PENDING_KEY,
        JSON.stringify({ commandOverrides: decoded, commandOverridesMigrated: true }),
      );
      return;
    } catch {
      settings.commandOverrides = previousOverrides;
      settings.commandOverridesMigrated = previousMigrated;
      throw new Error("Не удалось сохранить сочетания команд. Проверьте доступ к локальному хранилищу.");
    }
  }
  if (status === "failed") {
    settings.commandOverrides = previousOverrides;
    settings.commandOverridesMigrated = previousMigrated;
    throw new Error("Не удалось сохранить сочетания команд. Проверьте доступ к локальному хранилищу.");
  }
}

/** Removes one account's pinned peers while preserving the rest of settings. */
export function clearQuickChatsBarSlot(slot: string): boolean {
  if (!slot || !Object.prototype.hasOwnProperty.call(settings.quickChatsBarPeersBySlot, slot)) return true;
  const next = { ...settings.quickChatsBarPeersBySlot };
  delete next[slot];
  settings.quickChatsBarPeersBySlot = next;
  saveSettingsOnly();
  return !settingsStorage.failed;
}

export function saveSettings() {
  settingsRevision += 1;
  applyTextSize();
  applyVisualSettings();
  persistSettingsNow();
}

function saveSettingsWithTheme(themeOverride?: "dark" | "light") {
  settingsRevision += 1;
  applyTextSize();
  applyVisualSettings(themeOverride);
  return persistSettingsNow();
}

/** Retry writing the current settings without applying an older backup again. */
export async function retrySettingsPersistence(): Promise<PersistStatus> {
  const status = persistSettingsNow();
  if (status !== "deferred") return status;
  // Read the authoritative vault instead of overwriting it with the legacy key.
  // Concurrent calls share the in-flight hydration; a later explicit retry can
  // recover from a transient startup failure.
  await hydrateSettingsSecretsFromVault();
  return persistSettingsNow();
}

hydrateCustomWallpaper();

export function getSettingsDefaultsSnapshot(): Record<string, unknown> {
  return {
    ...DEFAULTS,
    iconGradients: { ...DEFAULTS.iconGradients },
    adBlockWhitelist: [...DEFAULTS.adBlockWhitelist],
    keepLocallyPeers: [...DEFAULTS.keepLocallyPeers],
    contextQuickActions: [...DEFAULTS.contextQuickActions],
    pluginBlockedHashes: [...DEFAULTS.pluginBlockedHashes],
    feedCategories: [],
    feedHiddenPeers: [],
    linkGuardAllowlist: [...DEFAULTS.linkGuardAllowlist],
    photoPickerCustomFolders: [...DEFAULTS.photoPickerCustomFolders],
    neuralTyping: { ...DEFAULT_NEURAL_TYPING },
    commandOverrides: {},
    quickChatsBarPeersBySlot: {},
  };
}

const BACKUP_APPEARANCE_KEYS = [
  "textSize", "textScalePct", "highQuality", "glassTier", "glassTransparency", "atmosphere",
  "chatWallpaperPattern", "chatWallpaperOpacity", "chatWallpaperCustom",
  "glassGlareEnabled", "glassGlareIntensity", "pressStyle", "animSpeed", "glassTouchShine",
  "glassSelectionFrame", "peerTintedGlass", "profileAccentBackground", "pauseAnimationsOnScroll",
  "folderPosition", "accentPalette", "customAccentColor", "iconPack", "iconTint", "iconGradients",
  "bubbleRadius", "bubbleRadiusPct", "listDensity", "listDensityPct", "avatarRadiusPct",
  "hideBubbleTails", "chatHeaderStyle", "chatHeaderUnreadBadge", "chatEnterAnim",
  "overscrollPreset", "overscrollBounce", "overscrollZoom", "roundVideoSize", "stickerSizePx",
  "systemAccentSync", "neuralTyping", "touchRippleFx", "wideChannelPosts", "replaceEditedWithIcon",
  "smoothWheelScroll", "smoothWheelSpeed", "photoPickerDatePill", "photoPickerPlus",
] as const satisfies readonly (keyof Stored)[];

// A visual preset is a narrow patch, never a whole-settings import.
// Keep theme, zoom, saved custom colours and animation preferences intact.
export const TELEGRAM_APPEARANCE = {
  atmosphere: "classic",
  accentPalette: "glacier",
  systemAccentSync: false,
  iconPack: "default",
  iconTint: "mono",
  chatHeaderStyle: "bar",
  avatarRadiusPct: 50,
  bubbleRadius: "compact",
  bubbleRadiusPct: 30,
  hideBubbleTails: false,
  listDensity: "comfortable",
  listDensityPct: 35,
  glassTier: "soft",
  glassTransparency: 0,
  glassGlareEnabled: false,
  glassSelectionFrame: false,
  peerTintedGlass: false,
  profileAccentBackground: false,
  glassTouchShine: false,
  pressStyle: "soft",
  touchRippleFx: false,
} as const satisfies Partial<Pick<Stored, typeof BACKUP_APPEARANCE_KEYS[number]>>;

type AppearanceKey = keyof typeof TELEGRAM_APPEARANCE;
const telegramKeys = Object.keys(TELEGRAM_APPEARANCE) as AppearanceKey[];

export function matchesTelegramAppearance(): boolean {
  return telegramKeys.every((key) => settings[key] === TELEGRAM_APPEARANCE[key]);
}

export function applyTelegramAppearance(): () => void {
  const previous = telegramKeys.map((key) => [key, settings[key]] as const);
  Object.assign(settings, TELEGRAM_APPEARANCE);
  saveSettings();
  return () => {
    // Preserve subsequent manual edits. A slider and its enum form one value.
    const changed = new Set(telegramKeys.filter((key) => settings[key] !== TELEGRAM_APPEARANCE[key]));
    for (const [key, pct] of [["bubbleRadius", "bubbleRadiusPct"], ["listDensity", "listDensityPct"]] as const) {
      if (changed.has(key) || changed.has(pct)) {
        changed.add(key);
        changed.add(pct);
      }
    }
    Object.assign(settings, Object.fromEntries(previous.filter(([key]) => !changed.has(key))));
    saveSettings();
  };
}

export const SETTINGS_BACKUP_MAX_BYTES = 512 * 1024;
export const BACKUP_SIZE_ERROR = "Размер копии настроек превышает 512 КБ";

function exceedsBackupLimit(raw: string): boolean {
  // Avoid a second, potentially unbounded allocation for oversized pasted text.
  return raw.length > SETTINGS_BACKUP_MAX_BYTES ||
    (raw.length > SETTINGS_BACKUP_MAX_BYTES / 3 && new TextEncoder().encode(raw).byteLength > SETTINGS_BACKUP_MAX_BYTES);
}

export function exportSettingsJson(
  includeTheme = true,
  theme?: "dark" | "light",
  slot?: string,
  omitDeviceWallpaperAsset = false,
): string {
  const snapshot: Record<string, unknown> = {
    ...settings,
    ...(omitDeviceWallpaperAsset ? { chatWallpaperCustom: "" } : {}),
    iconGradients: {
      dark: settings.iconGradients.dark ? [...settings.iconGradients.dark] : null,
      light: settings.iconGradients.light ? [...settings.iconGradients.light] : null,
    },
    adBlockWhitelist: [...settings.adBlockWhitelist],
    keepLocallyPeers: [...settings.keepLocallyPeers],
    contextQuickActions: [...settings.contextQuickActions],
    pluginBlockedHashes: [...settings.pluginBlockedHashes],
    feedCategories: settings.feedCategories.map((c) => ({ ...c, peerIds: [...c.peerIds] })),
    feedHiddenPeers: [...settings.feedHiddenPeers],
    linkGuardAllowlist: [...settings.linkGuardAllowlist],
    photoPickerCustomFolders: [...settings.photoPickerCustomFolders],
    neuralTyping: { ...settings.neuralTyping },
    commandOverrides: JSON.parse(JSON.stringify(settings.commandOverrides)) as Overrides,
    // A portable backup may only include bindings for the displayed account.
    quickChatsBarPeersBySlot: slot ? { [slot]: [...(settings.quickChatsBarPeersBySlot[slot] ?? [])] } : undefined,
    // Redact sensitive API token from portable backups.
    groqApiKey: "",
  };
  if (!includeTheme) {
    for (const key of BACKUP_APPEARANCE_KEYS) delete snapshot[key];
  }
  const envelope = { schemaVersion: 1, themeIncluded: includeTheme, theme: includeTheme ? theme : undefined, settings: snapshot };
  const pretty = JSON.stringify(envelope, null, 2);
  if (!exceedsBackupLimit(pretty)) return pretty;
  const compact = JSON.stringify(envelope);
  if (exceedsBackupLimit(compact)) throw new Error(BACKUP_SIZE_ERROR);
  return compact;
}

function buildSettingsImportPlan(
  rawJson: string,
  options?: { includeSecurity?: boolean; slot?: string },
) {
  if (exceedsBackupLimit(rawJson)) throw new Error(BACKUP_SIZE_ERROR);
  if (!rawJson.trim()) {
    throw new Error("Некорректный размер файла настроек");
  }
  let parsed: { schemaVersion?: unknown; themeIncluded?: unknown; theme?: unknown; settings?: unknown; delta?: unknown };
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Некорректный JSON настроек");
  }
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
  }
  const keys = Object.keys(payload);
  // Only a compact Saved Messages preset can legitimately have no changed settings.
  if (!(wrapped && parsed.delta === true && keys.length === 0) &&
      !keys.some((key) => Object.prototype.hasOwnProperty.call(DEFAULTS, key))) {
    throw new Error("Файл не содержит известных настроек project_alpha");
  }
  const preservedGroqKey = settings.groqApiKey;
  const input = { ...payload };
  // Older backups predate wallpaper support. Missing fields preserve this device's
  // tile; an explicit empty asset is still an intentional removal.
  for (const key of ["chatWallpaperPattern", "chatWallpaperOpacity", "chatWallpaperCustom"] as const) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) input[key] = settings[key];
  }
  if (wrapped && parsed.themeIncluded === false) {
    for (const key of BACKUP_APPEARANCE_KEYS) input[key] = settings[key];
  }
  const next = parseFromRaw(input);
  // Old exports contained every account. Never clear a different slot or a missing list.
  const slot = options?.slot;
  const source = input.quickChatsBarPeersBySlot as Record<string, unknown> | undefined;
  const incoming = slot ? source?.[slot] : undefined;
  const merged = { ...settings.quickChatsBarPeersBySlot };
  if (slot && Array.isArray(incoming)) {
    if (incoming.length === 0) delete merged[slot];
    else if (next.quickChatsBarPeersBySlot[slot]?.length) merged[slot] = next.quickChatsBarPeersBySlot[slot];
  }
  next.quickChatsBarPeersBySlot = merged;
  if (!Array.isArray(input.photoPickerCustomFolders)) {
    next.photoPickerCustomFolders = [...settings.photoPickerCustomFolders];
  }
  // Never import a foreign Groq API key from an external settings backup.
  next.groqApiKey = preservedGroqKey;
  // Preserve active security posture unless the caller explicitly opted into importing security settings.
  if (!options?.includeSecurity) {
    next.pluginProtectionLevel = settings.pluginProtectionLevel;
    next.pluginBlockedHashes = [...settings.pluginBlockedHashes];
    next.adBlockEnabled = settings.adBlockEnabled;
    next.hideBotsInBlacklist = settings.hideBotsInBlacklist;
    next.linkGuardMode = settings.linkGuardMode;
    next.linkGuardAllowlist = [...settings.linkGuardAllowlist];
    next.scamRegistryEnabled = settings.scamRegistryEnabled;
    next.hidePhoneMode = settings.hidePhoneMode;
    next.streamerMode = settings.streamerMode;
    next.zalgoFilter = settings.zalgoFilter;
  }
  const importedTheme: "dark" | "light" | undefined =
    wrapped && parsed.themeIncluded !== false && (parsed.theme === "light" || parsed.theme === "dark")
      ? parsed.theme
      : undefined;
  const preservedWallpaperCustom = settings.chatWallpaperCustom;
  const preservedWallpaperPattern = settings.chatWallpaperPattern;
  const importedWallpaper = next.chatWallpaperCustom;
  // A backup from before wallpaper support may be imported while the startup
  // IndexedDB read is still pending. Preserve that read unless the backup
  // explicitly supplies a replacement/removal asset.
  const hasImportedWallpaperAsset = Object.prototype.hasOwnProperty.call(payload, "chatWallpaperCustom") &&
    !(wrapped && parsed.themeIncluded === false);
  const preserveWallpaperHydration = wallpaperHydrationPending && !hasImportedWallpaperAsset;
  // Do not mistake the temporarily empty in-memory value for a missing saved
  // asset while the startup IndexedDB read is still pending.
  if (next.chatWallpaperPattern === "custom" && !next.chatWallpaperCustom && !preserveWallpaperHydration) {
    next.chatWallpaperPattern = "doodles";
  }
  const importedWallpaperPattern = next.chatWallpaperPattern;
  const wallpaperChanged = importedWallpaper !== preservedWallpaperCustom ||
    (wallpaperHydrationPending && hasImportedWallpaperAsset);
  if (preserveWallpaperHydration) {
    // The IndexedDB result is still authoritative for the missing asset. Avoid
    // treating its temporary empty in-memory value as a request to remove it.
    if (next.chatWallpaperPattern === "custom" && !next.chatWallpaperCustom) {
      next.chatWallpaperPattern = preservedWallpaperPattern;
    }
  }
  return { next, importedTheme, explicitKeys: Object.keys(payload), preserveWallpaperHydration, wallpaperChanged, importedWallpaper,
    importedWallpaperPattern, preservedWallpaperCustom, preservedWallpaperPattern };
}

/** Read-only effective diff. Never expose secret values or device-local asset/path contents. */
export function previewSettingsImport(rawJson: string, options?: { theme?: "dark" | "light"; slot?: string; includeSecurity?: boolean }) {
  const { next, importedTheme, explicitKeys } = buildSettingsImportPlan(rawJson, options);
  const changes: { key: string; from: unknown; to: unknown }[] = [];
  const keys = [...new Set([...explicitKeys.filter(key => Object.prototype.hasOwnProperty.call(next, key)), ...Object.keys(next)])] as (keyof Stored)[];
  for (const key of keys) {
    if (key === "groqApiKey") continue; // never imported
    let from: unknown = settings[key];
    let to: unknown = next[key];
    if (key === "quickChatsBarPeersBySlot") {
      if (!options?.slot) continue;
      from = settings.quickChatsBarPeersBySlot[options.slot] ?? [];
      to = next.quickChatsBarPeersBySlot[options.slot] ?? [];
    }
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    if (key === "chatWallpaperCustom" || key === "photoPickerCustomFolders") {
      changes.push({ key, from: null, to: null });
    } else {
      changes.push({ key, from, to });
    }
  }
  return {
    themeChange: options?.theme && importedTheme && options.theme !== importedTheme
      ? { from: options.theme, to: importedTheme } : null,
    changes,
  };
}

export function importSettingsJson(
  rawJson: string,
  options?: { includeSecurity?: boolean; slot?: string },
): "dark" | "light" | undefined {
  return importSettingsJsonWithStatus(rawJson, options).theme;
}

export type WallpaperImportOutcome =
  | { kind: "written" | "failed"; persistence: PersistStatus }
  | { kind: "superseded" };
export type WallpaperImport = {
  completion: Promise<WallpaperImportOutcome>;
  retry: () => Promise<WallpaperImportOutcome>;
};

export function importSettingsJsonWithStatus(
  rawJson: string,
  options?: { includeSecurity?: boolean; slot?: string },
): { theme: "dark" | "light" | undefined; persistence: PersistStatus; wallpaper: WallpaperImport | null } {
  const { next, importedTheme, preserveWallpaperHydration, wallpaperChanged, importedWallpaper,
    importedWallpaperPattern, preservedWallpaperCustom, preservedWallpaperPattern } = buildSettingsImportPlan(rawJson, options);
  const revision = preserveWallpaperHydration ? wallpaperStorageRevision : cancelPendingWallpaperPersistence();
  if (wallpaperChanged) {
    next.chatWallpaperCustom = preservedWallpaperCustom;
    next.chatWallpaperPattern = preservedWallpaperPattern;
  }
  Object.assign(settings, next);
  let wallpaper: WallpaperImport | null = null;
  if (wallpaperChanged) {
    const attempt = async (): Promise<WallpaperImportOutcome> => {
      if (revision !== wallpaperStorageRevision) return { kind: "superseded" };
      try {
        const stored = await storeCustomWallpaperAsset(importedWallpaper, revision);
        if (revision !== wallpaperStorageRevision) return { kind: "superseded" };
        settings.chatWallpaperCustom = stored;
        settings.chatWallpaperPattern = importedWallpaperPattern;
        // The user may have changed theme since the asynchronous import began.
        applyVisualSettings();
        return { kind: "written", persistence: persistSettingsNow() };
      } catch {
        if (revision !== wallpaperStorageRevision) return { kind: "superseded" };
        settings.chatWallpaperCustom = preservedWallpaperCustom;
        settings.chatWallpaperPattern = preservedWallpaperPattern;
        applyVisualSettings();
        return { kind: "failed", persistence: persistSettingsNow() };
      }
    };
    wallpaper = { completion: attempt(), retry: attempt };
  }
  return { theme: importedTheme, persistence: saveSettingsWithTheme(importedTheme), wallpaper };
}

/** Checks backup structure without changing settings, storage or theme. */
export function validateSettingsJson(rawJson: string): void {
  if (exceedsBackupLimit(rawJson)) throw new Error(BACKUP_SIZE_ERROR);
  let parsed: { schemaVersion?: unknown; settings?: unknown; delta?: unknown };
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Некорректный JSON настроек");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Некорректный JSON настроек");
  }
  let payload: Record<string, unknown>;
  if (parsed.schemaVersion !== undefined) {
    if (parsed.schemaVersion !== 1) {
      throw new Error(`Неподдерживаемая версия файла настроек (${String(parsed.schemaVersion)})`);
    }
    if (!parsed.settings || typeof parsed.settings !== "object" || Array.isArray(parsed.settings)) {
      throw new Error("Неверная структура файла настроек");
    }
    payload = parsed.settings as Record<string, unknown>;
  } else {
    payload = parsed;
  }
  const keys = Object.keys(payload);
  if (!(parsed.schemaVersion === 1 && parsed.delta === true && keys.length === 0) &&
      !keys.some((key) => Object.prototype.hasOwnProperty.call(DEFAULTS, key))) {
    throw new Error("Файл не содержит известных настроек project_alpha");
  }
  const input = { ...payload };
  if (parsed.schemaVersion === 1 && (parsed as { themeIncluded?: unknown }).themeIncluded === false) {
    for (const key of BACKUP_APPEARANCE_KEYS) input[key] = settings[key];
  }
  for (const key of ["chatWallpaperPattern", "chatWallpaperOpacity", "chatWallpaperCustom"] as const) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) input[key] = settings[key];
  }
  const next = parseFromRaw(input);
  // Preserve all conditions importSettingsJson enforces after parsing.
  if (!next || typeof next !== "object") throw new Error("Неверная структура файла настроек");
}
