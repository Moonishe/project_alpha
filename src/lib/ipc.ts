import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { dispatchProxyHealth } from "./proxyHealth";

/** Account-local disk inventory. Retained media and SQLite are never clearable. */
export interface InlineBotSwitch { text: string; value: string }
export interface InlineBotResult {
  id: string; kind: string; title: string; description: string; url: string | null;
  hasThumb: boolean; animated: boolean; width: number; height: number;
}
export interface InlineBotPage {
  queryId: string; nextOffset: string | null; gallery: boolean;
  switchPm: InlineBotSwitch | null; switchWebview: InlineBotSwitch | null; results: InlineBotResult[];
}

export interface CacheBreakdown {
  totalBytes: number;
  photosBytes: number;
  videosBytes: number;
  audioBytes: number;
  stickersBytes: number;
  documentsBytes: number;
  avatarsBytes: number;
  dbBytes: number;
  antiDeleteBytes: number;
}
export type CacheCategory = "photos" | "videos" | "audio" | "stickers" | "documents" | "avatars";
import { stopChatPlayback } from "./chatPlayback";
import type {
  AccountPrivacyPatch,
  AccountPrivacyProfile,
  ApproxActivity,
  BotCallbackAnswer,
  FeedPost,
  FolderMembershipChange,
  FolderMembershipInput,
  FolderMembershipPreview,
  FolderMembershipResult,
  GlobalPrivacyPatch,
  GroupMemberRow,
  InlineButton,
  LinkedDiscussion,
  LocalMessagePin,
  MessageDetailsExport,
  MessageTechnicalDetails,
  PeerTechnicalInfo,
  PinOutcome,
  PinVerifyResult,
  PluginRecord,
  PluginRegistrySnapshot,
  RoundWindowCommand,
  RoundWindowSession,
  ScamRegistryMatch,
  ScamRegistryStatus,
  SecurityStatus,
  SessionDeviceInfo,
  TelegramPeerWarnings,
  TextFilePreview,
  TranslatedMessage,
  TranslatedPoll,
} from "./generated-types";
import { secondsShown, setShowSecondsFlag } from "./showSeconds.svelte";
import { sanitizeDisplayLabel } from "./textSanitize";
import { formatUiError } from "./telegramErrors";
import type { EphemeralEvent } from "./welcomeMessages";
import type { RichMessage } from "./richMessage";

export type {
  AccountPrivacyPatch,
  AccountPrivacyProfile,
  ApproxActivity,
  BotCallbackAnswer,
  FeedPost,
  FolderMembershipChange,
  FolderMembershipInput,
  FolderMembershipPreview,
  FolderMembershipResult,
  GlobalPrivacyPatch,
  GroupMemberRow,
  InlineButton,
  LocalMessagePin,
  MessageDetailsExport,
  MessageTechnicalDetails,
  PinOutcome,
  PinVerifyResult,
  PluginRecord,
  PluginRegistrySnapshot,
  RoundWindowCommand,
  RoundWindowSession,
  ScamRegistryMatch,
  ScamRegistryStatus,
  SecurityStatus,
  SessionDeviceInfo,
  TelegramPeerWarnings,
  TextFilePreview,
  TranslatedMessage,
  TranslatedPoll,
};

export interface CustomNotificationItem {
  id: string;
  replyKey: string | null;
  kind: "chat" | "local";
  title: string;
  body: string;
  attribution: string;
  avatarDataUrl: string | null;
  canReply: boolean;
  allowMarkRead: boolean;
  redacted: boolean;
  silent: boolean;
  createdAtMs: number;
}

export interface CustomNotificationSnapshot {
  items: CustomNotificationItem[];
}

export type PluginInstallInput = {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  permissions: string[];
  grantedPermissions: string[];
  source: string;
  enabled: boolean;
  builtin: boolean;
};

/** Identity of one UI operation at the account/epoch where it started. */
export type AccountJob = { slot: string; epoch: number };

/** Immutable identity and revision of one chat's unsent composer text. */
export type DraftUpdate = {
  slot: string;
  peerId: number;
  topicId?: number;
  text: string;
  revision: number;
  /** An initial value republished without editor changes keeps its original identity. */
  untouched?: boolean;
};

let currentAccountSlot = "";
let accountEpoch = 0;
/** True after an empty-slot invalidation: the next activation of the same
 * slot must still bump the epoch, or a job born in that window would revive. */
let slotInvalidated = false;

/** Switches the UI operation registry. Switching back still bumps the epoch,
 * so a job from the previous visit to the same account never becomes valid
 * again. Backend operations carry their own explicit slot independently. */
export function activateAccount(slot: string): void {
  // An empty slot invalidates every in-flight job but must not blank the
  // media default: Avatar/CustomEmoji/MessageImage send it implicitly, and a
  // blank slot is rejected by the backend without a retry. While a switch is
  // in flight the visible rows still belong to the previous account
  // (`activeSlot` changes only after it completes), so keeping the previous
  // slot is honest — and a deleted account still fails closed on the server.
  if (!slot) {
    accountEpoch += 1;
    slotInvalidated = true;
    stopChatPlayback();
    return;
  }
  if (slot === currentAccountSlot && !slotInvalidated) return;
  stopChatPlayback();
  currentAccountSlot = slot;
  slotInvalidated = false;
  accountEpoch += 1;
}

/** Captures the active account and generation before the first await. */
export function startAccountJob(slot = currentAccountSlot): AccountJob {
  return { slot, epoch: accountEpoch };
}

/** Whether a job may still apply results to the currently visible account. */
export function accountJobIsCurrent(job: AccountJob): boolean {
  return (
    !slotInvalidated &&
    currentAccountSlot !== "" &&
    job.slot === currentAccountSlot &&
    job.epoch === accountEpoch
  );
}

/** Returns the currently active account slot (empty string if none yet). */
export function getCurrentAccountSlot(): string {
  return currentAccountSlot;
}

export type Me = {
  id: number;
  name: string;
  username: string | null;
  phone: string | null;
  /** A string: the ID does not fit a JavaScript number. */
  photoId: string | null;
};

export type Contact = {
  /** Also the ID of the private chat with them. */
  id: number;
  title: string;
  photoId: string | null;
  presence: Presence | null;
  phone: string | null;
  username: string | null;
};

/** Mirrors `UiState` in src-tauri/src/tg.rs. */
export type UiState =
  | { stage: "needKeys" }
  | { stage: "needPhone" }
  | { stage: "needCode"; phone: string }
  | { stage: "needPassword"; hint: string | null }
  /** `token` is the QR as a ready SVG image; `expires` is a unix timestamp. */
  | { stage: "needQr"; token: string; expires: number }
  | { stage: "ready"; me: Me };

/** Mirrors `UiError` in src-tauri/src/error.rs. */
export type UiError = {
  code: string;
  message: string;
  waitSeconds: number | null;
};

export type ProxyKind = "socks5" | "mtproto" | "webProxy" | "tgWsProxy" | "vless" | "hysteria2";

export type ProxyEntry = {
  id: string;
  label: string;
  kind: ProxyKind;
  host: string;
  port: number;
  username: string;
  password: string;
  secret: string;
  sni: string;
  transport: string;
  path: string;
  wsHost: string;
  security: string;
  alpn: string;
  insecure: boolean;
  flow: string;
  subscriptionId: string | null;
  enabled: boolean;
  lastPingMs: number | null;
  lastCheckedAt: number | null;
};

export type ProxySubscription = {
  id: string;
  name: string;
  url: string;
  userAgent: string;
  sendHwid: boolean;
  autoUpdateHours: number;
  lastUpdatedAt: number | null;
  lastError: string;
  uploadBytes: number | null;
  downloadBytes: number | null;
  totalBytes: number | null;
  expireAt: number | null;
  nodeCount: number;
};

export type TgWsProxyStats = {
  activeTunnels: number;
  wsConnections: number;
  tcpFallbacks: number;
  bytesUp: number;
  bytesDown: number;
  lastDc: number;
  lastError: string;
  lastRoute?: string;
  probeSummary?: string;
};

export type NetStatus = {
  effectiveRoute: string;
  mediaRoute: string;
  vpnActive: boolean;
  vpnBypassed: boolean;
  bridgePort: number | null;
  activeProxyId: string | null;
  tgWsProxyEnabled: boolean;
  stallEvents: number;
  wsStats: TgWsProxyStats;
};

export type NetLogEntry = {
  id: number;
  tsMs: number;
  kind: string;
  method: string;
  target: string;
  status: number | null;
  durationMs: number;
  ok: boolean;
  detail: string;
};

/** Mirrors `AppSettings` in src-tauri/src/settings.rs; privacy off by
 * default, the display features on (local pins opt-in). */
export type AppSettings = {
  /** Process-local commit order of saved settings. Omitted before the first write. */
  revision?: number;
  ghostRead: boolean;
  ghostTyping: boolean;
  ghostOnline: boolean;
  markReadAfterSend: boolean;
  accountPrivacy: Record<string, AccountPrivacyProfile>;
  saveDeleted: boolean;
  saveTtl: boolean;
  cacheRemovedChats: boolean;
  stripTrackingOnOpen: boolean;
  stripTrackingOnPaste: boolean;
  dateOfForwardedMsg: boolean;
  showResultsBeforeVoting: boolean;
  unlimitedPins: boolean;
  showSeconds: boolean;
  hideBlockedMessages: boolean;
  hideBlockedReplies: boolean;
  lazyAccounts: boolean;
  autoMuteNewChats: boolean;
  shredBeforeDelete: boolean;
  proxyUrl: string;
  deviceModel: string;
  systemVersion: string;
  appVersion: string;
  downloadBoost: number;
  captureProtection: number;
  blockDangerousAutoDownload: boolean;
  blockArchiveAutoDownload: boolean;
  tgWsProxyEnabled: boolean;
  tgWsProxyDcMap: string;
  proxies: ProxyEntry[];
  proxySubscriptions: ProxySubscription[];
  activeProxyId: string | null;
  proxyEnabled: boolean;
  mediaRouteMode: string;
  mediaProxyId: string | null;
  proxyRotationEnabled: boolean;
  proxyRotationTimeoutSec: number;
  bypassProxyOnVpn: boolean;
  ipStrategy: number;
  dohProvider: number;
  customDohUrl: string;
  translationProvider: string;
  translationTargetLang: string;
  translationKeepMarkdown: boolean;
  hasTranslationDeeplKey: boolean;
  translationDeeplKey?: string;
  llmProvider: string;
  llmBaseUrl: string;
  llmModel: string;
  hasLlmApiKeys: boolean;
  llmApiKeys?: string;
  llmSystemPrompt: string;
  aiComposeEnabled: boolean;
  llmTemperatureTenths: number;
  autoTranslateChats: number[];
  autoTranslateChatsBySlot: Record<string, number[]>;
  spoilerChatsBySlot: Record<string, number[]>;
  disableLinkPreviews: boolean;
  askBeforeSendingSticker: boolean;
  askBeforeSendingGif: boolean;
  voiceNoiseSuppression: boolean;
  voiceEchoCancellation: boolean;
  voiceAutoGain: boolean;
  voiceBitrateKbps: number;
  streamerMode: boolean;
  ghostReadOnReply: boolean;
  ghostReadOnReact: boolean;
  ghostReadOnVoice: boolean;
  ghostStories: boolean;
};

/** Mirrors `DialogRow` in src-tauri/src/store/chats.rs. */
export type Dialog = {
  id: number;
  kind: "user" | "saved" | "group" | "channel";
  title: string;
  lastText: string;
  lastDate: number;
  lastOutgoing: boolean;
  /** ID of the last message; with `readOutbox` it tells if an own one was read. */
  lastId: number;
  lastSenderId?: number;
  lastReplySenderId?: number;
  unread: number;
  /** Manual "mark as unread" badge synced from Telegram (`Dialog.unread_mark`). */
  unreadMark?: boolean;
  pinned: boolean;
  /** True when pinned on Telegram's server (separate from `localPinOrder`). */
  serverPinned?: boolean;
  /** Telegram server pin rank (ascending; lower = closer to top) (#011). */
  serverPinOrder?: number;
  /** Device-only pin order (unlimitedPins mode); 0 on server rows. */
  localPinOrder: number;
  archived: boolean;
  /** A string: the ID does not fit a JavaScript number. */
  photoId: string | null;
  /** Own messages up to this ID were read by the other side. */
  readOutbox: number;
  /** Reactions to own messages not seen yet. */
  unreadReactions: number;
  /** Notifications are off for this chat. */
  muted: boolean;
  /** A private chat with someone in the contacts. */
  contact: boolean;
  /** A private chat with a bot. */
  bot: boolean;
  /** Private chats only; null when unknown. */
  presence: Presence | null;
  /** Opaque identity for locally followed channel subscriptions. */
  localSubscriptionId?: string;
};

export type Entity = {
  kind: string;
  offset: number;
  length: number;
  /** URL, mention user ID, custom emoji document ID, or fenced-code language (pre). */
  target?: string;
};

export type CanonicalMessageLink =
  | { kind: "url"; url: string }
  | { kind: "mention"; username: string; url: string }
  | { kind: "mentionId"; id: number; url: string };

/** Recovers the real link represented by RichText's action-only href="#". */
export function canonicalMessageLink(
  parts: { text: string; entities: Entity[] }[],
  anchorText: string,
  href: string,
): CanonicalMessageLink | null {
  if (href && href !== "#") return { kind: "url", url: href };
  for (const part of parts) {
    for (const entity of part.entities) {
      const whole = part.text.slice(entity.offset, entity.offset + entity.length);
      if (whole !== anchorText) continue;
      if (entity.kind === "mention") {
        const username = whole.replace(/^@/, "");
        return { kind: "mention", username, url: `https://t.me/${username}` };
      }
      if (entity.kind === "mentionName") {
        const id = Number(entity.target);
        if (Number.isSafeInteger(id) && id !== 0) {
          return { kind: "mentionId", id, url: `tg://user?id=${entity.target}` };
        }
      }
      if (entity.kind === "textUrl" || entity.kind === "url") {
        return { kind: "url", url: entity.target ?? whole };
      }
      if (entity.kind === "email") return { kind: "url", url: `mailto:${whole}` };
      if (entity.kind === "phone") return { kind: "url", url: `tel:${whole}` };
    }
  }
  return null;
}

/** Typing markers for the formatting the input understands. */
const MARKS: Record<string, string> = {
  bold: "**",
  italic: "__",
  underline: "++",
  strike: "~~",
  spoiler: "||",
  code: "`",
  pre: "```",
};

/** The opener/closer a span emits. A textUrl uses the link form
 * `[текст](target)`; every other kind wraps itself in one marker. */
function spanMarks(span: Entity): [string, string] {
  if (span.kind === "textUrl") return ["[", `](${escapeUnbalancedParens(span.target!)})`];
  return [MARKS[span.kind], MARKS[span.kind]];
}

/** Schemes the backend parser (src-tauri/src/markup.rs valid_url) accepts for
 * the `[текст](target)` link form; everything else stays literal text. */
const TEXT_URL_SCHEMES = new Set(["http", "https", "tg", "mailto", "tel"]);

/** Rust reads balanced parentheses as part of a URL. Escape unmatched ones
 * so a stored text link cannot consume the rest of the draft or close early. */
function escapeUnbalancedParens(target: string): string {
  let depth = 0;
  for (const ch of target) {
    if (ch === "(") depth++;
    else if (ch === ")") {
      if (!depth) return encodeLinkParens(target);
      depth--;
    }
  }
  return depth === 0 ? target : encodeLinkParens(target);
}

function encodeLinkParens(target: string): string {
  return target.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/** Check the address that will actually be handed to markup.rs valid_url,
 * including the UTF-16 limit after escaping. */
export function textUrlTargetOk(target: string): boolean {
  const colon = target.indexOf(":");
  if (colon < 1 || target.length > 2048 || /[\s\p{Cc}\\]/u.test(target)) return false;
  const scheme = target.slice(0, colon).toLowerCase();
  if (!TEXT_URL_SCHEMES.has(scheme) || escapeUnbalancedParens(target).length > 2048) return false;
  const rest = target.slice(colon + 1);
  if (scheme === "http" || scheme === "https") {
    if (!/^\/\/[^/?#]/.test(rest)) return false;
    try {
      const { hostname } = new URL(target);
      return !!hostname && !/[()]/.test(hostname);
    } catch { return false; }
  }
  const recipient = rest.split(/[?#]/, 1)[0];
  if (scheme === "mailto") return recipient.split(",").every(s => /^[^@/]+@[^@/]+$/.test(s));
  if (scheme === "tel") return /\d/.test(recipient) && !recipient.includes("/");
  return /^(?:\/\/)?[^/]/.test(recipient);
}

/** Normalize input from the link dialog only. Preserve the exact path,
 * query and existing escapes instead of serializing them through URL. */
export function composerLinkTarget(value: string): string | null {
  const raw = value.trim();
  if (!raw || /[\s\p{Cc}\\]/u.test(raw) || /^[/?#]/.test(raw)) return null;
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(raw)?.[1].toLowerCase();
  // A host with a numeric port also looks like a URI scheme. Never silently
  // reinterpret unsupported protocols (e.g. javascript:) as a destination.
  const hostPort = /^(?:localhost|[^:/?#]+\.[^:/?#]+):\d+(?:[/?#]|$)/i.test(raw);
  if (scheme && !TEXT_URL_SCHEMES.has(scheme) && !hostPort) return null;
  const target = encodeLinkParens(scheme && !hostPort ? raw : "https://" + raw);
  return textUrlTargetOk(target) ? target : null;
}

/** Escapes the literal characters the backend recognizes in a link label. */
export function escapeLinkLabel(text: string): string {
  return text.replace(/[\\[\]]/g, "\\$&");
}

type Span = Entity & { end: number; order: number };

/**
 * Puts the typing markers back around formatted spans, so editing a
 * message keeps its formatting (the backend parses them again on send).
 */
export function toMarkup(text: string, entities: Entity[]): string {
  const keep: Span[] = [];
  for (const [order, entity] of entities.entries()) {
    const end = entity.offset + entity.length;
    const representable =
      (Object.hasOwn(MARKS, entity.kind) ? MARKS[entity.kind] : undefined) ||
      (entity.kind === "textUrl" && !!entity.target && textUrlTargetOk(entity.target));
    if (!representable || entity.length <= 0 || entity.offset < 0 || end > text.length) continue;
    keep.push({ ...entity, end, order });
  }
  const prefixes = quotePrefixes(text, entities);
  if (!prefixes?.length) return markupSpans(text, keep);

  let body = "";
  let from = 0;
  for (const start of prefixes) {
    body += text.slice(from, start) + QUOTE_PREFIX;
    from = start;
  }
  body += text.slice(from);

  // Move each UTF-16 edge independently. At a line start the prefix comes
  // before both openers and closers, so the parser keeps the quote group open.
  const shift = (edge: number) =>
    edge + QUOTE_PREFIX.length * prefixes.filter((start) => start <= edge).length;
  return markupSpans(body, keep.map((span) => ({
    ...span,
    offset: shift(span.offset),
    end: shift(span.end),
  })));
}

/** The interval sweep over already-prepared spans (offsets/ends refer to
 * `text`); the shared core of the quote-prefixed and plain serializations. */
function markupSpans(text: string, spans: Span[]): string {
  // Telegram entities form intervals, while the typing markup is a stack.
  // Sweep every interval edge and close/reopen only the part of the stack
  // whose nesting changes. Crossing spans are therefore split at the crossing
  // edge instead of producing crossed, unparseable closers.
  // Keep a link outside coincident inline marks so the label holds its styling.
  spans.sort((a, b) =>
    a.offset - b.offset ||
    b.end - a.end ||
    Number(b.kind === "textUrl") - Number(a.kind === "textUrl") ||
    a.order - b.order,
  );
  const cuts = new Set<number>([0, text.length]);
  for (const span of spans) {
    cuts.add(span.offset);
    cuts.add(span.end);
  }
  const edges = [...cuts].sort((a, b) => a - b);
  let open: Span[] = [];
  let out = "";
  for (let i = 0; i < edges.length - 1; i++) {
    const at = edges[i];
    const end = edges[i + 1];
    if (at === end) continue;
    let desired = spans.filter((span) => span.offset <= at && span.end >= end);
    // The backend treats code/pre as opaque: markers inside them are literal
    // text, so no other entity can be opened inside an opaque span. A textUrl
    // link form is equally opaque-unfriendly — it cannot be typed back inside
    // code/pre, so the span is dropped and its text stays verbatim.
    const opaque = desired.find((span) => span.kind === "code" || span.kind === "pre");
    if (opaque) {
      const outer = desired.filter((span) =>
        span !== opaque &&
        span.kind !== "code" &&
        span.kind !== "pre" &&
        span.kind !== "textUrl" &&
        span.offset <= opaque.offset &&
        span.end >= opaque.end
      );
      desired = [...outer, opaque];
    }
    // Nested entities of the same kind cannot be represented by this markup:
    // a second marker closes the first. Keep the outer interval in each slice.
    desired = desired.filter((span, index) => desired.findIndex((other) => other.kind === span.kind) === index);

    let common = 0;
    while (common < open.length && common < desired.length && open[common] === desired[common]) common++;
    for (let j = open.length - 1; j >= common; j--) out += spanMarks(open[j])[1];
    for (let j = common; j < desired.length; j++) out += spanMarks(desired[j])[0];
    const last = desired[desired.length - 1];
    if (last?.kind === "pre" && last.offset === at) {
      const firstLine = text.slice(last.offset, last.end).split("\n", 1)[0];
      // Rust's parser strips a language-looking first line. A disposable tag
      // keeps language-less pre content byte-identical after that strip.
      if (firstLine && !firstLine.includes(" ")) out += "x\n";
    }
    const slice = text.slice(at, end);
    out += desired.some((span) => span.kind === "textUrl") ? escapeLinkLabel(slice) : slice;
    open = desired;
  }
  for (let j = open.length - 1; j >= 0; j--) out += spanMarks(open[j])[1];
  return out;
}

/** Entity kinds whose information an edit draft cannot carry. The backend
 * parser (src-tauri/src/markup.rs) knows the MARKS above, the
 * `[текст](target)` link form and `> ` quote prefixes, and `edit_message`
 * accepts text alone — no entities — so a mentionName's user ID is always
 * lost, and a quote is lost when its lines cannot all carry the `> `
 * prefix (a covered empty line, a partial-text span). Auto-detected kinds
 * (url, mention, hashtag, email, phone, command) are NOT listed: their text
 * survives verbatim and Telegram re-derives them from it, exactly as for
 * `send_message`. */
const MARKUP_LOSS = ["quote", "mentionName"];

const QUOTE_PREFIX = "> ";

/** The line starts whose prefixes round-trip through the Rust parser, or
 * null if the draft cannot preserve the quote entities. */
function quotePrefixes(text: string, entities: Entity[]): number[] | null {
  const quotes = entities.filter((entity) => entity.kind === "quote")
    .sort((a, b) => a.offset - b.offset);
  if (!quotes.length) return [];
  const prefixes: number[] = [];
  const trimmedEnd = text.trimEnd().length;
  let previousEnd: number | undefined;
  for (const { offset, length } of quotes) {
    const end = offset + length;
    if (
      offset < 0 ||
      length <= 0 ||
      end > text.length ||
      (offset > 0 && text[offset - 1] !== "\n") ||
      (end < text.length && text[end] !== "\n") ||
      (previousEnd !== undefined && offset <= previousEnd + 1) // Adjacent entities would merge.
    ) return null;

    let start = offset;
    for (const line of text.slice(offset, end).split("\n")) {
      // An empty line or a trailing whitespace-only line leaves a bare `>`
      // after the draft is trimmed for sending.
      if (!line.length || start >= trimmedEnd) return null;
      prefixes.push(start);
      start += line.length + 1;
    }
    previousEnd = end;
  }
  // The parser reads code and pre in one step, so a prefix inside either
  // would become literal text and a swallowed line break would extend a quote.
  const opaque = entities.some(({ kind, offset, length }) => {
    const end = offset + length;
    if ((kind !== "code" && kind !== "pre") || offset < 0 || length <= 0 || end > text.length) return false;
    return prefixes.some((start) => offset < start && start <= end) ||
      quotes.some((quote) => {
        const boundary = quote.offset + quote.length;
        return offset <= boundary && boundary < end;
      });
  });
  return opaque ? null : prefixes;
}

/** The lossy kinds present in `entities`, deduplicated, in a stable order.
 * Empty when editing keeps everything; the UI warns before dropping them.
 * A textUrl joins when its target cannot survive the round-trip
 * (textUrlTargetOk) or overlaps a code/pre span; quotes use the same check
 * as toMarkup. */
export function markupLoss(entities: Entity[], text = ""): string[] {
  const present = new Set(entities.map((entity) => entity.kind));
  const loss = MARKUP_LOSS.filter(
    (kind) =>
      present.has(kind) && (kind !== "quote" || quotePrefixes(text, entities) === null),
  );
  const opaque = entities.filter(
    ({ kind, offset, length }) =>
      (kind === "code" || kind === "pre") &&
      offset >= 0 &&
      length > 0 &&
      (text === "" || offset + length <= text.length),
  );
  if (
    !loss.includes("textUrl") &&
    entities.some(
      (entity) =>
        entity.kind === "textUrl" &&
        (!(entity.target && textUrlTargetOk(entity.target)) ||
          (entity.offset >= 0 &&
            entity.length > 0 &&
            (text === "" || entity.offset + entity.length <= text.length) &&
            opaque.some(
              (o) => o.offset < entity.offset + entity.length && entity.offset < o.offset + o.length,
            ))),
    )
  ) {
    loss.push("textUrl");
  }
  return loss;
}

export type WebPreview = { url: string; site: string; title: string; description: string };
export type LinkPreviewOptions = { url: string; disabled: boolean; aboveText: boolean; mediaSize: string };
export type AiTextResult = { text: string; entities: Entity[] };
export type AiComposeMode = { kind: "proofread" } | { kind: "tone"; value: string } | { kind: "emojify" } | { kind: "translate"; value: string };

/** A chat folder and the rules that fill it. */
export type Folder = {
  id: number;
  title: string;
  emoticon: string | null;
  contacts: boolean;
  nonContacts: boolean;
  groups: boolean;
  channels: boolean;
  bots: boolean;
  excludeMuted: boolean;
  excludeRead: boolean;
  excludeArchived: boolean;
  include: number[];
  pinnedPeers: number[];
  exclude: number[];
};

export interface AppPasscodeStatus {
  enabled: boolean;
  hasPanicCode: boolean;
  autoLockMinutes: number;
  failedAttempts: number;
  cooldownRemainingSec: number;
  corrupt: boolean;
}

export interface AppPasscodeVerifyResult {
  outcome: "ok" | "panic" | "wrong" | "cooldown";
  failedAttempts: number;
  cooldownRemainingSec: number;
}

/** Pinning is a one-peer operation. Never send a stale copy of all folder rules. */
export type SaveFolderInput = FolderEditInput | {
  id: number;
  pinChange: { peerId: number; pinned: boolean };
};

/** Full editor payload for creating or updating a Telegram chat folder. */
export interface FolderEditInput {
  id: number | null;
  title: string;
  emoticon: string | null;
  contacts: boolean;
  nonContacts: boolean;
  groups: boolean;
  channels: boolean;
  bots: boolean;
  excludeMuted: boolean;
  excludeRead: boolean;
  excludeArchived: boolean;
  include: number[];
  pinnedPeers: number[];
  exclude: number[];
}

/** A compiled folder membership test: Telegram's rule order (exclude → include
 * → archived/muted/read → kind) with O(1) lookups, so the badge pass and the
 * visible list share one matcher per folder. */
export function folderMatcher(folder: Folder): (dialog: Dialog) => boolean {
  const exclude = new Set(folder.exclude);
  const include = new Set(folder.include);
  const pinned = new Set(folder.pinnedPeers ?? []);
  return (dialog: Dialog): boolean => {
    if (exclude.has(dialog.id)) return false;
    if (include.has(dialog.id) || pinned.has(dialog.id)) return true;
    if (folder.excludeArchived && dialog.archived) return false;
    if (folder.excludeMuted && dialog.muted) return false;
    if (folder.excludeRead && dialog.unread === 0 && !dialog.unreadMark) return false;
    switch (dialog.kind) {
      case "user":
        return dialog.bot ? folder.bots : dialog.contact ? folder.contacts : folder.nonContacts;
      case "group":
        return folder.groups;
      case "channel":
        return folder.channels;
      default:
        return false;
    }
  };
}

/** Whether a chat belongs in a folder, by Telegram's rules. */
export function inFolder(dialog: Dialog, folder: Folder): boolean {
  return folderMatcher(folder)(dialog);
}

/** A message found by the global search, with its chat. */
export type FoundMessage = { message: Message; peer: PeerSummary };
/** Account-bound opaque continuation; an empty filtered page may still continue. */
export type SearchChatPage = { messages: Message[]; nextCursor: string | null; hasMore: boolean };
export type SearchGlobalPage = { messages: FoundMessage[]; nextCursor: string | null; hasMore: boolean };
export type SavedSourceItem = {
  peerId: number;
  title: string;
  kind: string;
  hiddenAuthor: boolean;
  topMessageId: number;
  lastDate: number;
  lastText: string;
  unreadCount: number;
  pinned: boolean;
  tags: string[];
};
export type SavedSourcesPage = {
  items: SavedSourceItem[];
  nextCursor: string | null;
  hasMore: boolean;
  availableTags: string[];
};
export type ChatPermissionsSnapshot = {
  canViewAdmins: boolean;
  canViewAdminLog: boolean;
  canSendPolls: boolean;
  canPinMessages: boolean;
  canDeleteMessages: boolean;
  canBanUsers: boolean;
  isCreator: boolean;
  isAdmin: boolean;
};
export type AdminMember = {
  userId: number;
  name: string;
  username: string | null;
  rank: string | null;
  isCreator: boolean;
  canEdit: boolean;
  rights: string[];
};
export type AdminMembersPage = {
  items: AdminMember[];
  nextOffset: number | null;
  hasMore: boolean;
  totalCount: number;
};
export type AdminLogEntry = {
  id: number;
  date: number;
  actorId: number;
  actorName: string;
  actionKind: string;
  summary: string;
};
export type AdminLogPage = {
  entries: AdminLogEntry[];
  nextMaxId: number | null;
  hasMore: boolean;
};
export type ScheduledMessageItem = {
  id: number;
  peerId: number;
  date: number;
  text: string;
  kind: string;
  fileName: string | null;
};

/** A chat found by @username. */
export type FoundChat = { id: number; kind: Dialog["kind"]; title: string; photoId: string | null };

export type ReactionPeer = { peerId: number; date: number };

export type Reaction = {
  /** "" for a custom (premium) emoji the client does not draw. */
  emoji: string;
  count: number;
  /** The user's own reaction. */
  mine: boolean;
  recent?: ReactionPeer[];
};

export type MessageReactionEntry = {
  peerId: number;
  name: string;
  photoId: string | null;
  emoji: string;
  date: number;
};

export type MessageReactionsPage = {
  entries: MessageReactionEntry[];
  total: number;
  nextOffset: string | null;
};

export type RepliesPage = {
  rows: Message[];
  total: number;
  nextOffsetId: number | null;
  hasMore: boolean;
};

export type ReadParticipant = {
  userId: number;
  name: string;
  photoId: string | null;
  date: number;
};

export type Presence = {
  kind: "online" | "offline" | "recently" | "week" | "month" | "hidden";
  /** Unix seconds: expiry while online; exact last-seen timestamp while offline. */
  at: number;
};

/** AyuMode spy: one logged read receipt (the other side read up to maxId). */
export type ReadReceipt = { maxId: number; at: number };

/** AyuMode last-seen: a peer's last recorded online status. */
export type LastSeen = { kind: string; at: number };

/** AyuMode edit history: one archived previous version of a message. */
export type MediaRevision = {
  kind: string;
  fileName: string;
  fileSize: number;
  imageW: number;
  imageH: number;
  duration: number;
  spoiler: boolean;
};
export type Revision = {
  text: string;
  entities: Entity[];
  /** The message's own date at that version (unix seconds). */
  date: number;
  /** When the edit was observed locally (unix seconds). */
  savedAt: number;
  media?: MediaRevision | null;
};

/** Online right now (an "online" status expires on its own). */
export function isOnline(presence: Presence | null | undefined, now: number): boolean {
  return presence?.kind === "online" && presence.at > now;
}

/** "в сети", "был(а) в 14:05", "был(а) недавно"… as Telegram words it. */
export function presenceText(presence: Presence | null | undefined, now: number): string {
  if (!presence) return "";
  if (isOnline(presence, now)) return "в сети";
  switch (presence.kind) {
    case "recently":
      return "был(а) недавно";
    case "week":
      return "был(а) на этой неделе";
    case "month":
      return "был(а) в этом месяце";
    case "hidden":
      return "был(а) давно";
  }
  // Only an explicit offline status carries Telegram's exact last-seen time.
  // `online.at` is an expiry bound and must not be presented as a seen time.
  if (presence.kind === "online") return "был(а) недавно";
  const ago = now - presence.at;
  if (ago < 60) return "был(а) только что";
  if (ago < 3600) {
    const minutes = Math.floor(ago / 60);
    return `был(а) ${minutes} ${plural(minutes, "минуту", "минуты", "минут")} назад`;
  }
  const seen = new Date(presence.at * 1000);
  const today = new Date(now * 1000);
  const time = timeFormatWithoutSeconds.format(seen);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (seen.toDateString() === today.toDateString()) return `был(а) в ${time}`;
  if (seen.toDateString() === yesterday.toDateString()) return `был(а) вчера в ${time}`;
  return `был(а) ${shortDayFormat.format(seen)}`;
}

function plural(n: number, one: string, few: string, many: string): string {
  const tens = n % 100;
  const ones = n % 10;
  if (tens >= 11 && tens <= 14) return many;
  if (ones === 1) return one;
  if (ones >= 2 && ones <= 4) return few;
  return many;
}

export function dialogTitle(dialog: Dialog): string {
  if (dialog.kind === "saved") return "Избранное";
  return sanitizeDisplayLabel(dialog.title) || "Без названия";
}

/** Mirrors `PollAnswer` in src-tauri/src/store/chats.rs. */
export type PollAnswer = {
  text: string;
  /** Base64 option bytes; a vote sends them back verbatim. */
  option: string;
  voters: number;
  /** The signed-in user voted for this answer. */
  chosen: boolean;
  /** Quiz: this is the correct answer. */
  correct: boolean;
};

/** Mirrors `PollData` in src-tauri/src/store/chats.rs. */
export type PollData = {
  pollId: number;
  question: string;
  answers: PollAnswer[];
  totalVoters: number;
  closed: boolean;
  publicVoters: boolean;
  multipleChoice: boolean;
  quiz: boolean;
  /** Results stay hidden until the poll closes (creators excepted). */
  hideResultsUntilClose: boolean;
  /** The signed-in user created this poll. */
  creator: boolean;
  /** The server sent a non-empty results list. */
  hasResults: boolean;
  /** Quiz explanation, shown once the results are visible. */
  solution: string;
};

/** One item of a Telegram checklist (`messageMediaToDo`). */
export type TodoItemData = {
  id: number;
  text: string;
  entities: Entity[];
  completed: boolean;
};

/** Structured Telegram checklist payload (`messageMediaToDo`). */
export type TodoData = {
  title: string;
  titleEntities: Entity[];
  items: TodoItemData[];
};

/** Mirrors `MessageRow` in src-tauri/src/store/chats.rs. */
export type Message = {
  id: number;
  peerId: number;
  senderId: number | null;
  senderName: string;
  date: number;
  text: string;
  kind: string;
  outgoing: boolean;
  edited: boolean;
  /** Size of the picture `messageImage` can fetch; 0 when there is none. */
  imageW: number;
  imageH: number;
  fileName: string;
  fileSize: number;
  /** The full file can be fetched with `messageFileUrl` and played or shown. */
  playable: boolean;
  /** Messages sharing this value form one album. */
  groupedId: string | null;
  reactions: Reaction[];
  /** Seconds of audio or video; 0 when not known. */
  duration: number;
  entities: Entity[];
  web: WebPreview | null;
  /** The message this one replies to. */
  replyToId: number | null;
  /** True when Telegram deleted this message but anti-delete kept it cached. */
  deleted: boolean;
  /** Unix time when the deletion was observed locally. */
  deletedAt: number | null;
  /** Path the media file was preserved to before the message was deleted. */
  mediaPath: string | null;
  /** Self-destructing (TTL / view-once) media. Optional: old rows may lack it. */
  ephemeral?: boolean;
  /** Base64 stripped thumbnail: an instant placeholder before the real one. */
  stripped?: string | null;
  /** Forward header name («Переслано от …»); absent/"" = generic header. */
  fwdName?: string;
  /** Original date of the forwarded message; 0/absent = unknown. */
  fwdDate?: number;
  /** Poll/quiz payload when kind is "poll". */
  poll?: PollData | null;
  comments?: boolean;
  repliesCount?: number;
  invertMedia?: boolean;
  forwards?: number;
  inlineKeyboard?: InlineButton[][] | null;
  richContent?: RichMessage | null;
  exportProtected?: boolean | null;
  topicId?: number | null;
  service?: ServiceAction | null;
  mediaSpoiler?: boolean;
  /** Structured checklist payload when kind is "todo". */
  todo?: TodoData | null;
};

export type ServiceAction =
  | { kind: "call"; video: boolean }
  | { kind: "photo_changed" }
  | { kind: "photo_removed" }
  | { kind: "gift"; title: string; days: number | null; stars: number | null }
  | { kind: "pin" }
  | { kind: "boost"; boosts: number }
  | { kind: "topic_created"; title: string }
  | { kind: "join" }
  | { kind: "leave" };

export type RoundVideoReport = {
  platform: string;
  confidence: string;
  majorBrand: string | null;
  encoder: string | null;
  fileName: string;
  fileSize: number;
  note: string;
};

export type LocalChannelRow = {
  peerId: number;
  accessHash: number;
  username: string;
  title: string;
  photoId: number | null;
  lastMsgId: number;
  unreadCount: number;
  lastText: string;
  lastDate: number;
  addedAt: number;
  subscriptionId: string;
  /** Highest known post at list time, including incomplete catch-up pages. */
  readThroughId: number;
};

export type AddLocalChannelResult = {
  channel: LocalChannelRow;
  softWarning: boolean;
};

export type RefreshLocalChannelsResult = {
  refreshed: number;
  newMessages: number;
  floodWaitSec: number | null;
};

export type ChannelStatus = {
  joined: boolean;
  canPost: boolean;
  isPublic: boolean;
  username: string | null;
  isLocal: boolean;
};

export type DiscussionInfo = {
  discussionPeerId: number;
  topMsgId: number;
  readInboxMaxId: number | null;
  unreadCount: number;
  post: Message | null;
};

export type PeerSummary = { kind: Dialog["kind"]; title: string; photoId: string | null };

function editedMessageMediaChanged(old: Message, fresh: Message): boolean {
  return (
    old.kind !== fresh.kind ||
    old.imageW !== fresh.imageW ||
    old.imageH !== fresh.imageH ||
    old.fileName !== fresh.fileName ||
    old.fileSize !== fresh.fileSize ||
    old.playable !== fresh.playable ||
    old.groupedId !== fresh.groupedId ||
    old.duration !== fresh.duration ||
    (old.ephemeral ?? false) !== (fresh.ephemeral ?? false) ||
    (old.stripped ?? null) !== (fresh.stripped ?? null)
  );
}

/** An edited event must not clobber the local anti-delete bookkeeping:
 * the network row carries deleted=false, but the DB upsert preserves the
 * flags — the UI has to match, or the chip and preserved media vanish. */
export function mergeEditedMessage(old: Message, fresh: Message): Message {
  // A live edit that landed AFTER the fresh snapshot was taken (old carries
  // edited=true, the stale snapshot does not) wins over the snapshot text —
  // otherwise a history refresh resolves over an in-flight edit and reverts it.
  const liveEdit = old.edited && !fresh.edited;
  // Text/caption edit events do not carry the local media cache path, so keep
  // it while the media identity is unchanged. A replacement does carry
  // changed media metadata and an explicit null path/thumbnail; preserve those
  // nulls so the old file or stripped preview cannot survive in the UI.
  const mediaChanged = !liveEdit && !old.deleted && editedMessageMediaChanged(old, fresh);
  return {
    ...fresh,
    kind: liveEdit ? old.kind : fresh.kind,
    text: liveEdit ? old.text : fresh.text,
    entities: liveEdit ? old.entities : fresh.entities,
    richContent: liveEdit ? old.richContent : fresh.richContent,
    web: liveEdit ? old.web : fresh.web,
    imageW: liveEdit ? old.imageW : fresh.imageW,
    imageH: liveEdit ? old.imageH : fresh.imageH,
    fileName: liveEdit ? old.fileName : fresh.fileName,
    fileSize: liveEdit ? old.fileSize : fresh.fileSize,
    playable: liveEdit ? old.playable : fresh.playable,
    groupedId: liveEdit ? old.groupedId : fresh.groupedId,
    duration: liveEdit ? old.duration : fresh.duration,
    exportProtected: fresh.exportProtected ?? old.exportProtected,
    edited: old.edited || fresh.edited,
    deleted: old.deleted || fresh.deleted,
    deletedAt: old.deletedAt ?? fresh.deletedAt,
    mediaPath: liveEdit
      ? old.mediaPath
      : mediaChanged
        ? fresh.mediaPath
        : (old.mediaPath ?? fresh.mediaPath),
    ephemeral: liveEdit
      ? old.ephemeral
      : mediaChanged
        ? fresh.ephemeral
        : (old.ephemeral || fresh.ephemeral),
    stripped: liveEdit
      ? old.stripped
      : mediaChanged
        ? fresh.stripped
        : (old.stripped ?? fresh.stripped),
    mediaSpoiler: liveEdit ? old.mediaSpoiler : fresh.mediaSpoiler,
    // Edit events carry no forward header: keep the stored one (the DB
    // upsert preserves it the same way).
    fwdName: old.fwdName || fresh.fwdName,
    fwdDate: old.fwdDate || fresh.fwdDate,
    // A poll-update refresh carries the fresh payload; a plain edit must
    // not drop the stored one.
    poll: fresh.poll ?? old.poll,
  };
}

/**
 * Replaces the cached head with a fresh network page without losing events
 * that arrived while the request was in flight. Both inputs are oldest first.
 * Fresh rows win content; keyed local rows supply anti-delete/media metadata
 * and any live edit newer than the snapshot.
 */
export function mergeHistoryPage(
  current: Message[],
  fresh: Message[],
  liveEditedIds?: Set<number>,
  deletedSinceStartIds?: Set<number>,
): Message[] {
  const upperBound = fresh.reduce((max, row) => Math.max(max, row.id), 0);
  const currentById = new Map(current.map((row) => [row.id, row]));
  const rows = new Map<number, Message>();
  for (const row of current) {
    if (fresh.length === 0 || row.id > upperBound || row.deleted || row.mediaPath) {
      rows.set(row.id, row);
    }
  }
  for (const row of fresh) {
    // Fall back to the full current map so a live edit to a row INSIDE the
    // fresh window (dropped above to reflect server state) still merges.
    const old = rows.get(row.id) ?? currentById.get(row.id);
    if (!old && deletedSinceStartIds?.has(row.id)) continue;
    if (old && liveEditedIds?.has(row.id)) {
      // A live edit landed DURING this request: the current row is newer than
      // the stale snapshot regardless of edited flags (a second edit keeps
      // edited=true, so the boolean heuristic alone cannot establish recency).
      // Keep the live content; take only non-text metadata from the snapshot.
      const merged = mergeEditedMessage(old, row);
      rows.set(row.id, {
        ...merged,
        text: old.text,
        entities: old.entities,
        richContent: old.richContent,
        web: old.web,
        edited: old.edited || merged.edited,
        poll: old.poll ?? merged.poll,
      });
    } else {
      rows.set(row.id, old ? mergeEditedMessage(old, row) : row);
    }
  }
  return [...rows.values()].sort((a, b) => a.id - b.id);
}

/** One nonempty local calendar day in the active account's cached dialog. */
export type ChatActivityDay = { date: string; count: number; messageId: number; topicId?: number };
export type ActivityFilters = { channelAds: boolean; keywords: string; presetIds: string[]; customRules: string[] };

/** Annual totals and day values are contributions for GitHub, seconds for WakaTime. */
export type PublicActivityProvider = "github" | "wakatime";
export type PublicActivityDay = { date: string; level: number; value: number | null };
export type PublicActivityLanguage = { name: string; percent: number };
export type PublicActivityWeek = { totalSeconds: number | null; languages: PublicActivityLanguage[] };
export type PublicActivity = {
  provider: PublicActivityProvider;
  username: string;
  total: number | null;
  days: PublicActivityDay[];
  week: PublicActivityWeek | null;
};

/** Public profile media. Telegram document IDs remain lossless decimal strings. */
export type ProfilePhoto = { id: string; date: number | null };
export type ProfilePhotoPage = { photos: ProfilePhoto[]; total: number; nextCursor: number | null };
export type ProfileTrack = {
  id: string;
  title: string;
  artist: string | null;
  duration: number;
  cover: string | null;
  position: number;
};

export type ProfileRarity = { permille: number } | "uncommon" | "rare" | "epic" | "legendary";
export type ProfileCommonGroup = { id: number; title: string; photoId: string | null };
export type ProfileCommonGroupsPage = { groups: ProfileCommonGroup[]; nextMaxId: number | null };
export type ProfileGiftCollection = {
  id: number; title: string; count: number; icon: string | null; animation: string | null;
};
export type ProfileGift = {
  key: string;
  title: string;
  number: number | null;
  artwork: string | null;
  animation: string | null;
  pattern: string | null;
  patternAnimation: string | null;
  patternColor: string | null;
  textColor: string | null;
  modelRarity: ProfileRarity | null;
  symbolRarity: ProfileRarity | null;
  backdropRarity: ProfileRarity | null;
  issued: number | null;
  supply: number | null;
  date: number;
  pinned: boolean;
  model: string | null;
  symbol: string | null;
  backdrop: string | null;
  center: string | null;
  edge: string | null;
  sender: string | null;
  senderId: number | null;
  anonymous: boolean;
  stars: string | null;
  slug: string | null;
};

export type ProfileChannel = { id: number; title: string; photoId: string | null };
export type ProfileShowcase = {
  music: ProfileTrack | null;
  giftCount: number;
  channel: ProfileChannel | null;
  accent: string | null;
  darkAccent: string | null;
};
export type ProfileGiftPage = { gifts: ProfileGift[]; total: number; nextOffset: string | null };
export type ProfileMusicPage = { tracks: ProfileTrack[]; total: number; nextOffset: number | null };

/** Mirrors `ProfileEmojiStatus` in src-tauri/src/chats.rs. */
export type ProfileEmojiStatus = {
  documentId: string;
  kind: "custom" | "collectible";
  until?: number;
  title?: string;
  slug?: string;
};

/** Mirrors `PeerInfo` in src-tauri/src/chats.rs. */
export type PeerInfo = {
  id: number;
  kind: Dialog["kind"];
  title: string;
  photoId: string | null;
  username: string | null;
  phone: string | null;
  about: string;
  members: number | null;
  /** Members online (channels and supergroups). */
  online: number | null;
  /** "10.11" or "10.11.1990". */
  birthday: string | null;
  commonChats: number | null;
  inviteLink: string | null;
  muted: boolean;
  /** Shared content by kind; only non-zero counts. */
  media: { kind: "photo" | "video" | "file" | "audio" | "link" | "voice" | "gif"; count: number }[];
  telegramWarnings: TelegramPeerWarnings | null;
  linkedDiscussion?: LinkedDiscussion;
  technical?: PeerTechnicalInfo;
  showcase?: ProfileShowcase;
  emojiStatus?: ProfileEmojiStatus;
};

export type SharedKind = "media" | "file" | "link" | "voice" | "audio";

/** Mirrors `AccountInfo` in src-tauri/src/tg.rs. */
export type AccountInfo = {
  /** The directory (user id string) the account lives in. */
  slot: string;
  userId: number;
  name: string;
  username: string | null;
  phone: string | null;
  /** A string: the ID does not fit a JavaScript number. */
  photoId: string | null;
  unread: number;
  /** Whether this account's update task is alive right now. */
  online: boolean;
};

/**
 * Mirrors `UiEventEnvelope` in src-tauri/src/updates.rs. Every event now says
 * which account it belongs to; the window keeps only the active account's
 * events and ignores the rest (the unread total is computed backend-side).
 */
export type UiEventEnvelope = {
  account: string;
  event: UiEvent;
};

export type ReadOutboxSource = "snapshot" | "live";

export type ProxyHealthStatus = "online" | "offline";
export type ProxyHealth = {
  proxyId: string;
  latencyMs: number | null;
  status: ProxyHealthStatus;
  checkedAt: number;
};

/** Mirrors `UiEvent` in src-tauri/src/updates.rs. */
export type UiEvent =
  | EphemeralEvent
  | {
      type: "message";
      message: Message;
      peer: PeerSummary;
      hiddenByBlockList?: boolean;
      topicId?: number;
      silent?: boolean;
      archived?: boolean;
      muted?: boolean;
    }
  | { type: "edited"; message: Message }
  | { type: "blockedPeers"; peers: number[]; revision: number; ready: boolean }
  | { type: "forumTopicsChanged"; peerId: number; topicIds: number[] }
  | { type: "deleted"; peerId: number | null; ids: number[]; keepLocally?: boolean }
  | { type: "connection"; online: boolean }
  | ({ type: "proxyHealth" } & ProxyHealth)
  | { type: "outgoingQueue"; peerId: number; messages: Message[]; topicId: number | null }
  | { type: "readOutbox"; peerId: number; maxId: number; source: ReadOutboxSource }
  | { type: "readInbox"; peerId: number; stillUnread: number }
  | { type: "presence"; peerId: number; presence: Presence }
  | { type: "reactions"; peerId: number; id: number; reactions: Reaction[] }
  | { type: "upload"; token: string; bytes: number }
  | { type: "typing"; peerId: number; userId: number; action: TypingAction; topicId?: number }
  | { type: "pinned"; peerId: number }
  | { type: "dialogPinned"; peerId: number; pinned: boolean }
  | { type: "pinnedDialogs"; order: number[] }
  | { type: "mediaPreserved"; peerId: number; id: number; path: string }
  | { type: "forwards"; peerId: number; id: number; forwards: number }
  | { type: "resyncRequired" }
  | { type: "unreadMark"; peerId: number; unreadMark: boolean }
  | { type: "dialogArchived"; peerId: number; archived: boolean }
  | { type: "dialogMuted"; peerId: number; muted: boolean }
  | { type: "foldersChanged" }
  | { type: "draft"; peerId: number; topicId?: number; text: string; date: number; replyToId?: number };

export type GlobalSearchFilter =
  | "all"
  | "channels"
  | "groups"
  | "users"
  | "photos"
  | "video"
  | "files"
  | "links"
  | "voice"
  | "music";

export type CloudDraft = {
  peerId: number;
  topicId?: number;
  text: string;
  date: number;
  replyToId?: number;
  noWebpage: boolean;
};

export type FilterPresetPack = {
  id: string;
  title: string;
  description: string;
  rules: string[];
};

export type FilterRuleError = {
  rule: string;
  error: string;
};

export type FilterMatchResult = {
  index: number;
  matched: boolean;
  rule: string | null;
  packId: string | null;
};

export type FilterBatchResponse = {
  matches: FilterMatchResult[];
  errors: FilterRuleError[];
  compiledCount: number;
};

export type InstantViewArticle = {
  url: string;
  displayUrl: string;
  siteName: string | null;
  title: string | null;
  description: string | null;
  author: string | null;
  views: number | null;
  content: RichMessage;
};

export type StoryRow = {
  id: number;
  mediaKey?: string | null;
  peerId: number;
  date: number;
  expireDate: number;
  caption: string;
  kind: "photo" | "video" | "other";
  duration: number;
  pinned: boolean;
  closeFriends: boolean;
  noforwards: boolean;
  out: boolean;
  viewsCount: number | null;
};

export type PeerStoryGroup = {
  peerId: number;
  title: string;
  username: string | null;
  photoId?: string | null;
  /** `true` = archived, `false` = main chat list, `null`/`undefined` = unknown (fail-closed). */
  archived?: boolean | null;
  /** Effective mute for Archive outline (chat muted or stories hidden). */
  muted?: boolean;
  storiesHidden?: boolean;
  maxReadId: number;
  unreadCount: number;
  items: StoryRow[];
};

export type RecommendedChannel = {
  id: number;
  title: string;
  username?: string;
  photoId?: string;
  participantsCount?: number;
};

/** Kept as an alias for callers that imported the extension type. */
export type MediaPreservedUiEvent = { type: "mediaPreserved"; peerId: number; id: number; path: string };
export type ChatUiEvent = UiEvent | MediaPreservedUiEvent;

export type TypingAction = "typing" | "cancel" | "voice" | "round" | "video" | "photo" | "file" | "sticker";

/** Who is typing in a chat right now, by chat ID. */
export type TypingState = Record<number, { userId: number; action: TypingAction }>;

/** "печатает…", "записывает голосовое…" and so on. */
export function typingText(action: TypingAction): string {
  switch (action) {
    case "voice":
      return "записывает голосовое…";
    case "round":
      return "записывает видеосообщение…";
    case "video":
      return "отправляет видео…";
    case "photo":
      return "отправляет фото…";
    case "file":
      return "отправляет файл…";
    case "sticker":
      return "выбирает стикер…";
    case "cancel":
      return "";
    default:
      return "печатает…";
  }
}

export type HistoryPage = {
  messages: Message[];
  /** Newest ID confirmed by the server before merging local arrivals. */
  serverHeadId: number | null;
  /** Exclusive cursor for the next request, even if every row was hidden. */
  nextBeforeId: number | null;
};

export type DialogPage = {
  dialogs: Dialog[];
  done: boolean;
  /** Index of the first returned row in this generation (0 = full resync). */
  start: number;
  /** Monotonic generation ID; a new full resync replaces, not merges, the list. */
  resync_id: number;
};

/** Upload chunk size: bounds WebView memory to one piece instead of the whole
 * file. The backend appends each chunk to a temp file and streams it back to
 * Telegram in chunks, so neither side holds a large file whole in memory. */
const UPLOAD_CHUNK_BYTES = 1024 * 1024;
/** Matches the backend MAX_SEND_BYTES: 2 GiB (streamed in parallel chunks). */
const UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export async function captureStagingGeneration(slot: string): Promise<number> {
  const job = startAccountJob(slot);
  const generation = await invoke<number>("staging_generation", { slot });
  // Capture the UI epoch before the IPC await as well: a delayed capture
  // response must not bind an operation from the previous visit to this slot
  // to the newly logged-in account.
  if (currentAccountSlot !== "" && !accountJobIsCurrent(job)) {
    throw { code: "ACCOUNT_GONE", message: "account lifecycle changed before staging media", waitSeconds: null } satisfies UiError;
  }
  return generation;
}

/** Removes only the staged bytes for this exact slot lifecycle and token. */
export async function discardStagedFile(slot: string, token: string, generation: number): Promise<void> {
  await invoke<void>("discard_staged_file", { slot, token, generation });
}

export async function stageFile(file: Blob, token: string, slot: string, generation: number): Promise<void> {
  const job = currentAccountSlot === "" ? null : startAccountJob(slot);
  const ensureCurrent = () => {
    if (job && !accountJobIsCurrent(job)) {
      throw { code: "ACCOUNT_GONE", message: "account lifecycle changed while staging media", waitSeconds: null } satisfies UiError;
    }
  };
  if (file.size > UPLOAD_MAX_BYTES) {
    throw { code: "FILE_TOO_BIG", message: "the file is too big", waitSeconds: null } satisfies UiError;
  }
  let offset = 0;
  try {
    // do/while so an empty file still stages one (empty) chunk: the backend then
    // rejects it as FILE_EMPTY, exactly as the old whole-body path did.
    do {
      ensureCurrent();
      const chunk = file.slice(offset, offset + UPLOAD_CHUNK_BYTES);
      const bytes = new Uint8Array(await chunk.arrayBuffer());
      ensureCurrent();
      const response = await invoke<number>("stage_file", bytes, {
        headers: {
          "x-slot": slot,
          "x-token": token,
          "x-offset": String(offset),
          "x-generation": String(generation),
        },
      });
      if (offset === 0 && response !== generation) {
        throw { code: "ACCOUNT_GONE", message: "account lifecycle changed while staging media", waitSeconds: null } satisfies UiError;
      }
      ensureCurrent();
      offset += UPLOAD_CHUNK_BYTES;
    } while (offset < file.size);
  } catch (error) {
    // This operation never completed, so no caller can retry by handing off
    // these bytes. Preserve the original error if cleanup is unavailable.
    await discardStagedFile(slot, token, generation).catch(() => {});
    throw error;
  }
}

/** Result of `forward_messages`: the rows that landed plus how many selected
 * messages could not be reproduced (non-zero only on the noforwards copy path;
 * a normal forward may return an empty/short echo without skipping anything). */
export type EditedText = { text: string; entities: Entity[] };

export type ForwardResult = {
  rows: Message[];
  skipped: number;
  forwardedSourceIds: number[];
  partialError?: string | null;
};

export type WikiLookupResult = {
  title: string;
  description: string;
  extract: string;
  url: string;
  lang: string;
};

export type GithubLookupResult = {
  kind: "user" | "repo" | string;
  title: string;
  subtitle: string;
  bio: string;
  url: string;
  language: string;
  primaryMetricLabel: string;
  primaryMetricValue: number;
  secondaryMetricLabel: string;
  secondaryMetricValue: number;
  tertiaryMetricLabel: string;
  tertiaryMetricValue: number;
};

export type PinnedSummary = { total: number; latest: Message | null };
export type ForumSearchHit = { message: Message; topicId: number };
export type ForumSearchPage = { hits: ForumSearchHit[]; total: number; nextBeforeId: number | null };
export type ForumPinsPage = { rows: Message[]; total: number; nextBeforeId: number | null };

export interface QuotePreview {
  id: number;
  senderId: number | null;
  senderName: string;
  outgoing: boolean;
  text: string;
  kind: string;
  deleted: boolean;
}

export interface LocalMediaFolder {
  id: string;
  name: string;
  path: string;
  kind: string;
  count: number;
}

export interface LocalMediaItem {
  path: string;
  name: string;
  ext: string;
  mime: string;
  size: number;
  modifiedMs: number;
  isVideo: boolean;
  folderName: string;
}

/** Effective per-account privacy snapshot (falls back to global `AppSettings`). */
export function effectivePrivacy(
  settings: AppSettings | null | undefined,
  slot?: string | null,
): AccountPrivacyProfile | null {
  if (!settings) return null;
  const extra = slot ? settings.spoilerChatsBySlot?.[slot] : undefined;
  if (slot && settings.accountPrivacy?.[slot]) {
    const profile = settings.accountPrivacy[slot];
    // Older profiles keep a second collection. Merge like Settings::effective_profile
    // without mutating a stored profile in response to an unrelated toggle.
    if (!extra?.length) return profile;
    return { ...profile, spoilerChatIds: [...new Set([...(profile.spoilerChatIds ?? []), ...extra])] };
  }
  return {
    ghostRead: settings.ghostRead,
    ghostTyping: settings.ghostTyping,
    ghostOnline: settings.ghostOnline,
    markReadAfterSend: settings.markReadAfterSend,
    saveDeleted: settings.saveDeleted,
    saveTtl: settings.saveTtl,
    cacheRemovedChats: settings.cacheRemovedChats,
    spoilerChatIds: extra ?? [],
  };
}

export type StickerSetSummary = {
  id: string;
  accessHash: string;
  title: string;
  shortName: string;
  count: number;
};

export type StickerItem = {
  docId: string;
  alt: string;
  mimeType: string;
  width: number;
  height: number;
  animated: boolean;
  video: boolean;
};

export type SavedGifItem = {
  docId: string;
  mimeType: string;
  width: number;
  height: number;
};

const PICKER_THUMB_LIMIT = 128;
export async function pickerMediaAnimation(docId: string, slot = currentAccountSlot): Promise<{ url: string; kind: "tgs" | "webm" | "mp4" } | null> {
  const result = await invoke<[string, string] | null>("picker_media_animation", { slot, docId });
  if (!result || !["tgs", "webm", "mp4"].includes(result[1])) return null;
  return { url: convertFileSrc(result[0]), kind: result[1] as "tgs" | "webm" | "mp4" };
}

const pickerThumbUrls = new Map<string, Promise<string | null>>();

export function pickerMediaThumbUrl(docId: string, slot = currentAccountSlot): Promise<string | null> {
  const key = `${slot}:${docId}`;
  const cached = pickerThumbUrls.get(key);
  if (cached) {
    pickerThumbUrls.delete(key);
    pickerThumbUrls.set(key, cached);
    return cached;
  }
  const req = invoke<string | null>("picker_media_thumb", { slot, docId })
    .then((path) => {
      if (!path) {
        if (pickerThumbUrls.get(key) === req) pickerThumbUrls.delete(key);
        return null;
      }
      return convertFileSrc(path);
    })
    .catch(() => {
      if (pickerThumbUrls.get(key) === req) pickerThumbUrls.delete(key);
      return null;
    });
  pickerThumbUrls.set(key, req);
  while (pickerThumbUrls.size > PICKER_THUMB_LIMIT) {
    const oldest = pickerThumbUrls.keys().next().value;
    if (oldest === undefined) break;
    pickerThumbUrls.delete(oldest);
  }
  return req;
}

/**
 * Batch disk-only lookup for already-downloaded sticker/GIF thumbnails.
 * Populates `pickerThumbUrls` in 1 IPC round-trip so cached packs render
 * immediately without queuing N separate `picker_media_thumb` calls.
 */
export async function pickerMediaThumbsCached(
  docIds: readonly string[],
  slot = currentAccountSlot,
): Promise<Record<string, string>> {
  if (docIds.length === 0) return {};
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of docIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
    if (unique.length >= 128) break;
  }
  if (unique.length === 0) return {};
  try {
    const raw = await invoke<Record<string, string>>("picker_media_thumbs_cached", {
      slot,
      docIds: unique,
    });
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [docId, path] of Object.entries(raw)) {
      if (!path) continue;
      const url = convertFileSrc(path);
      out[docId] = url;
      const key = `${slot}:${docId}`;
      pickerThumbUrls.delete(key);
      pickerThumbUrls.set(key, Promise.resolve(url));
    }
    while (pickerThumbUrls.size > PICKER_THUMB_LIMIT) {
      const oldest = pickerThumbUrls.keys().next().value;
      if (oldest === undefined) break;
      pickerThumbUrls.delete(oldest);
    }
    return out;
  } catch {
    return {};
  }
}

async function historyPage(
  peerId: number,
  beforeId: number | null,
  limit: number,
  slot = currentAccountSlot,
): Promise<HistoryPage> {
  const result = await invoke<HistoryPage | Message[]>("history", { slot, peerId, beforeId, limit });
  if (!Array.isArray(result)) return result;
  // A development WebView can still be attached to an older native build.
  return {
    messages: result,
    serverHeadId: result[0]?.id ?? null,
    nextBeforeId: result.length < limit ? null : result.at(-1)?.id ?? null,
  };
}

// Preserve send order across Main remounts. A newer snapshot supersedes any
// waiting one, so a slow native call cannot accumulate scroll or badge updates.
function latestDesktopState() {
  let busy = false;
  let pending: { run: () => Promise<void>; resolve: () => void; reject: (err: unknown) => void } | undefined;
  async function flush() {
    busy = true;
    while (pending) {
      const job = pending;
      pending = undefined;
      try {
        await job.run();
        job.resolve();
      } catch (error) {
        job.reject(error);
      }
    }
    busy = false;
  }
  return (run: () => Promise<void>) => new Promise<void>((resolve, reject) => {
    pending?.resolve();
    pending = { run, resolve, reject };
    if (!busy) void flush();
  });
}
const publishActiveView = latestDesktopState();
const publishNotificationSound = latestDesktopState();
const publishUnread = latestDesktopState();
const publishTrayMenu = latestDesktopState();

export const api = {
  getState: () => invoke<UiState>("get_state"),
  saveKeys: (apiId: number, apiHash: string) =>
    invoke<UiState>("save_keys", { apiId, apiHash }),
  clearKeys: () => invoke<UiState>("clear_keys"),
  requestCode: (phone: string) => invoke<UiState>("request_code", { phone }),
  submitCode: (code: string) => invoke<UiState>("submit_code", { code }),
  submitPassword: (password: string) =>
    invoke<UiState>("submit_password", { password }),
  backToPhone: () => invoke<UiState>("back_to_phone"),
  loginQr: () => invoke<UiState>("login_qr"),
  qrRefresh: () => invoke<UiState>("qr_refresh"),
  checkQr: () => invoke<UiState>("check_qr"),
  signOut: () => invoke<UiState>("sign_out"),
  cachedDialogs: (slot = currentAccountSlot, offset?: number, limit?: number) =>
    invoke<Dialog[]>("cached_dialogs", {
      slot,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    }),
  cachedDialogsById: (peerIds: number[], slot: string) =>
    invoke<Dialog[]>("cached_dialogs", { slot, peerIds }),
  searchCachedDialogs: (query: string, slot = currentAccountSlot, limit = 150) =>
    invoke<Dialog[]>("search_cached_dialogs", { slot, query, limit }),
  loadDialogs: (reset: boolean, slot = currentAccountSlot) => invoke<DialogPage>("load_dialogs", { slot, reset }),
  /** Both history calls return messages newest first. */
  cachedHistory: (
    peerId: number,
    beforeId: number | null,
    limit: number,
    slot = currentAccountSlot,
    topicId: number | null = null,
  ) => invoke<Message[]>("cached_history", { slot, peerId, beforeId, limit, topicId }),
  /** Local SQLite and existing thumbnails only; never wakes a lazy account. */
  warmChatPreview: (peerId: number, slot = currentAccountSlot) =>
    invoke<void>("warm_chat_preview", { slot, peerId }),
  historyPage,
  prefetchHistory: (peerId: number, limit = 50, slot = currentAccountSlot) =>
    invoke<void>("prefetch_history", { slot, peerId, limit }),
  /** `slot` binds the send to the account captured before the first await:
   * a later account switch must not retarget the RPC (N-02/N-11). */
  sendMessage: (
    peerId: number,
    text: string,
    replyTo: number | null,
    slot: string,
    options?: { silent?: boolean; scheduleDate?: number | null; plain?: boolean; linkPreview?: LinkPreviewOptions },
  ) => {
    const payload: Record<string, unknown> = { slot, peerId, text, replyTo };
    if (options?.silent) payload.silent = true;
    if (options?.scheduleDate != null) payload.scheduleDate = options.scheduleDate;
    if (options?.plain) payload.plain = true;
    if (options?.linkPreview) payload.linkPreview = options.linkPreview;
    return invoke<Message>("send_message", payload);
  },
  supportedVoiceMimeTypes: () => invoke<string[]>("supported_voice_mime_types"),
  pinDialog: (peerId: number, pinned: boolean, slot: string) =>
    invoke<void>("pin_dialog", { slot, peerId, pinned }),
  markUnread: (peerId: number, unread: boolean, slot: string) =>
    invoke<void>("mark_unread", { slot, peerId, unread }),
  archiveDialog: (peerId: number, archived: boolean, slot: string) =>
    invoke<void>("archive_dialog", { slot, peerId, archived }),
  dialogArchiveState: (peerId: number, slot: string) =>
    invoke<boolean>("dialog_archive_state", { slot, peerId }),
  clearHistory: (peerId: number, slot: string) => invoke<void>("clear_history", { slot, peerId }),
  deleteChat: (peerId: number, slot: string, revoke?: boolean) =>
    invoke<void>("delete_chat", revoke !== undefined ? { slot, peerId, revoke } : { slot, peerId }),
  /** `emoji: ""` removes the own reaction. */
  /** `null`: any emoji is allowed; a list: only these (empty: none). */
  allowedReactions: (peerId: number, slot = currentAccountSlot) => invoke<string[] | null>("allowed_reactions", { slot, peerId }),
  react: (peerId: number, messageId: number, emoji: string, slot: string, topicId?: number | null) =>
    invoke<void>("react", { slot, peerId, messageId, emoji, topicId: topicId ?? null }),
  linkPreview: (url: string, slot: string) => invoke<WebPreview | null>("link_preview", { slot, url }),
  editMessage: (peerId: number, messageId: number, text: string, slot: string, linkPreview?: LinkPreviewOptions) =>
    invoke<EditedText | void>("edit_message", { slot, peerId, messageId, text, ...(linkPreview ? { linkPreview } : {}) }),
  summarizeMessage: (peerId: number, messageId: number, slot: string, toLang = "ru") =>
    invoke<AiTextResult>("summarize_message", { slot, peerId, messageId, toLang }),
  composeTextWithAi: (slot: string, text: string, entities: Entity[], mode: AiComposeMode) =>
    invoke<AiTextResult>("compose_text_with_ai", { slot, text, entities, mode }),
  deleteMessages: (
    peerId: number,
    ids: number[],
    forEveryone: boolean,
    slot: string,
    keepLocally?: boolean | null,
  ) =>
    invoke<void>("delete_messages", {
      slot,
      peerId,
      ids,
      forEveryone,
      ...(keepLocally !== undefined ? { keepLocally } : {}),
    }),
  pinMessage: (peerId: number, messageId: number, pinned: boolean, slot: string) =>
    invoke<void>("pin_message", { slot, peerId, messageId, pinned }),
  pinnedSummary: (peerId: number, slot = currentAccountSlot) =>
    invoke<PinnedSummary>("pinned_summary", { slot, peerId }),
  messagesAround: (peerId: number, messageId: number, limit = 50, slot = currentAccountSlot, offsetDate?: number) =>
    invoke<Message[]>("messages_around", {
      slot, peerId, messageId, limit, ...(offsetDate === undefined ? {} : { offsetDate }),
    }),
  /** `dropAuthor` forwards without the original sender ("без автора"); `dropCaption` strips media captions. */
  forwardMessages: (
    fromPeerId: number,
    ids: number[],
    toPeerId: number,
    dropAuthor: boolean,
    slot: string,
    topicId?: number,
    dropCaption = false,
  ) =>
    invoke<ForwardResult>("forward_messages", {
      slot,
      fromPeerId,
      ids,
      toPeerId,
      dropAuthor,
      ...(dropCaption ? { dropCaption: true } : {}),
      ...(topicId === undefined ? {} : { topicId }),
    }),
  /** Cross-account forward: downloads media via RAII temp file on `fromSlot` and uploads on `toSlot`. */
  crossAccountForward: (
    fromSlot: string,
    fromPeerId: number,
    ids: number[],
    toSlot: string,
    toPeerId: number,
    dropAuthor: boolean,
    topicId?: number,
  ) =>
    invoke<ForwardResult>("cross_account_forward", {
      fromSlot,
      fromPeerId,
      ids,
      toSlot,
      toPeerId,
      dropAuthor,
      ...(topicId === undefined ? {} : { topicId }),
    }),
  /** Auto-saves a View-Once (TTL) attachment into `Downloads/project_alpha/View Once` (gated on `saveTtl`). */
  saveTtlToDownloads: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<string>("save_ttl_to_downloads", { slot, peerId, messageId }),
  /** Converts a cached/Telegram video message to a 480x480 square video note via system `ffmpeg` on PATH and sends it. */
  sendVideoAsRound: (
    peerId: number,
    sourcePeerId: number,
    sourceMessageId: number,
    replyTo: number | null,
    silent = false,
    slot = currentAccountSlot,
    topicId?: number,
  ) =>
    invoke<Message>("send_video_as_round", {
      slot,
      peerId,
      sourcePeerId,
      sourceMessageId,
      replyTo,
      silent,
      ...(topicId === undefined ? {} : { topicId }),
    }),
  markRead: (peerId: number, slot: string) => invoke<void>("mark_read", { slot, peerId }),
  /** One cached message (deleted rows included) for a reply quote whose target
   * is no longer in the loaded window. */
  cachedMessage: (peerId: number, messageId: number, slot: string) =>
    invoke<Message | null>("cached_message", { slot, peerId, messageId }),
  /** Compact batched quote previews for reply targets outside the loaded window. */
  quotePreviews: (peerId: number, ids: number[], slot = currentAccountSlot) =>
    invoke<QuotePreview[]>("quote_previews", { slot, peerId, ids }),
  peerInfo: (peerId: number, slot: string) => invoke<PeerInfo>("peer_info", { slot, peerId }),
  /** Local cache only. The active slot and visibility rules are checked on both sides of the query. */
  chatActivity: (peerId: number, slot: string, filters?: ActivityFilters) =>
    invoke<ChatActivityDay[]>("chat_activity", { peerId, slot, ...(filters ? { filters } : {}) }),
  /** Explicit user action only. No Telegram account or peer identifiers. */
  publicActivity: (provider: PublicActivityProvider, username: string) =>
    invoke<PublicActivity>("public_activity", { provider, username }),
  profilePhotos: (peerId: number, slot: string, cursor = 0) =>
    invoke<ProfilePhotoPage>("profile_photos", { slot, peerId, cursor }),
  profilePhoto: async (peerId: number, slot: string, photoId: string, cursor: number | null) => {
    const path = await invoke<string>("profile_photo", { slot, peerId, photoId, cursor });
    return path ? convertFileSrc(path) : null;
  },
  profileMusic: (peerId: number, slot: string, offset = 0) =>
    invoke<ProfileMusicPage>("profile_music", { slot, peerId, offset }),
  profileGifts: (peerId: number, slot: string, offset = "", collectionId: number | null = null, byValue = false) =>
    invoke<ProfileGiftPage>("profile_gifts", { slot, peerId, offset, collectionId, byValue }),
  profileCommonGroups: (peerId: number, slot: string, maxId = 0) =>
    invoke<ProfileCommonGroupsPage>("profile_common_groups", { slot, peerId, maxId }),
  profileGiftCollections: (peerId: number, slot: string) =>
    invoke<ProfileGiftCollection[]>("profile_gift_collections", { slot, peerId }),
  profileArtwork: async (peerId: number, slot: string, documentId: string, animation = false) => {
    const path = await invoke<string | null>("profile_artwork", { slot, peerId, documentId, animation });
    return path ? convertFileSrc(path) : null;
  },
  profileMusicUrl: (peerId: number, slot: string, track: ProfileTrack) =>
    invoke<string>("profile_music_url", { slot, peerId, documentId: track.id, position: track.position }),
  /** Shared media of one kind, newest first; pages older than `beforeId`. */
  sharedMedia: (peerId: number, kind: SharedKind | "pinned", beforeId: number | null, limit = 60, slot = currentAccountSlot) =>
    invoke<Message[]>("shared_media", { slot, peerId, kind, beforeId, limit }),
  setMuted: (peerId: number, muted: boolean, slot: string) =>
    invoke<void>("set_muted", { slot, peerId, muted }),
  contacts: (slot = currentAccountSlot) => invoke<Contact[]>("contacts", { slot }),
  cacheSize: () => invoke<number>("cache_size"),
  cacheBreakdown: (slot?: string) => invoke<CacheBreakdown>("cache_breakdown", { slot: slot ?? null }),
  clearCacheCategories: (categories: CacheCategory[], slot?: string) => invoke<CacheBreakdown>("clear_cache_categories", { slot: slot ?? null, categories }),
  clearCache: (slot?: string) => invoke<number>("clear_cache", { slot: slot ?? null }),
  autostartEnabled: () => invoke<boolean>("plugin:autostart|is_enabled"),
  setAutostart: (on: boolean) => invoke<void>(on ? "plugin:autostart|enable" : "plugin:autostart|disable"),
  folders: (selfId: number, slot = currentAccountSlot) => invoke<Folder[]>("folders", { slot, selfId }),
  prepareFolderMembership: (selfId: number, input: FolderMembershipInput, slot = currentAccountSlot) =>
    invoke<FolderMembershipPreview>("prepare_folder_membership", { slot, selfId, input }),
  applyFolderMembership: (token: string, confirmExclusions: boolean, slot = currentAccountSlot) =>
    invoke<FolderMembershipResult>("apply_folder_membership", { slot, token, confirmExclusions }),
  undoFolderMembership: (token: string, slot = currentAccountSlot) =>
    invoke<FolderMembershipResult>("undo_folder_membership", { slot, token }),
  saveFolder: (selfId: number, input: SaveFolderInput, slot = currentAccountSlot) =>
    invoke<Folder[]>("save_folder", { slot, selfId, input }),
  deleteFolder: (selfId: number, folderId: number, slot = currentAccountSlot) =>
    invoke<Folder[]>("delete_folder", { slot, selfId, folderId }),
  reorderFolders: (selfId: number, order: number[], slot = currentAccountSlot) =>
    invoke<Folder[]>("reorder_folders", { slot, selfId, order }),
  releaseSearchCursor: (cursor: string | null, slot: string | undefined, query: string, peerId: number | null, filter?: GlobalSearchFilter) => {
    if (cursor) void invoke<void>("release_search_cursor", { slot: slot ?? currentAccountSlot, query, peerId, filter, cursor }).catch(() => {});
  },
  searchChat: (peerId: number, query: string, slot = currentAccountSlot, cursor: string | null = null) =>
    invoke<SearchChatPage>("search_chat", { slot, peerId, query, cursor }),
  searchForum: (
    slot: string,
    peerId: number,
    topicId: number | null,
    query: string,
    beforeId: number | null = null,
  ) => invoke<ForumSearchPage>("forum_search", { slot, peerId, topicId, query, beforeId }),
  forumTopicPins: (slot: string, peerId: number, topicId: number, beforeId: number | null, limit: number) =>
    invoke<ForumPinsPage>("forum_topic_pins", { slot, peerId, topicId, beforeId, limit }),
  searchGlobal: (query: string, slot = currentAccountSlot, filter?: GlobalSearchFilter, cursor: string | null = null) =>
    invoke<SearchGlobalPage>("search_global", {
      slot,
      query,
      cursor,
      ...(filter && filter !== "all" ? { filter } : {}),
    }),
  searchPeople: (query: string, slot = currentAccountSlot) => invoke<FoundChat[]>("search_people", { slot, query }),
  resolveUsername: (username: string, slot = currentAccountSlot) => invoke<FoundChat>("resolve_username", { slot, username }),
  queryInlineBot: (slot: string, botUsername: string, peerId: number, query: string, offset: string, requestKey: string, sequence: number) =>
    invoke<InlineBotPage>("query_inline_bot", { slot, botUsername, peerId, query, offset, requestKey, sequence }),
  cancelInlineBotQuery: (slot: string, requestKey: string, sequence: number) =>
    invoke<void>("cancel_inline_bot_query", { slot, requestKey, sequence }),
  sendInlineBotResult: (slot: string, peerId: number, queryId: string, resultId: string, replyTo: number | null, topicId: number | null, silent = false, hideVia = false) =>
    invoke<Message>("send_inline_bot_result", { slot, peerId, queryId, resultId, replyTo, topicId, silent, hideVia }),
  inlineBotResultMedia: async (slot: string, peerId: number, queryId: string, resultId: string, animated = false): Promise<{ url: string; kind: string } | null> => {
    const result = await invoke<[string, string] | null>("inline_bot_result_media", { slot, peerId, queryId, resultId, animated });
    return result ? { url: convertFileSrc(result[0]), kind: result[1] } : null;
  },
  startInlineBot: (slot: string, botUsername: string, startParam: string) =>
    invoke<number>("start_inline_bot", { slot, botUsername, startParam }),
  setTyping: (peerId: number, slot: string, topicId?: number) =>
    invoke<void>("set_typing", { slot, peerId, ...(topicId === undefined ? {} : { topicId }) }),
  ghostException: (peerId: number, on: boolean, slot = currentAccountSlot) =>
    invoke<void>("ghost_exception", { slot, peerId, on }),
  ghostExceptions: (slot = currentAccountSlot) => invoke<number[]>("ghost_exceptions", { slot }),
  ghostTypingException: (peerId: number, on: boolean, slot = currentAccountSlot) =>
    invoke<void>("ghost_typing_exception", { slot, peerId, on }),
  ghostTypingExceptions: (slot = currentAccountSlot) =>
    invoke<number[]>("ghost_typing_exceptions", { slot }),
  /** AyuMode spy: when the other side read our messages in this chat. */
  chatReceipts: (peerId: number, limit = 50, slot = currentAccountSlot) =>
    invoke<ReadReceipt[]>("chat_receipts", { slot, peerId, limit }),
  /** AyuMode last-seen: the last recorded online status of a peer. */
  contactLastSeen: (peerId: number, slot = currentAccountSlot) =>
    invoke<LastSeen | null>("contact_last_seen", { slot, peerId }),
  /** AyuMode edit history: archived previous versions, newest first. */
  messageRevisions: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<Revision[]>("message_revisions", { slot, peerId, messageId }),
  /** Burns a self-destructing message (irreversible; confirm in the UI). */
  burnEphemeral: (peerId: number, messageId: number, slot: string) =>
    invoke<string | null>("burn_ephemeral", { peerId, messageId, slot }),
  /** Votes in a poll; options are the payload's base64 option bytes. */
  sendVote: (peerId: number, messageId: number, options: string[], slot: string) =>
    invoke<void>("send_vote", { slot, peerId, messageId, options }),
  botCallbackAnswer: (peerId: number, messageId: number, data: string, slot: string) =>
    invoke<BotCallbackAnswer>("bot_callback_answer", { slot, peerId, messageId, data }),
  sendPoll: (
    peerId: number,
    payload: {
      question: string;
      options: string[];
      anonymous: boolean;
      multipleChoice: boolean;
      quiz: boolean;
      correctOption: number | null;
      replyTo?: number | null;
      topicId?: number;
    },
    slot: string,
  ) =>
    invoke<Message>("send_poll", {
      slot,
      peerId,
      question: payload.question,
      options: payload.options,
      anonymous: payload.anonymous,
      multipleChoice: payload.multipleChoice,
      quiz: payload.quiz,
      correctOption: payload.correctOption,
      ...(payload.topicId === undefined ? {} : { topicId: payload.topicId }),
      replyTo: payload.replyTo ?? null,
    }),
  channelFeed: (opts?: {
    slot?: string;
    limit?: number;
    beforeDate?: number | null;
    beforeId?: number | null;
    beforePeerId?: number | null;
    peerId?: number | null;
    includeArchived?: boolean;
  }) =>
    invoke<FeedPost[]>("channel_feed", {
      slot: opts?.slot ?? currentAccountSlot,
      limit: opts?.limit ?? 40,
      beforeDate: opts?.beforeDate ?? null,
      beforeId: opts?.beforeId ?? null,
      beforePeerId: opts?.beforePeerId ?? null,
      peerId: opts?.peerId ?? null,
      includeArchived: opts?.includeArchived ?? false,
    }),
  setActiveChat: (peerId: number | null, expectedSlot?: string, topicId: number | null = null, secondaryPeerId: number | null = null) => {
    if (expectedSlot !== undefined && expectedSlot !== currentAccountSlot) return Promise.resolve();
    const slot = expectedSlot ?? currentAccountSlot;
    return publishActiveView(() => slot === currentAccountSlot
      ? invoke<void>("set_active_chat", { peerId, secondaryPeerId, topicId, expectedSlot: slot })
      : Promise.resolve());
  },
  setUnread: (unread: number, expectedSlot?: string) => {
    if (expectedSlot !== undefined && expectedSlot !== currentAccountSlot) return Promise.resolve();
    const slot = expectedSlot ?? currentAccountSlot;
    return publishUnread(() => slot === currentAccountSlot
      ? invoke<void>("set_unread", { unread, expectedSlot: slot })
      : Promise.resolve());
  },
  syncNotificationSound: (muted: boolean, custom: boolean) =>
    publishNotificationSound(() => invoke<void>("sync_notification_sound", { muted, custom })),
  syncCustomNotifications: (enabled: boolean) =>
    invoke<void>("sync_custom_notifications", { enabled }),
  notifyPopupBootstrap: () =>
    invoke<CustomNotificationSnapshot>("notify_popup_bootstrap"),
  notifyPopupResize: (height: number) =>
    invoke<void>("notify_popup_resize", { height }),
  notifyPopupFocusReply: (active: boolean) =>
    invoke<void>("notify_popup_focus_reply", { active }),
  notifyPopupAction: (
    id: string,
    action: "open" | "reply" | "mark_read" | "dismiss" | "dismiss_all",
    replyText?: string,
  ) => invoke<void>("notify_popup_action", { id, action, replyText: replyText ?? null }),
  notifyPopupPreview: () =>
    invoke<void>("notify_popup_preview"),
  /** The accounts on disk, with per-account unread, never opening a session. */
  accountsList: () => invoke<AccountInfo[]>("accounts_list"),
  /** The chosen account becomes the one every existing command talks to. */
  accountsSwitch: (slot: string) => invoke<UiState>("accounts_switch", { slot }),
  /** Opens a pending login slot; the UI switches to the login screens. */
  accountsAdd: () => invoke<UiState>("accounts_add"),
  /** True while a pending `accounts_add` login is active and cancellable. */
  accountsAdding: () => invoke<boolean>("accounts_adding"),
  /** Wipes the pending login and returns to the state before it. */
  accountsCancelAdd: () => invoke<UiState>("accounts_cancel_add"),
  /** Server sign-out for the slot, then its directories are deleted. */
  accountsLogout: (slot: string) => invoke<UiState>("accounts_logout", { slot }),
  /**
   * Sends a file. The bytes are staged to the backend in bounded chunks (never
   * whole in memory); progress arrives as "upload" events carrying `token`.
   */
  sendFile: async (
    peerId: number,
    file: File,
    options: {
      caption: string;
      asPhoto: boolean;
      spoiler?: boolean;
      /** From `videoInfo`: sends the file as a playable video. */
      video: string;
      replyTo: number | null;
      token: string;
      topicId?: number;
    },
    slot: string,
  ) => {
    const generation = await captureStagingGeneration(slot);
    await stageFile(file, options.token, slot, generation);
    return invoke<Message>("send_file", new Uint8Array(0), {
      headers: {
        "x-slot": slot,
        "x-generation": String(generation),
        "x-video": options.video,
        "x-peer": String(peerId),
        "x-name": encodeURIComponent(file.name || "file"),
        "x-caption": encodeURIComponent(options.caption),
        "x-as-photo": options.asPhoto ? "1" : "0",
        "x-spoiler": options.spoiler ? "1" : "0",
        "x-reply-to": options.replyTo === null ? "" : String(options.replyTo),
        ...(options.topicId === undefined ? {} : { "x-topic-id": String(options.topicId) }),
        "x-token": options.token,
        "x-staged": "1",
      },
    });
  },
  editMessageMedia: async (
    peerId: number, messageId: number, file: File,
    options: { token: string; asFile: boolean; spoiler: boolean; caption: string; video: string; linkPreview?: LinkPreviewOptions },
    slot: string,
  ) => {
    const generation = await captureStagingGeneration(slot);
    await stageFile(file, options.token, slot, generation);
    return invoke<Message | null>("edit_message_media", {
      slot, peerId, messageId, token: options.token, name: file.name || "file",
      asFile: options.asFile, spoiler: options.spoiler, caption: options.caption, video: options.video,
      linkPreview: options.linkPreview ?? null, generation,
    });
  },
  /** Uploads one file of an album; `sendAlbum` then sends them together. */
  uploadFile: async (file: File, token: string, slot: string, generation: number): Promise<number> => {
    await stageFile(file, token, slot, generation);
    await invoke<void>("upload_file", new Uint8Array(0), {
      headers: {
        "x-slot": slot,
        "x-generation": String(generation),
        "x-name": encodeURIComponent(file.name || "file"),
        "x-token": token,
        "x-staged": "1",
      },
    });
    return generation;
  },
  /**
   * Sends a voice recording. The bytes go as the raw request body (no base64
   * copy), like `sendFile`; the backend converts them to OGG/Opus.
   */
  sendVoice: async (peerId: number, blob: Blob, replyTo: number | null, slot: string, topicId?: number) =>
    invoke<Message>("send_voice", new Uint8Array(await blob.arrayBuffer()), {
      headers: {
        "x-slot": slot,
        "x-peer": String(peerId),
        "x-reply-to": replyTo === null ? "" : String(replyTo),
        ...(topicId === undefined ? {} : { "x-topic-id": String(topicId) }),
      },
    }),
  sendAlbum: (
    peerId: number,
    items: { token: string; asPhoto: boolean; video: string; spoiler?: boolean }[],
    caption: string,
    replyTo: number | null,
    slot: string,
    generation: number,
    topicId?: number,
  ) => invoke<Message[]>("send_album", { slot, generation, peerId, items, caption, replyTo, ...(topicId === undefined ? {} : { topicId }) }),
  savedSourcesPage: (cursor: string | null, tag: string | null, slot = currentAccountSlot, limit = 30) =>
    invoke<SavedSourcesPage>("saved_sources_page", { slot, cursor, tag, limit }),
  chatPermissions: (peerId: number, slot = currentAccountSlot) =>
    invoke<ChatPermissionsSnapshot>("chat_permissions", { slot, peerId }),
  chatAdmins: (peerId: number, offset: number | null = null, limit = 50, slot = currentAccountSlot) =>
    invoke<AdminMembersPage>("chat_admins", { slot, peerId, offset, limit }),
  chatAdminLog: (peerId: number, query: string | null, maxId: number | null, slot = currentAccountSlot, limit = 50) =>
    invoke<AdminLogPage>("chat_admin_log", { slot, peerId, query, maxId, limit }),
  listScheduledMessages: (peerId: number, slot = currentAccountSlot) =>
    invoke<ScheduledMessageItem[]>("list_scheduled_messages", { slot, peerId }),
  sendScheduledNow: (peerId: number, ids: number[], slot = currentAccountSlot) =>
    invoke<number[]>("send_scheduled_now", { slot, peerId, ids }),
  deleteScheduledMessages: (peerId: number, ids: number[], slot = currentAccountSlot) =>
    invoke<number[]>("delete_scheduled_messages", { slot, peerId, ids }),
  rescheduleMessage: (peerId: number, id: number, scheduleDate: number, slot = currentAccountSlot) =>
    invoke<ScheduledMessageItem>("reschedule_message", { slot, peerId, id, scheduleDate }),
  peerPresence: (peerId: number, slot = currentAccountSlot) => invoke<Presence | null>("peer_presence", { slot, peerId }),
  /** Resolves to the actual path in Downloads or Documents/project_alpha. */
  saveFile: (peerId: number, messageId: number, slot = currentAccountSlot, cancelToken?: string) =>
    invoke<string>("save_file", {
      slot,
      peerId,
      messageId,
      ...(cancelToken === undefined ? {} : { cancelToken }),
    }),
  cancelSaveFile: (cancelToken: string) =>
    invoke<boolean>("cancel_save_file", { cancelToken }),
  readLocalPdfBytes: (peerId: number, messageId: number, slot: string, cancelToken?: string) =>
    invoke<number[]>("read_local_pdf_bytes", {
      slot,
      peerId,
      messageId,
      ...(cancelToken === undefined ? {} : { cancelToken }),
    }),
  openDownloadedFile: (path: string) =>
    invoke<void>("open_downloaded_file", { path }),
  windowMotionState: () =>
    invoke<{ minimized: boolean; visible: boolean; focused: boolean; bgIdle: boolean }>("window_motion_state"),
  saveRichDocument: (peerId: number, messageId: number, documentId: string, slot: string) =>
    invoke<string>("save_rich_document", { slot, peerId, messageId, documentId }),
  loadRichMessage: (peerId: number, messageId: number, slot: string) =>
    invoke<RichMessage>("load_rich_message", { slot, peerId, messageId }),
  sendRichMessage: (peerId: number, markdown: string, replyTo: number | null, slot: string, topicId: number | null) =>
    invoke<Message>("send_rich_message", { slot, peerId, markdown, replyTo, topicId }),
  /** Cancels an in-flight full-file download (viewer closed / file switched).
   *  A miss is not an error; per-chunk timeouts bound it even without this. */
  cancelDownload: (peerId: number, messageId: number, slot?: string, channelId?: number) =>
    invoke<boolean>("cancel_download", { slot: slot ?? null, peerId, messageId, channelId }),
  /**
   * Starts the live event stream; envelopes arrive in batches, each tagged
   * with its account. The handler gets envelopes (not bare events) because
   * the account tag is what the caller filters on: only the active slot's
   * events reach the chat UI, the rest are dropped (unread totals are
   * computed backend-side, so nothing else needs foreign accounts yet).
   */
  subscribe: async (handler: (envelopes: UiEventEnvelope[]) => void): Promise<() => void> => {
    const onEvent = new Channel<UiEventEnvelope[]>();
    let activeHandler: ((e: UiEventEnvelope[]) => void) | null = handler;
    onEvent.onmessage = (e) => {
      if (!activeHandler) return;
      dispatchProxyHealth(e);
      activeHandler(e);
    };
    await invoke<void>("subscribe", { onEvent });
    return () => {
      activeHandler = null;
      onEvent.onmessage = () => {};
    };
  },
  /** Privacy switches (ghost mode, anti-delete); returns the full settings. */
  getSettings: () => invoke<AppSettings>("get_settings"),
  setSetting: (key: string, value: boolean) =>
    invoke<AppSettings>("set_setting", { key, value }),
  setDownloadBoost: (level: number) =>
    invoke<AppSettings>("set_download_boost", { level }),
  setCaptureProtection: (mode: 0 | 1 | 2) =>
    invoke<AppSettings>("set_capture_protection", { mode }),
  /** Sets the Socks5 proxy (`host:port` or `socks5://host:port`; "" clears). */
  setProxy: (url: string) => invoke<AppSettings>("set_proxy", { url }),
  netStatus: () => invoke<NetStatus>("net_status"),
  netProxyHealth: () => invoke<ProxyHealth | null>("net_proxy_health"),
  netCheckActiveProxy: () => invoke<ProxyHealth>("net_check_active_proxy"),
  netSaveProxy: (entry: ProxyEntry) => invoke<AppSettings>("net_save_proxy", { entry }),
  netDeleteProxy: (id: string) => invoke<AppSettings>("net_delete_proxy", { id }),
  netImportProxies: (raw: string) => invoke<AppSettings>("net_import_proxies", { raw }),
  netSelectProxy: (id: string | null) => invoke<AppSettings>("net_select_proxy", { id }),
  netSetProxyEnabled: (enabled: boolean) => invoke<AppSettings>("net_set_proxy_enabled", { enabled }),
  netCheckProxy: (id: string) => invoke<AppSettings>("net_check_proxy", { id }),
  netCheckAllProxies: () => invoke<AppSettings>("net_check_all_proxies"),
  netCheckTgWsProxy: () => invoke<number | null>("net_check_tg_ws_proxy"),
  netRotateProxy: () => invoke<AppSettings | null>("net_rotate_proxy"),
  netSaveSubscription: (subscription: ProxySubscription) =>
    invoke<AppSettings>("net_save_subscription", { subscription }),
  netDeleteSubscription: (id: string) => invoke<AppSettings>("net_delete_subscription", { id }),
  netRefreshSubscription: (id: string) => invoke<AppSettings>("net_refresh_subscription", { id }),
  netRefreshAllSubscriptions: () => invoke<AppSettings>("net_refresh_all_subscriptions"),
  netSetMediaRoute: (mode: string, proxyId: string | null) =>
    invoke<AppSettings>("net_set_media_route", { mode, proxyId }),
  netSetTgWsProxy: (enabled: boolean, dcMap: string) =>
    invoke<AppSettings>("net_set_tg_ws_proxy", { enabled, dcMap }),
  netSetAdvanced: (params: {
    dohProvider: number;
    customDohUrl: string;
    ipStrategy: number;
    bypassProxyOnVpn: boolean;
    proxyRotationEnabled: boolean;
    proxyRotationTimeoutSec: number;
  }) => invoke<AppSettings>("net_set_advanced", params),
  netLogsList: (limit = 200, query?: string) =>
    invoke<NetLogEntry[]>("net_logs_list", { limit, query: query ?? null }),
  netLogsClear: () => invoke<void>("net_logs_clear"),
  toggleAccountGhost: (slot: string) => invoke<AppSettings>("toggle_account_ghost", { slot }),
  setAccountPrivacy: (slot: string, profile: AccountPrivacyProfile, field?: Exclude<keyof AccountPrivacyProfile, "spoilerChatIds">) =>
    invoke<AppSettings>("set_account_privacy", { slot, profile, field }),
  patchGlobalPrivacy: (patch: GlobalPrivacyPatch) =>
    invoke<AppSettings>("patch_global_privacy", { patch }),
  patchAccountPrivacy: (slot: string, patch: AccountPrivacyPatch) =>
    invoke<AppSettings>("patch_account_privacy", { slot, patch }),
  clearAccountPrivacy: (slot: string) =>
    invoke<AppSettings>("clear_account_privacy", { slot }),
  toggleSpoilerChat: (slot: string, peerId: number, enabled: boolean) =>
    invoke<AppSettings>("toggle_spoiler_chat", { slot, peerId, enabled }),
  securityStatus: () => invoke<SecurityStatus>("security_status"),
  securitySetPin: (currentPin: string | null, newPin: string) =>
    invoke<SecurityStatus>("security_set_pin", { currentPin, newPin }),
  securityClearPin: (currentPin: string) =>
    invoke<SecurityStatus>("security_clear_pin", { currentPin }),
  securitySetPanicPin: (currentPin: string | null, panicPin: string | null) =>
    invoke<SecurityStatus>("security_set_panic_pin", { currentPin, panicPin }),
  securityVerifyPin: (pin: string) =>
    invoke<PinVerifyResult>("security_verify_pin", { pin }),
  securityLockHidden: () => invoke<SecurityStatus>("security_lock_hidden"),
  securitySetHiddenConfig: (params: {
    hiddenSlots: string[];
    safeSlot: string | null;
    autoHideTimeoutSec: number;
    hideNotifications: boolean;
    hideSettingsWhenMasked: boolean;
  }) => invoke<SecurityStatus>("security_set_hidden_config", params),
  translateMessage: (
    peerId: number,
    messageId: number,
    options?: { slot?: string; targetLang?: string; provider?: string; force?: boolean },
  ) =>
    invoke<TranslatedMessage>("translate_message", {
      slot: options?.slot ?? currentAccountSlot,
      peerId,
      messageId,
      targetLang: options?.targetLang ?? null,
      provider: options?.provider ?? null,
      force: options?.force ?? false,
    }),
  translatePoll: (peerId: number, messageId: number, slot = currentAccountSlot, targetLang?: string) =>
    invoke<TranslatedPoll>("translate_poll", {
      slot,
      peerId,
      messageId,
      targetLang: targetLang ?? null,
    }),
  stickerSetsList: (slot = currentAccountSlot) =>
    invoke<StickerSetSummary[]>("sticker_sets_list", { slot }),
  stickerSetItems: (setId: string, accessHash: string, slot = currentAccountSlot) =>
    invoke<StickerItem[]>("sticker_set_items", { slot, setId, accessHash }),
  savedGifsList: (slot = currentAccountSlot) =>
    invoke<SavedGifItem[]>("saved_gifs_list", { slot }),
  sendSavedDocument: (
    peerId: number,
    docId: string,
    replyTo: number | null,
    topicId: number | null,
    slot = currentAccountSlot,
  ) =>
    invoke<void>("send_saved_document", {
      slot,
      peerId,
      docId,
      replyTo,
      topicId,
    }),
  translateText: (text: string, options?: { slot?: string; targetLang?: string; provider?: string }) =>
    invoke<TranslatedMessage>("translate_text", {
      slot: options?.slot ?? currentAccountSlot,
      text,
      targetLang: options?.targetLang ?? null,
      provider: options?.provider ?? null,
    }),
  setTranslationSettings: (params: {
    translationProvider: string;
    translationTargetLang: string;
    translationKeepMarkdown: boolean;
    translationDeeplKey: string;
    llmProvider: string;
    llmBaseUrl: string;
    llmModel: string;
    llmApiKeys: string;
    llmSystemPrompt: string;
    llmTemperatureTenths: number;
  }) => invoke<AppSettings>("set_translation_settings", params),
  toggleChatAutoTranslate: (peerId: number, enabled: boolean, slot = currentAccountSlot) =>
    invoke<AppSettings>("toggle_chat_auto_translate", { slot, peerId, enabled }),
  clearTranslationsCache: (slot = currentAccountSlot) =>
    invoke<number>("clear_translations_cache", { slot }),
  setVoiceBitrate: (kbps: number) => invoke<AppSettings>("set_voice_bitrate", { kbps }),
  banMember: (peerId: number, userId: number, banned: boolean, slot = currentAccountSlot) =>
    invoke<void>("ban_member", { slot, peerId, userId, banned }),
  restrictMember: (peerId: number, userId: number, untilDate: number, slot = currentAccountSlot) =>
    invoke<void>("restrict_member", { slot, peerId, userId, untilDate }),
  kickMember: (peerId: number, userId: number, slot = currentAccountSlot) =>
    invoke<void>("kick_member", { slot, peerId, userId }),
  deleteUserMessages: (peerId: number, userId: number, slot = currentAccountSlot) =>
    invoke<void>("delete_user_messages", { slot, peerId, userId }),
  messageReactionsList: (
    peerId: number,
    messageId: number,
    slot = currentAccountSlot,
    offset: string | null = null,
  ) => invoke<MessageReactionsPage>("message_reactions_list", { slot, peerId, messageId, offset }),
  messageReadAt: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<number | null>("message_read_at", { slot, peerId, messageId }),
  messageReadParticipants: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<ReadParticipant[]>("message_read_participants", { slot, peerId, messageId }),
  getDiscussionMessage: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<DiscussionInfo>("get_discussion_message", { slot, peerId, messageId }),
  getReplies: (peerId: number, msgId: number, offsetId: number | null, limit = 30, slot = currentAccountSlot) =>
    invoke<RepliesPage>("get_replies", { slot, peerId, msgId, offsetId, limit }),
  inspectRoundVideo: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<RoundVideoReport>("inspect_round_video", { slot, peerId, messageId }),
  listLocalChannels: (slot = currentAccountSlot) =>
    invoke<LocalChannelRow[]>("list_local_channels", { slot }),
  addLocalChannel: (usernameOrLink: string, slot = currentAccountSlot, expectedPeerId: number | null = null) =>
    invoke<AddLocalChannelResult>("add_local_channel", { slot, usernameOrLink, expectedPeerId }),
  removeLocalChannel: (peerId: number, subscriptionId: string, slot = currentAccountSlot) =>
    invoke<boolean>("remove_local_channel", { slot, peerId, subscriptionId }),
  markLocalChannelRead: (peerId: number, subscriptionId: string, maxId: number, slot = currentAccountSlot) =>
    invoke<boolean>("mark_local_channel_read", { slot, peerId, subscriptionId, maxId }),
  refreshLocalChannels: (slot = currentAccountSlot) =>
    invoke<RefreshLocalChannelsResult>("refresh_local_channels", { slot }),
  channelStatus: (peerId: number, slot = currentAccountSlot) =>
    invoke<ChannelStatus>("channel_status", { slot, peerId }),
  joinChannel: (peerId: number, slot = currentAccountSlot) =>
    invoke<ChannelStatus>("join_channel", { slot, peerId }),
  userApproxActivity: (userId: number, slot = currentAccountSlot, actionableOnly = false) =>
    invoke<ApproxActivity | null>("user_approx_activity", { slot, userId, actionableOnly }),
  currentSessionDevice: (slot = currentAccountSlot) =>
    invoke<SessionDeviceInfo>("current_session_device", { slot }),
  groupMembers: (peerId: number, limit?: number, slot = currentAccountSlot, verifiedOnly = false) =>
    invoke<GroupMemberRow[]>("group_members", { slot, peerId, limit: limit ?? null, verifiedOnly }),
  messageDetailsExport: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<MessageDetailsExport | null>("message_details_export", { slot, peerId, messageId }),
  messageTechnicalDetails: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<MessageTechnicalDetails | null>("message_technical_details", { slot, peerId, messageId }),
  listLocalMessagePins: (peerId: number, slot = currentAccountSlot) =>
    invoke<LocalMessagePin[]>("list_local_message_pins", { slot, peerId }),
  setLocalMessagePin: (peerId: number, messageId: number, pinned: boolean, slot = currentAccountSlot) =>
    invoke<void>("set_local_message_pin", { slot, peerId, messageId, pinned }),
  clearLocalMessagePins: (peerId: number, slot = currentAccountSlot) =>
    invoke<void>("clear_local_message_pins", { slot, peerId }),
  readTextPreview: (peerId: number, messageId: number, slot = currentAccountSlot, background = false) =>
    invoke<TextFilePreview>("read_text_preview", { slot, peerId, messageId, background }),
  evictMessageMediaCache: (peerId: number, messageId: number, album: boolean, slot: string) =>
    invoke<{ messageIds: number[]; removedFiles: number; failedPaths: number }>(
      "evict_message_media_cache", { slot, peerId, messageId, album },
    ),
  showLocalNotification: (
    title: string,
    body: string,
    slot?: string | null,
    peerId?: number | null,
  ) =>
    invoke<void>("show_local_notification", {
      title,
      body,
      slot: slot ?? null,
      peerId: peerId ?? null,
    }),
  openCheckedExternalUrl: (url: string) =>
    invoke<void>("open_checked_external_url", { url }),
  scamRegistryImport: (rawJson: string) =>
    invoke<ScamRegistryStatus>("scam_registry_import", { rawJson }),
  scamRegistryLookup: (userId: string) =>
    invoke<ScamRegistryMatch | null>("scam_registry_lookup", { userId }),
  scamRegistryStatus: () =>
    invoke<ScamRegistryStatus>("scam_registry_status"),
  scamRegistryClear: () =>
    invoke<ScamRegistryStatus>("scam_registry_clear"),
  secretGet: (key: string) => invoke<string | null>("secret_get", { key }),
  secretSet: (key: string, value: string) => invoke<void>("secret_set", { key, value }),
  secretDelete: (key: string) => invoke<boolean>("secret_delete", { key }),
  secretWipeSlot: (slot: string) => invoke<number>("secret_wipe_slot", { slot }),
  appPasscodeStatus: () => invoke<AppPasscodeStatus>("app_passcode_status"),
  appPasscodeSet: (pin: string, autoLockMinutes: number, panicPin?: string | null) =>
    invoke<AppPasscodeStatus>("app_passcode_set", {
      pin,
      autoLockMinutes,
      panicPin: panicPin === undefined ? null : panicPin,
    }),
  appPasscodeMigrate: (params: {
    saltHex: string;
    pinHashHex: string;
    panicSaltHex: string | null;
    panicHashHex: string | null;
    autoLockMinutes: number;
  }) => invoke<AppPasscodeStatus>("app_passcode_migrate", params),
  appPasscodeSetAutolock: (minutes: number) =>
    invoke<AppPasscodeStatus>("app_passcode_set_autolock", { minutes }),
  appPasscodeClearPanic: () => invoke<AppPasscodeStatus>("app_passcode_clear_panic"),
  appPasscodeClear: () => invoke<AppPasscodeStatus>("app_passcode_clear"),
  appPasscodeLock: () => invoke<void>("app_passcode_lock"),
  appPasscodeVerify: (input: string) =>
    invoke<AppPasscodeVerifyResult>("app_passcode_verify", { input }),
  markVoiceRead: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<void>("mark_voice_read", { slot, peerId, messageId }),
  saveCloudDraft: (
    peerId: number,
    text: string,
    opts?: { slot?: string; topicId?: number | null; replyToId?: number | null; noWebpage?: boolean },
  ) =>
    invoke<void>("save_cloud_draft", {
      slot: opts?.slot ?? currentAccountSlot,
      peerId,
      topicId: opts?.topicId ?? null,
      text,
      replyToId: opts?.replyToId ?? null,
      noWebpage: opts?.noWebpage ?? false,
    }),
  getCloudDrafts: (slot = currentAccountSlot) =>
    invoke<CloudDraft[]>("get_cloud_drafts", { slot }),
  mediaStreamUrl: (peerId: number, messageId: number, slot = currentAccountSlot) =>
    invoke<string>("media_stream_url", { slot, peerId, messageId }),
  repeatAsCopy: (peerId: number, ids: number[], slot = currentAccountSlot, topicId?: number) =>
    invoke<ForwardResult>("repeat_as_copy", {
      slot,
      peerId,
      ids,
      ...(topicId === undefined ? {} : { topicId }),
    }),
  filterPresetPacks: () => invoke<FilterPresetPack[]>("filter_preset_packs"),
  filterMatchBatch: (presetIds: string[], customRules: string[], texts: string[]) =>
    invoke<FilterBatchResponse>("filter_match_batch", { presetIds, customRules, texts }),
  transcribeAudioBytes: (
    audioB64: string,
    mimeType: string,
    apiKey: string,
    model: string,
    language: string | null = null,
  ) =>
    invoke<string>("transcribe_audio_bytes", {
      audioB64,
      mimeType,
      apiKey,
      model,
      language,
    }),
  getSystemAccent: () => invoke<string | null>("get_system_accent"),
  getSystemLocale: () =>
    invoke<{ languages: string[]; source: "windows-ui" | "windows-locale" | "unavailable" }>(
      "get_system_locale",
    ),
  loadInstantView: (url: string, slot = currentAccountSlot) =>
    invoke<InstantViewArticle | null>("load_instant_view", { slot, url }),
  storiesList: (slot = currentAccountSlot) =>
    invoke<PeerStoryGroup[]>("stories_list", { slot }),
  storiesForPeer: (peerId: number, slot = currentAccountSlot) =>
    invoke<StoryRow[]>("stories_for_peer", { slot, peerId }),
  storyMedia: (peerId: number, storyId: number, slot = currentAccountSlot, mediaKey?: string | null, refresh = false) =>
    invoke<string | null>("story_media", { slot, peerId, storyId, mediaKey, ...(refresh ? { refresh } : {}) }),
  storiesMarkRead: (peerId: number, maxId: number, slot = currentAccountSlot) =>
    invoke<boolean>("stories_mark_read", { slot, peerId, maxId }),
  renderUsernameQr: (username: string, darkHex?: string, lightHex?: string) =>
    invoke<string>("render_username_qr", {
      username,
      darkHex: darkHex ?? null,
      lightHex: lightHex ?? null,
    }),
  channelRecommendations: (peerId: number | null = null, slot = currentAccountSlot) =>
    invoke<RecommendedChannel[]>("channel_recommendations", { slot, peerId }),
  roundWindowOpen: (scale?: number, session?: RoundWindowSession | null) =>
    invoke<void>("round_window_open", { scale: scale ?? null, session: session ?? null }),
  roundWindowUpdate: (scale?: number, session?: RoundWindowSession | null) =>
    invoke<void>("round_window_update", { scale: scale ?? null, session: session ?? null }),
  lookupWikiSummary: (query: string, lang?: string | null) =>
    invoke<WikiLookupResult>("lookup_wiki_summary", { query, lang: lang ?? null }),
  lookupGithubInfo: (target: string) =>
    invoke<GithubLookupResult>("lookup_github_info", { target }),
  roundWindowClose: (sessionId?: string | null) =>
    invoke<void>("round_window_close", { sessionId: sessionId ?? null }),
  roundWindowCommand: (command: RoundWindowCommand) =>
    invoke<void>("round_window_command", { command }),
  roundWindowSession: () =>
    invoke<RoundWindowSession | null>("round_window_session"),
  listLocalMediaFolders: (customFolders: string[]) =>
    invoke<LocalMediaFolder[]>("list_local_media_folders", { customFolders }),
  listLocalMedia: (folderPaths: string[], filter: "all" | "images" | "videos", limit?: number) =>
    invoke<LocalMediaItem[]>("list_local_media", { folderPaths, filter, limit }),
  readLocalMediaBytes: (path: string) =>
    invoke<ArrayBuffer>("read_local_media_bytes", { path }),
  localMediaThumb: async (path: string): Promise<string | null> => {
    const thumbPath = await invoke<string | null>("local_media_thumb", { path });
    return thumbPath ? convertFileSrc(thumbPath) : null;
  },
  pluginsList: () => invoke<PluginRegistrySnapshot>("plugins_list"),
  pluginsInstall: (input: PluginInstallInput) =>
    invoke<PluginRecord>("plugins_install", { input }),
  pluginsToggle: (id: string, enabled: boolean) =>
    invoke<PluginRecord>("plugins_toggle", { id, enabled }),
  pluginsSetPinned: (id: string, pinned: boolean) =>
    invoke<PluginRecord>("plugins_set_pinned", { id, pinned }),
  pluginsSetGrants: (id: string, grantedPermissions: string[]) =>
    invoke<PluginRecord>("plugins_set_grants", { id, grantedPermissions }),
  pluginsSetSetting: (id: string, key: string, value: unknown) =>
    invoke<PluginRecord>("plugins_set_setting", { id, key, value }),
  pluginsResetSettings: (id: string) =>
    invoke<PluginRecord>("plugins_reset_settings", { id }),
  pluginsRemove: (id: string) =>
    invoke<boolean>("plugins_remove", { id }),
  pluginsSetSafeMode: (safeMode: boolean) =>
    invoke<PluginRegistrySnapshot>("plugins_set_safe_mode", { safeMode }),
  pluginsRecordStrike: (id: string, reason: string) =>
    invoke<PluginRecord>("plugins_record_strike", { id, reason }),
  pluginsExportBackup: () => invoke<string>("plugins_export_backup"),
  pluginsImportBackup: (rawJson: string) =>
    invoke<PluginRegistrySnapshot>("plugins_import_backup", { rawJson }),
};

/**
 * "seconds,width,height" of a video file the WebView can open, or "" for
 * anything else. Telegram needs these to treat an upload as a video.
 */
export function videoInfo(file: File): Promise<string> {
  if (!file.type.startsWith("video/")) return Promise.resolve("");
  return new Promise((resolve) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(file);
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    // A format the WebView cannot read is simply sent as a file.
    const timer = setTimeout(() => finish(""), 5000);
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () =>
      finish(
        video.videoWidth > 0 && Number.isFinite(video.duration)
          ? `${Math.round(video.duration)},${video.videoWidth},${video.videoHeight}`
          : "",
      );
    video.onerror = () => finish("");
    video.src = url;
  });
}

function isUiError(value: unknown): value is UiError {
  return typeof value === "object" && value !== null && "code" in value && "message" in value;
}

/** Turns anything thrown by `invoke` into a message for the user. */
export function describeError(err: unknown): string {
  if (!isUiError(err)) return String(err);
  return formatUiError(err);
}

export function errorCode(err: unknown): string | null {
  return isUiError(err) ? err.code : null;
}



const KIND_LABELS: Record<string, string> = {
  photo: "Фото",
  sticker: "Стикер",
  document: "Файл",
  video: "Видео",
  gif: "GIF",
  round: "Видеосообщение",
  voice: "Голосовое сообщение",
  audio: "Аудио",
  contact: "Контакт",
  poll: "Опрос",
  location: "Геопозиция",
  dice: "Кубик",
  service: "Служебное сообщение",
  media: "Вложение",
  paid_media: "Платный контент",
  story: "История",
  giveaway: "Розыгрыш",
  giveaway_results: "Итоги розыгрыша",
  todo: "Список дел",
  game: "Игра",
  invoice: "Счёт",
  video_stream: "Трансляция",
  widget: "Виджет",
  unsupported: "Вложение",
};

/** Stand-in text for content that is not rendered yet; `null` for plain text. */
export function kindLabel(kind: string): string | null {
  return kind === "text" ? null : (KIND_LABELS[kind] ?? KIND_LABELS.media);
}

/** Dialog previews arrive as "[kind]" when the message has no text.
 * Only known Telegram media/service tokens are translated so literal user text
 * such as `[hello]` stays untouched. */
export function previewText(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "[text]") return "Сообщение";
  const match = /^\[(\w+)\]$/.exec(trimmed);
  if (match && Object.prototype.hasOwnProperty.call(KIND_LABELS, match[1])) {
    return sanitizeDisplayLabel(KIND_LABELS[match[1]]);
  }
  return sanitizeDisplayLabel(text);
}

// Two prebuilt formatters: `formatTime` picks one per call (no allocation).
// The choice reads a reactive flag, so a toggle re-renders every drawn time.
const timeFormatWithSeconds = new Intl.DateTimeFormat("ru", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const timeFormatWithoutSeconds = new Intl.DateTimeFormat("ru", {
  hour: "2-digit",
  minute: "2-digit",
});
const dayFormat = new Intl.DateTimeFormat("ru", { day: "numeric", month: "long", year: "numeric" });
const shortDayFormat = new Intl.DateTimeFormat("ru", { day: "2-digit", month: "2-digit", year: "2-digit" });

/** The showSeconds setting: seconds in message times, today's list times
 * and read receipts. */
export function setShowSeconds(on: boolean): void {
  setShowSecondsFlag(on);
}

const countFormat = new Intl.NumberFormat("ru");

/** Exact count with digit grouping — never compacted to «1,2 млн»
 * (the reference clients' disableNumberRounding behavior; project_alpha shows
 * precise subscriber/member/reaction counts everywhere). */
export function formatCount(n: number): string {
  return countFormat.format(n);
}

export function formatTime(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds)) return "";
  return (secondsShown() ? timeFormatWithSeconds : timeFormatWithoutSeconds).format(
    unixSeconds * 1000,
  );
}

export function formatDay(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds)) return "";
  return dayFormat.format(unixSeconds * 1000);
}

/** Short numeric calendar date for compact list metadata. */
export function formatShortDate(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || !unixSeconds) return "";
  return shortDayFormat.format(unixSeconds * 1000);
}

// `new Date + toDateString` per message pair per rebuild is the hot
// allocation in Chat's items derivation. Keyed by the timestamp itself:
// folding to a local day number is wrong across timezones/DST, and chats
// span few distinct days anyway, so hits dominate. Cleared once oversized.
const dayKeys = new Map<number, string>();

export function dayKey(unixSeconds: number): string {
  let key = dayKeys.get(unixSeconds);
  if (key === undefined) {
    key = new Date(unixSeconds * 1000).toDateString();
    if (dayKeys.size >= 5000) {
      let evict = 500;
      for (const k of dayKeys.keys()) {
        dayKeys.delete(k);
        if (--evict <= 0) break;
      }
    }
    dayKeys.set(unixSeconds, key);
  }
  return key;
}

// The dialog list formats every row on every rebuild, and "today" only
// changes at local midnight — so the current day's toDateString() is cached
// with the next midnight's timestamp and recomputed once the clock passes
// it (DST-safe: setHours rolls over in local time).
let todayString = "";
let todayStringUntil = 0;

function currentDayString(): string {
  const now = Date.now();
  if (now >= todayStringUntil) {
    const date = new Date(now);
    todayString = date.toDateString();
    todayStringUntil = date.setHours(24, 0, 0, 0);
  }
  return todayString;
}

/** Time for today, a short date otherwise: the dialog list convention. */
export function formatListDate(unixSeconds: number): string {
  if (!Number.isFinite(unixSeconds) || !unixSeconds) return "";
  return dayKey(unixSeconds) === currentDayString()
    ? formatTime(unixSeconds)
    : formatShortDate(unixSeconds);
}

/** Channels and supergroups number their messages per chat; elsewhere IDs are account-wide.
 * Mirror of the Rust single source of truth: store/chats.rs CHANNEL_ID_CEILING. */
export function hasOwnMessageIds(peerId: number): boolean {
  return peerId <= -1_000_000_000_000;
}

// Picture paths are resolved once per session; the files live on disk and the
// map only holds short URL strings. A small LRU prevents a long session from
// retaining every avatar and thumbnail forever.
const IMAGE_URL_LIMIT = 128;
const imageUrls = new Map<string, Promise<string>>();
const stickerUrlOwners = new WeakMap<Promise<string>, string>();

type InFlightFileEntry = {
  promise: Promise<string>;
  channelId: number | null;
  // A viewer without a progress callback still holds the download open.
  consumers: Map<symbol, ((bytes: number) => void) | undefined>;
};

/** Running transfers outlive thumbnail LRU churn. The entry itself identifies
 * a generation, so a late reply cannot affect a replacement with the same key. */
const inFlightFiles = new Map<string, InFlightFileEntry>();

function forgetFileFlight(key: string) {
  const entry = inFlightFiles.get(key);
  if (!entry) return;
  inFlightFiles.delete(key);
  // Detach stale callbacks. A pending export still owns its handle, and
  // the last viewer can still withdraw this exact channel on close.
  for (const consumer of entry.consumers.keys()) entry.consumers.set(consumer, undefined);
}

const mediaInvalidationListeners = new Set<(slot: string | null) => void>();

/** Subscribes to cache-invalidation broadcasts (`null` = all slots, string = one slot). */
export function subscribeMediaInvalidation(cb: (slot: string | null) => void): () => void {
  mediaInvalidationListeners.add(cb);
  return () => {
    mediaInvalidationListeners.delete(cb);
  };
}

const MAX_CONCURRENT_DECODES = 4;
let activeDecodes = 0;
const decodeWaiters = new Set<() => void>();

/**
 * Custom emoji and picker thumbnail files are already compact (<=128px) WebP/JPEG
 * assets. Re-encoding them through OffscreenCanvas + convertToBlob burns CPU and
 * stalls the shared decode queue for zero memory benefit.
 */
function isCompactNativeAsset(assetUrl: string): boolean {
  return /(?:^|[/\\]|%2f|%5c)(?:emoji|picker)(?:[/\\]|%2f|%5c)/i.test(assetUrl);
}

async function withDecodeSlot<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (activeDecodes >= MAX_CONCURRENT_DECODES) {
    // Transfer a busy slot directly to the oldest remaining request. A row
    // that disappears while queued can leave without waiting for a decoder.
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        decodeWaiters.delete(start);
        reject(signal?.reason);
      };
      const start = () => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      decodeWaiters.add(start);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  } else {
    activeDecodes += 1;
  }
  try {
    return await task();
  } finally {
    const next = decodeWaiters.values().next().value;
    if (next) {
      decodeWaiters.delete(next);
      next();
    } else {
      activeDecodes -= 1;
    }
  }
}

// Avatar blobs are shared: every mounted Avatar with the same (assetUrl,
// targetW) holds one reference to a single decoded blob. A plain LRU is not
// enough here — evicting a blob an <img> still shows blanked the avatar in the
// chat header whenever a DialogList row unmounted — so entries with live
// references are never evicted.
const AVATAR_CACHE_LIMIT = 128;
const IDLE_AVATAR_BYTES_LIMIT = 8 * 1024 * 1024;
let idleAvatarBytes = 0;

type AvatarCacheEntry = {
  /** Compressed bytes owned by the object URL. Asset URLs cost no blob storage. */
  bytes: number;
  /** Resolved object/asset URL; null while the downscale is in flight. */
  url: string | null;
  promise: Promise<string>;
  /** Mounted Avatars (and the acquire that has not returned yet). */
  refs: number;
  slot: string | null;
  controller: AbortController | null;
};

const avatarCache = new Map<string, AvatarCacheEntry>();

function revokeBlobUrl(url: string | null): void {
  if (url !== null && url.startsWith("blob:")) URL.revokeObjectURL(url);
}

function unlinkAvatar(key: string, entry: AvatarCacheEntry): void {
  avatarCache.delete(key);
  if (entry.refs === 0) idleAvatarBytes -= entry.bytes;
}

/** Visit the LRU only under pressure. Mounted images never count as idle. */
function trimIdleAvatars(maxEntries: number): void {
  for (const [key, entry] of avatarCache) {
    if (entry.refs > 0 || (!entry.bytes && avatarCache.size <= maxEntries)) continue;
    unlinkAvatar(key, entry);
    revokeBlobUrl(entry.url);
    if (avatarCache.size <= maxEntries && idleAvatarBytes <= IDLE_AVATAR_BYTES_LIMIT) break;
  }
}

/** Evicts all unreferenced (`refs === 0`) cached avatars and picker thumb URLs. */
export function evictUnreferencedAvatars(): number {
  let evicted = 0;
  for (const [key, entry] of avatarCache) {
    if (entry.refs > 0) continue;
    unlinkAvatar(key, entry);
    revokeBlobUrl(entry.url);
    evicted += 1;
  }
  pickerThumbUrls.clear();
  while (imageUrls.size > 32) {
    const oldest = imageUrls.keys().next().value;
    if (oldest === undefined) break;
    imageUrls.delete(oldest);
  }
  return evicted;
}

function forgetSizedImages(slot?: string) {
  for (const [key, entry] of avatarCache) {
    if (slot !== undefined && entry.slot !== slot) continue;
    unlinkAvatar(key, entry);
    entry.controller?.abort();
    revokeBlobUrl(entry.url);
    entry.url = null;
  }
}

/** Forgets fetched picture URLs, after the cache on disk was cleared (all slots or one slot). */
export function forgetMediaUrls(slot?: string) {
  forgetSizedImages(slot);
  const prefix = slot === undefined ? null : `${slot}:`;
  for (const cache of [imageUrls, pickerThumbUrls]) {
    if (prefix === null) {
      cache.clear();
      continue;
    }
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }
  for (const key of inFlightFiles.keys()) {
    if (prefix === null || key.startsWith(prefix)) forgetFileFlight(key);
  }
  for (const cb of [...mediaInvalidationListeners]) {
    try {
      cb(slot ?? null);
    } catch {
      // Listener failures must not break cache invalidation.
    }
  }
}

/** Invalidates every URL, sized blob cache entry, and progress generation for one message. */
export function invalidateMessageMedia(peerId: number, messageId: number, slot = currentAccountSlot) {
  invalidateCachedMessageUrls(peerId, messageId, slot, true);
}

/** Clears disposable cache aliases while keeping the preserved attachment URL. */
export function invalidateEvictedMessageMedia(peerId: number, messageId: number, slot: string) {
  invalidateCachedMessageUrls(peerId, messageId, slot, false);
}

function invalidateCachedMessageUrls(peerId: number, messageId: number, slot: string, preserved: boolean) {
  const keys = (preserved ? ["m", "d", "f"] : ["m", "f"])
    .map((kind) => `${slot}:${kind}:${peerId}:${messageId}`);
  const owner = `${slot}:${peerId}:${messageId}`;
  for (const [key, pending] of imageUrls) {
    if (stickerUrlOwners.get(pending) === owner) keys.push(key);
  }
  for (const key of keys) {
    const existing = imageUrls.get(key);
    imageUrls.delete(key);
    if (existing) {
      void existing.then(
        (assetUrl) => invalidateSizedAsset(slot, assetUrl),
        () => {},
      );
    }
  }
  const baseFlightKey = `${slot}:f:${peerId}:${messageId}`;
  forgetFileFlight(baseFlightKey);
  forgetFileFlight(`${baseFlightKey}:auto`);
}

/** Invalidates a single avatar URL and any cached sized blob for it (used for controlled img retry). */
export function invalidateAvatar(
  peerId: number,
  photoId: string,
  slot = currentAccountSlot,
  assetUrl?: string,
) {
  imageUrls.delete(`${slot}:a:${peerId}:${photoId}`);
  if (assetUrl) invalidateSizedAsset(slot, assetUrl);
}

function invalidateSizedAsset(slot: string, assetUrl: string) {
  const prefix = `${slot}|${assetUrl}|`;
  for (const [key, entry] of avatarCache) {
    if (!key.startsWith(prefix)) continue;
    unlinkAvatar(key, entry);
    entry.controller?.abort();
    if (entry.refs === 0) revokeBlobUrl(entry.url);
  }
}

/** Decodes an image at its drawn size instead of the natural (≤800px) size,
 * so WebView2's decoded bitmap stays small (a 160px avatar drawn at 42px costs
 * ~7KB, not ~100KB). Returns the asset URL unchanged when it is already at or
 * below the drawn size, or when createImageBitmap is unavailable. The caller
 * revokes the result on cleanup only when it is a `blob:` object URL. */
export async function sizedImageUrl(
  assetUrl: string,
  widthPx: number,
  signal?: AbortSignal,
  onEncoded?: (bytes: number) => void,
): Promise<string> {
  if (signal?.aborted || typeof createImageBitmap !== "function" || widthPx <= 0) return assetUrl;
  try {
    return await withDecodeSlot(async () => {
      if (signal?.aborted) return assetUrl;
      const response = await (signal ? fetch(assetUrl, { signal }) : fetch(assetUrl));
      const blob = await response.blob();
      if (signal?.aborted) return assetUrl;
      const bitmap = await createImageBitmap(blob);
      let drawn = false;
      let canvas: HTMLCanvasElement | OffscreenCanvas | undefined;
      try {
        // Do not upscale or re-encode sources that already fit the requested size
        // or are already compact thumbnails (<=160px on both axes).
        if (
          signal?.aborted ||
          widthPx >= bitmap.width ||
          (bitmap.width <= 160 && bitmap.height <= 160)
        ) {
          return assetUrl;
        }
        const w = Math.max(1, Math.round(widthPx));
        const h = Math.max(1, Math.round((bitmap.height * widthPx) / bitmap.width));
        if (typeof OffscreenCanvas === "function") canvas = new OffscreenCanvas(w, h);
        let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined =
          canvas?.getContext("2d");
        if (!ctx) {
          canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          ctx = canvas.getContext("2d");
        }
        if (!canvas || !ctx) return assetUrl;
        ctx.drawImage(bitmap, 0, 0, w, h);
        bitmap.close();
        drawn = true;
        const target = canvas;
        const encode = (type: string) => "convertToBlob" in target
          ? target.convertToBlob({ type, quality: 0.85 }).catch(() => null)
          : new Promise<Blob | null>((resolve) => target.toBlob(resolve, type, 0.85));
        // Keep transparency, including on engines without a WebP encoder.
        const mime = blob.type === "image/webp" || blob.type === "image/png" ? blob.type : "image/jpeg";
        let out = await encode(mime);
        if (!signal?.aborted && mime === "image/webp" && (!out?.size || out.type !== mime)) {
          out = await encode("image/png");
        }
        if (signal?.aborted || !out?.size) return assetUrl;
        const url = URL.createObjectURL(out);
        onEncoded?.(out.size);
        return url;
      } finally {
        if (!drawn) bitmap.close();
        if (canvas) canvas.width = canvas.height = 0;
      }
    }, signal);
  } catch {
    return assetUrl;
  }
}

export type SizedAvatar = {
  /** The shared, already downscaled URL. */
  url: string;
  /** Drops this holder's reference; idempotent. */
  release: () => void;
};

/** Share one resize across holders. The last departing holder cancels pending
 * work. Completed blobs remain in the LRU until pressure or invalidation. */
export async function acquireSizedAvatar(
  assetUrl: string,
  targetW: number,
  slot?: string,
  signal?: AbortSignal,
): Promise<SizedAvatar> {
  if (signal?.aborted || isCompactNativeAsset(assetUrl)) {
    return { url: assetUrl, release() {} };
  }
  const key = `${slot ?? ""}|${assetUrl}|${Math.round(targetW)}`;
  let entry = avatarCache.get(key);
  if (entry) {
    unlinkAvatar(key, entry); // Move to the end and stop charging idle bytes.
  } else {
    // Above the limit all entries are pinned, so there's no need to search.
    if (avatarCache.size === AVATAR_CACHE_LIMIT) trimIdleAvatars(AVATAR_CACHE_LIMIT - 1);
    const controller = new AbortController();
    const created: AvatarCacheEntry = {
      bytes: 0,
      refs: 0,
      slot: slot || null,
      url: null,
      controller,
      promise: sizedImageUrl(assetUrl, targetW, controller.signal, (bytes) => {
        created.bytes = bytes;
      }).then((url) => {
        created.controller = null;
        // An invalidation or a new acquire can replace the entry mid-decode.
        if (avatarCache.get(key) !== created) {
          revokeBlobUrl(url);
          return assetUrl;
        }
        created.url = url;
        return url;
      }),
    };
    entry = created;
  }
  avatarCache.set(key, entry);
  entry.refs += 1;
  const held = entry;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (--held.refs > 0) return;
    if (avatarCache.get(key) !== held) {
      revokeBlobUrl(held.url);
    } else if (held.controller || avatarCache.size > AVATAR_CACHE_LIMIT || held.bytes > IDLE_AVATAR_BYTES_LIMIT) {
      // Never charged to the idle budget. A giant image only evicts itself.
      avatarCache.delete(key);
      held.controller?.abort();
      revokeBlobUrl(held.url);
    } else {
      idleAvatarBytes += held.bytes;
      if (idleAvatarBytes > IDLE_AVATAR_BYTES_LIMIT) trimIdleAvatars(AVATAR_CACHE_LIMIT);
    }
  };
  signal?.addEventListener("abort", release, { once: true });
  const url = await held.promise;
  signal?.removeEventListener("abort", release);
  return { url: !released && avatarCache.get(key) === held ? url : assetUrl, release };
}

export const acquireSharedSizedImage = acquireSizedAvatar;

/**
 * Stable content key for sticker deduplication so identical stickers across
 * a chat share one cached image/file URL and one decoded sized PNG blob.
 */
export function stickerContentKey(m: Message, slot: string | number = currentAccountSlot): string | null {
  if (!m.kind.toLowerCase().includes("sticker")) return null;
  // Require a known positive fileSize so distinct stickers sharing a generic
  // file name and 512x512 dimensions never collide in the shared cache.
  if (m.fileSize <= 0) return null;
  return `${String(slot)}:stk:${m.kind}:${m.fileName}:${m.fileSize}:${m.imageW}x${m.imageH}:${m.duration}`;
}

export function stickerImageUrl(
  peerId: number,
  messageId: number,
  key: string,
  slot: string | number = currentAccountSlot,
): Promise<string> {
  return cachedUrl(key, () =>
    invoke<string>("message_image", { slot: String(slot), peerId, messageId }),
    `${slot}:${peerId}:${messageId}`,
  );
}

export function stickerFileUrl(
  peerId: number,
  messageId: number,
  key: string,
  slot: string | number = currentAccountSlot,
): Promise<string> {
  return cachedUrl(`${key}:file`, () => {
    const onProgress = new Channel<number>();
    onProgress.onmessage = () => {};
    return invoke<string>("message_file", { slot: String(slot), peerId, messageId, onProgress }).finally(() => {
      onProgress.onmessage = () => {};
    });
  }, `${slot}:${peerId}:${messageId}`);
}

function setCachedImageUrl(key: string, pending: Promise<string>): void {
  imageUrls.set(key, pending);
  while (imageUrls.size > IMAGE_URL_LIMIT) {
    const oldest = imageUrls.keys().next().value;
    if (oldest === undefined) break;
    imageUrls.delete(oldest);
  }
}

function cachedUrl(key: string, load: () => Promise<string>, stickerOwner?: string): Promise<string> {
  const cached = imageUrls.get(key);
  if (cached) {
    imageUrls.delete(key);
    imageUrls.set(key, cached);
    return cached;
  }
  const pending = load().then(convertFileSrc);
  if (stickerOwner) stickerUrlOwners.set(pending, stickerOwner);
  // A failed download may succeed later, but an old failure must not evict a
  // replacement installed by forgetMediaUrls() or an explicit invalidation.
  pending.catch(() => {
    if (imageUrls.get(key) === pending) imageUrls.delete(key);
  });
  setCachedImageUrl(key, pending);
  return pending;
}

export function avatarUrl(peerId: number, photoId: string, slot = currentAccountSlot): Promise<string> {
  return cachedUrl(`${slot}:a:${peerId}:${photoId}`, () =>
    invoke<string>("avatar", { slot, peerId, photoId }),
  );
}

/** The picture of a custom emoji (premium reactions), by its document ID. */
export function customEmojiUrl(id: string, slot = currentAccountSlot): Promise<string> {
  return cachedUrl(`${slot}:e:${id}`, () => invoke<string>("custom_emoji", { slot, id }));
}

export function messageImageUrl(peerId: number, messageId: number, slot = currentAccountSlot): Promise<string> {
  return cachedUrl(`${slot}:m:${peerId}:${messageId}`, () =>
    invoke<string>("message_image", { slot, peerId, messageId }),
  );
}

let thumbPreloadId = 0;
/** Only completed speculative downloads enter the shared URL cache. */
export async function preloadMessageImageUrl(peerId: number, messageId: number, signal: AbortSignal, slot: string): Promise<string> {
  const key = `${slot}:m:${peerId}:${messageId}`;
  if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
  const cached = imageUrls.get(key);
  if (cached) return cached;
  const requestId = `${Date.now().toString(36)}-${(++thumbPreloadId).toString(36)}`;
  const cancel = () => { void invoke<void>("cancel_thumb_preload", { slot, requestId }).catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const path = await invoke<string>("preload_message_thumb", { slot, peerId, messageId, requestId });
    if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
    const url = convertFileSrc(path);
    setCachedImageUrl(key, Promise.resolve(url));
    return url;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** The preserved attachment of a deleted message; never downloads from Telegram. */
export function deletedMediaUrl(peerId: number, messageId: number, slot = currentAccountSlot): Promise<string> {
  return cachedUrl(`${slot}:d:${peerId}:${messageId}`, () =>
    invoke<string>("deleted_media_path", { slot, peerId, messageId }),
  );
}

/**
 * Acquires a shared full-file download handle. Multiple concurrent viewers of
 * the same file share one backend download; `release()` detaches this
 * consumer's progress callback and only cancels the backend download when the
 * last active consumer releases while the transfer is still in flight.
 */
export function acquireMessageFileUrl(
  peerId: number,
  messageId: number,
  onprogress?: (bytes: number) => void,
  slot = currentAccountSlot,
  auto = false,
): { promise: Promise<string>; release: () => void } {
  const key = `${slot}:f:${peerId}:${messageId}`;
  const cached = imageUrls.get(key);
  if (cached) {
    imageUrls.delete(key);
    imageUrls.set(key, cached);
    return { promise: cached, release: () => {} };
  }

  const flightKey = auto ? `${key}:auto` : key;
  let entry = inFlightFiles.get(flightKey);
  if (!entry) {
    const consumers: InFlightFileEntry["consumers"] = new Map();
    const onProgress = new Channel<number>();
    onProgress.onmessage = (bytes) => consumers.forEach((listener) => listener?.(bytes));
    const promise = invoke<string>(
      "message_file",
      auto ? { slot, peerId, messageId, auto: true, onProgress } : { slot, peerId, messageId, onProgress },
    ).then((path) => {
      const url = convertFileSrc(path);
      // A viewer can release and reopen the file in the next microtask.
      finish(true);
      return url;
    });
    const created: InFlightFileEntry = { promise, consumers, channelId: onProgress.id };
    inFlightFiles.set(flightKey, created);
    entry = created;

    // Detach even when all viewers have already left. Only the active
    // generation may populate the URL cache or remove the running transfer.
    const finish = (success: boolean) => {
      onProgress.onmessage = () => {};
      created.channelId = null;
      consumers.clear();
      if (inFlightFiles.get(flightKey) !== created) return;
      inFlightFiles.delete(flightKey);
      if (success) setCachedImageUrl(key, promise);
    };
    promise.catch(() => finish(false));
  }

  const consumer = Symbol();
  const held = entry;
  held.consumers.set(consumer, onprogress);
  const release = () => {
    if (!held.consumers.delete(consumer) || held.consumers.size > 0) return;
    if (inFlightFiles.get(flightKey) === held) inFlightFiles.delete(flightKey);
    // Manual and automatic calls share the transfer, but each has its own
    // policy check and interest. Never withdraw a newer or an internal call.
    void cancelFileViewer(held, slot, peerId, messageId);
  };
  return { promise: held.promise, release };
}

async function cancelFileViewer(entry: InFlightFileEntry, slot: string, peerId: number, messageId: number) {
  const id = entry.channelId;
  if (id === null) return;
  try {
    const found = await api.cancelDownload(peerId, messageId, slot, id);
    // Tauri may run a fast close before it starts the download command.
    // Retry a miss once, only for this still-pending channel.
    if (found !== false || entry.channelId === null) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (entry.channelId !== null) await api.cancelDownload(peerId, messageId, slot, id);
  } catch {
    // Best effort when the window or account is already closing.
  }
}

/**
 * The full video, audio or original photo; downloaded on first request.
 * `onprogress` gets the bytes received so far while it downloads.
 */
export async function messageFileUrl(
  peerId: number,
  messageId: number,
  onprogress?: (bytes: number) => void,
  slot = currentAccountSlot,
  auto = false,
): Promise<string> {
  const flight = acquireMessageFileUrl(peerId, messageId, onprogress, slot, auto);
  try {
    return await flight.promise;
  } finally {
    flight.release();
  }
}

/** "0:42", "12:05", "1:02:33". */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 Б";
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

/** Mirrors `BirthdayEntry` in src-tauri/src/chats.rs. */
export type BirthdayEntry = {
  peerId: number;
  name: string;
  photoId: string | null;
  day: number;
  month: number;
  year: number | null;
};

/** Mirrors `CleanerProgress` in src-tauri/src/cleaner.rs. */
export type CleanerProgress = {
  peerId: number;
  scanned: number;
  deleted: number;
  total: number;
  done: boolean;
  cancelled: boolean;
  error: string | null;
};

export function setDeviceFingerprint(
  deviceModel: string,
  systemVersion: string,
  appVersion: string,
): Promise<AppSettings> {
  return invoke<AppSettings>("set_device_fingerprint", {
    deviceModel,
    systemVersion,
    appVersion,
  });
}

export function upcomingBirthdays(slot = currentAccountSlot): Promise<BirthdayEntry[]> {
  return invoke<BirthdayEntry[]>("upcoming_birthdays", { slot });
}

export function transcribeMedia(
  peerId: number,
  messageId: number,
  apiKey: string,
  model: string,
  language: string | null = null,
  slot = currentAccountSlot,
): Promise<string> {
  return invoke<string>("transcribe_media", {
    slot,
    peerId,
    messageId,
    apiKey,
    model,
    language,
  });
}

export function cleanerCountOwn(peerId: number, slot = currentAccountSlot): Promise<number> {
  return invoke<number>("cleaner_count_own", { slot, peerId });
}

export function cleanerPurgeOwn(
  peerId: number,
  revoke: boolean,
  onProgressHandler: (progress: CleanerProgress) => void,
  slot = currentAccountSlot,
): Promise<void> {
  const onProgress = new Channel<CleanerProgress>();
  let finished = false;
  onProgress.onmessage = (update) => {
    if (finished) return;
    if (update.done) finished = true;
    onProgressHandler(update);
  };
  return invoke<CleanerProgress>("cleaner_purge_own", { slot, peerId, revoke, onProgress }).then((result) => {
    if (result && !finished) {
      finished = true;
      onProgressHandler(result);
    }
  });
}

export function cleanerCancel(expectedSlot?: string): Promise<void> {
  return invoke<void>("cleaner_cancel", expectedSlot !== undefined ? { slot: expectedSlot } : {});
}

export function setRecordingAudioMute(muted: boolean): Promise<void> {
  return invoke<void>("set_recording_audio_mute", { muted });
}

export type ShellActionEvent =
  | { kind: "open_saved" }
  | { kind: "switch_account"; slot: string }
  | { kind: "open_peer"; slot: string; peerId: number; topicId?: number | null }
  | { kind: "toggle_ghost" }
  | { kind: "toggle_streamer" };

export function syncTrayMenu(
  accounts: Array<{ slot: string; name: string; unread: number }>,
  activeSlot: string,
  ghostMode: boolean,
  streamerMode: boolean,
): Promise<void> {
  return publishTrayMenu(() => activeSlot === currentAccountSlot
    ? invoke<void>("sync_tray_menu", { accounts, activeSlot, ghostMode, streamerMode })
    : Promise.resolve());
}

/** Module-level FIFO queue, drain lock & listener surviving Main.svelte remounts across account switches. */
export const pendingShellActionsQueue: ShellActionEvent[] = [];
const shellActionQueueListeners = new Set<() => void>();
let shellActionDrainOwner = false;

function notifyShellActionQueue(): void {
  for (const fn of shellActionQueueListeners) fn();
}

export function enqueueShellActions(items: readonly ShellActionEvent[] | null | undefined): void {
  if (!Array.isArray(items) || items.length === 0) return;
  pendingShellActionsQueue.push(...items);
  if (pendingShellActionsQueue.length > 128) {
    pendingShellActionsQueue.splice(0, pendingShellActionsQueue.length - 128);
  }
  notifyShellActionQueue();
}

export function requeueShellActionFront(action: ShellActionEvent): void {
  pendingShellActionsQueue.unshift(action);
  if (pendingShellActionsQueue.length > 128) pendingShellActionsQueue.splice(128);
}

export function tryAcquireShellActionDrain(): boolean {
  if (shellActionDrainOwner) return false;
  shellActionDrainOwner = true;
  return true;
}

export function releaseShellActionDrain(): void {
  shellActionDrainOwner = false;
  if (pendingShellActionsQueue.length > 0) {
    notifyShellActionQueue();
  }
}

export function subscribeShellActionQueue(listener: () => void): () => void {
  shellActionQueueListeners.add(listener);
  return () => {
    shellActionQueueListeners.delete(listener);
  };
}

// Taking removes the entire Rust queue. Keep just one read in flight even
// across account remounts, or a later reply may overtake an earlier batch.
let shellReadActive = false;
let shellReadRequested = false;
export async function drainPendingShellActions(): Promise<void> {
  shellReadRequested = true;
  if (shellReadActive) return;
  shellReadActive = true;
  try {
    let retry = true;
    while (shellReadRequested) {
      shellReadRequested = false;
      let items: ShellActionEvent[];
      try {
        items = await takePendingShellAction();
        retry = true;
      } catch {
        if (retry) shellReadRequested = true;
        retry = false;
        continue;
      }
      enqueueShellActions(items);
    }
  } finally {
    shellReadActive = false;
  }
}

export function takePendingShellAction(): Promise<ShellActionEvent[]> {
  return invoke<ShellActionEvent[]>("take_pending_shell_action");
}
