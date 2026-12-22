// Controllable stand-in for `@tauri-apps/api/core` used by DOM tests.
//
// Commands are recorded with their per-command call index, and any command
// can be answered by a "deferred" promise the test resolves or rejects when
// it wants to. Everything else falls back to small happy-path defaults so a
// mounted component can finish its initial load without a backend.
import type { AppSettings, Message } from "../ipc";
import { parsePluginManifest } from "../plugins/scanner";

export type InvokeCall = {
  command: string;
  /** Raw invoke arguments: [payload?, options?]. */
  args: unknown[];
  /** Zero-based index among all calls of this command. */
  index: number;
};

export type DeferredInvoke<T = unknown> = {
  command: string;
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  readonly settled: boolean;
};

type Route = {
  command: string;
  /** Absolute per-command index, or null for "the next matching call". */
  callIndex: number | null;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  settled: boolean;
};

type Resolver = (args: unknown[]) => unknown;

let calls: InvokeCall[] = [];
let routes: Route[] = [];
let perCommand = new Map<string, number>();
let defaults = new Map<string, Resolver>();

/** Mirrors `AppSettings` with privacy switches off, display features on. */
export const DEFAULT_SETTINGS: AppSettings = {
  aiComposeEnabled: false,
  ghostRead: false,
  ghostTyping: false,
  ghostOnline: false,
  markReadAfterSend: false,
  accountPrivacy: {},
  saveDeleted: false,
  saveTtl: false,
  cacheRemovedChats: false,
  stripTrackingOnOpen: false,
  stripTrackingOnPaste: false,
  dateOfForwardedMsg: true,
  showResultsBeforeVoting: true,
  unlimitedPins: false,
  showSeconds: false,
  hideBlockedMessages: false,
  hideBlockedReplies: false,
  lazyAccounts: false,
  autoMuteNewChats: false,
  shredBeforeDelete: false,
  proxyUrl: "",
  deviceModel: "",
  systemVersion: "",
  appVersion: "",
  downloadBoost: 0,
  captureProtection: 0,
  blockDangerousAutoDownload: true,
  blockArchiveAutoDownload: false,
  tgWsProxyEnabled: false,
  tgWsProxyDcMap: "",
  proxies: [],
  proxySubscriptions: [],
  activeProxyId: null,
  proxyEnabled: false,
  mediaRouteMode: "same",
  mediaProxyId: null,
  proxyRotationEnabled: false,
  proxyRotationTimeoutSec: 10,
  bypassProxyOnVpn: false,
  ipStrategy: 0,
  dohProvider: 0,
  customDohUrl: "",
  translationProvider: "google",
  translationTargetLang: "ru",
  translationKeepMarkdown: true,
  translationDeeplKey: "",
  hasTranslationDeeplKey: false,
  llmProvider: "openai",
  llmBaseUrl: "",
  llmModel: "",
  llmApiKeys: "",
  hasLlmApiKeys: false,
  llmSystemPrompt: "",
  llmTemperatureTenths: 3,
  autoTranslateChats: [],
  autoTranslateChatsBySlot: {},
  spoilerChatsBySlot: {},
  disableLinkPreviews: false,
  askBeforeSendingSticker: false,
  askBeforeSendingGif: false,
  voiceNoiseSuppression: true,
  voiceEchoCancellation: true,
  voiceAutoGain: true,
  voiceBitrateKbps: 32,
  streamerMode: false,
  ghostReadOnReply: false,
  ghostReadOnReact: false,
  ghostReadOnVoice: false,
  ghostStories: false,
};

export function resetTauriMock(): void {
  calls = [];
  routes = [];
  perCommand = new Map();
  let mockSafeMode = false;
  const mockPlugins = new Map<string, Record<string, unknown>>();
  const fallbacks: [string, Resolver][] = [
    ["get_settings", () => ({ ...DEFAULT_SETTINGS })],
    ["set_download_boost", (args: unknown[]) => {
      const level = Math.max(0, Math.min(2, Math.trunc(Number((args[0] as { level?: number })?.level ?? 0))));
      return { ...DEFAULT_SETTINGS, downloadBoost: level };
    }],
    ["set_capture_protection", (args: unknown[]) => {
      const mode = Math.max(0, Math.min(2, Math.trunc(Number((args[0] as { mode?: number })?.mode ?? 0))));
      return { ...DEFAULT_SETTINGS, captureProtection: mode };
    }],
    ["allowed_reactions", () => null],
    ["search_people", () => []],
    ["chat_receipts", () => []],
    ["shared_media", () => []],
    ["cached_history", () => []],
    ["history", () => []],
    ["quote_previews", () => []],
    ["mark_read", () => undefined],
    ["read_text_preview", () => ({ text: "", truncated: false, totalBytes: 0, ext: "txt" })],
    ["net_status", () => ({
      effectiveRoute: "direct",
      mediaRoute: "same",
      vpnActive: false,
      vpnBypassed: false,
      bridgePort: null,
      activeProxyId: null,
      tgWsProxyEnabled: false,
      stallEvents: 0,
      wsStats: { activeTunnels: 0, wsConnections: 0, tcpFallbacks: 0, bytesUp: 0, bytesDown: 0, lastDc: 0, lastError: "" },
    })],
    ["net_logs_list", () => []],
    ["net_logs_clear", () => undefined],
    ["security_status", () => ({
      hasPin: false,
      hasPanicPin: false,
      revealed: false,
      hiddenSlots: [],
      safeSlot: null,
      autoHideTimeoutSec: 120,
      hideNotifications: true,
      hideSettingsWhenMasked: true,
    })],
    ["security_lock_hidden", () => ({
      hasPin: false,
      hasPanicPin: false,
      revealed: false,
      hiddenSlots: [],
      safeSlot: null,
      autoHideTimeoutSec: 120,
      hideNotifications: true,
      hideSettingsWhenMasked: true,
    })],
    ["toggle_spoiler_chat", () => ({ ...DEFAULT_SETTINGS })],
    ["translate_message", () => ({ text: "", entities: [], provider: "google", targetLang: "ru", fromCache: false })],
    ["translate_poll", () => ({ question: "", answers: [], solution: "", provider: "google", targetLang: "ru" })],
    ["set_translation_settings", () => ({ ...DEFAULT_SETTINGS })],
    ["toggle_chat_auto_translate", () => ({ ...DEFAULT_SETTINGS })],
    ["clear_translations_cache", () => 0],
    ["set_voice_bitrate", () => ({ ...DEFAULT_SETTINGS })],
    ["ban_member", () => undefined],
    ["restrict_member", () => undefined],
    ["kick_member", () => undefined],
    ["delete_user_messages", () => undefined],
    ["show_local_notification", () => undefined],
    ["sync_custom_notifications", () => undefined],
    ["notify_popup_bootstrap", () => ({ items: [] })],
    ["notify_popup_resize", () => undefined],
    ["notify_popup_focus_reply", () => undefined],
    ["notify_popup_action", () => undefined],
    ["notify_popup_preview", () => undefined],
    ["subscribe", () => undefined],
    ["set_typing", () => undefined],
    ["react", () => undefined],
    ["burn_ephemeral", () => null],
    ["message_image", () => ""],
    ["deleted_media_path", () => ""],
    ["message_file", () => ""],
    ["send_message", (args: unknown[]) => sentMessageFrom(args)],
    ["outgoing_queue", () => []],
    ["outgoing_staging_generation", () => "0"],
    ["staging_generation", () => 0],
    ["submit_outgoing", (args: unknown[]) => {
      const payload = (args[0] ?? {}) as { peerId?: number; replyTo?: number; submission?: { body?: string; caption?: string; markdown?: string } };
      const text = payload.submission?.body ?? payload.submission?.caption ?? payload.submission?.markdown ?? "";
      return { queued: false, messages: [sentMessageFrom([{ ...payload, text }])] };
    }],
    ["stage_file", (args: unknown[]) => {
      const options = (args[1] ?? {}) as { headers?: Record<string, string> };
      return Number(options.headers?.["x-generation"] ?? 0);
    }],
    ["bot_callback_answer", () => ({ message: null, alert: false, url: null })],
    ["channel_feed", () => []],
    ["send_poll", (args: unknown[]) => {
      const p = (args[0] ?? {}) as { peerId?: number; question?: string };
      return {
        id: 777,
        peerId: p.peerId ?? 7,
        senderId: 1,
        senderName: "Me",
        date: 1_700_000_000,
        text: p.question ?? "",
        kind: "poll",
        outgoing: true,
        edited: false,
        imageW: 0,
        imageH: 0,
        fileName: "",
        fileSize: 0,
        playable: false,
        groupedId: null,
        reactions: [],
        duration: 0,
        entities: [],
        web: null,
        replyToId: null,
        deleted: false,
        deletedAt: null,
        mediaPath: null,
        ephemeral: false,
        stripped: null,
        fwdName: "",
        fwdDate: 0,
        poll: null,
      };
    }],
    ["message_details_export", () => null],
    ["message_technical_details", () => null],
    ["list_local_message_pins", () => []],
    ["set_local_message_pin", () => undefined],
    ["clear_local_message_pins", () => undefined],
    ["open_checked_external_url", () => undefined],
    ["scam_registry_import", () => ({ entryCount: 0, updatedAt: null })],
    ["scam_registry_lookup", () => null],
    ["scam_registry_status", () => ({ entryCount: 0, updatedAt: null })],
    ["scam_registry_clear", () => ({ entryCount: 0, updatedAt: null })],
    ["round_window_open", () => undefined],
    ["round_window_update", () => undefined],
    ["round_window_close", () => undefined],
    ["round_window_command", () => undefined],
    ["accounts_list", () => []],
    ["accounts_adding", () => false],
    ["accounts_cancel_add", () => ({ stage: "needQr", token: "<svg></svg>", expires: 0 })],
    ["save_folder", () => []],
    ["delete_folder", () => []],
    ["reorder_folders", () => []],
    ["plugins_list", () => ({ safeMode: mockSafeMode, plugins: Array.from(mockPlugins.values()) })],
    ["plugins_install", (args: unknown[]) => {
      const input = ((args[0] as { input?: Record<string, unknown> })?.input ?? {}) as Record<string, unknown>;
      const id = String(input.id ?? "");
      const existing = mockPlugins.get(id);
      const source = String(input.source ?? "");
      const rec = {
        id,
        name: String(input.name ?? id),
        version: String(input.version ?? "1.0.0"),
        author: String(input.author ?? "Unknown"),
        description: String(input.description ?? ""),
        enabled: Boolean(input.enabled),
        pinned: Boolean(existing?.pinned ?? false),
        builtin: Boolean(input.builtin),
        permissions: parsePluginManifest(source).permissions,
        // The production backend never trusts caller-supplied grants during
        // installation; a separate plugins_set_grants call records consent.
        grantedPermissions: [],
        settings: existing?.settings && typeof existing.settings === "object" ? { ...(existing.settings as Record<string, unknown>) } : {},
        crashStrikes: 0,
        lastError: null,
        installedAt: Number(existing?.installedAt ?? Math.floor(Date.now() / 1000)),
        source,
      };
      mockPlugins.set(id, rec);
      return rec;
    }],
    ["plugins_toggle", (args: unknown[]) => {
      const p = args[0] as { id: string; enabled: boolean };
      const rec = mockPlugins.get(p.id);
      if (!rec) throw new Error("plugin not found");
      rec.enabled = Boolean(p.enabled);
      if (rec.enabled) {
        rec.crashStrikes = 0;
        rec.lastError = null;
      }
      return { ...rec };
    }],
    ["plugins_set_pinned", (args: unknown[]) => {
      const p = args[0] as { id: string; pinned: boolean };
      const rec = mockPlugins.get(p.id);
      if (!rec) throw new Error("plugin not found");
      rec.pinned = Boolean(p.pinned);
      return { ...rec };
    }],
    ["plugins_set_grants", (args: unknown[]) => {
      const p = args[0] as { id: string; grantedPermissions: string[] };
      const rec = mockPlugins.get(p.id);
      if (!rec) throw new Error("plugin not found");
      const allowed = new Set([...(Array.isArray(rec.permissions) ? rec.permissions : []), "ui"]);
      const dangerous = new Set(["messages.read", "messages.send", "filters"]);
      const grants = p.grantedPermissions ?? [];
      if (grants.some((permission) => typeof permission !== "string" || !allowed.has(permission))) {
        throw new Error("FORBIDDEN: permission was not declared by plugin");
      }
      if (mockSafeMode && grants.some((permission) => dangerous.has(permission))) {
        throw new Error("FORBIDDEN: cannot grant dangerous permission in safe mode");
      }
      rec.grantedPermissions = [...new Set(grants)];
      return { ...rec };
    }],
    ["plugins_set_setting", (args: unknown[]) => {
      const p = args[0] as { id: string; key: string; value: unknown };
      const rec = mockPlugins.get(p.id);
      if (!rec) throw new Error("plugin not found");
      const settings = { ...((rec.settings as Record<string, unknown>) ?? {}), [p.key]: p.value };
      rec.settings = settings;
      return { ...rec };
    }],
    ["plugins_reset_settings", (args: unknown[]) => {
      const p = args[0] as { id: string };
      const rec = mockPlugins.get(p.id);
      if (!rec) throw new Error("plugin not found");
      rec.settings = {};
      return { ...rec };
    }],
    ["plugins_remove", (args: unknown[]) => {
      const p = args[0] as { id: string };
      return mockPlugins.delete(p.id);
    }],
    ["plugins_set_safe_mode", (args: unknown[]) => {
      mockSafeMode = Boolean((args[0] as { safeMode?: boolean })?.safeMode);
      return { safeMode: mockSafeMode, plugins: Array.from(mockPlugins.values()) };
    }],
    ["plugins_record_strike", (args: unknown[]) => {
      const p = args[0] as { id: string; reason: string };
      const rec = mockPlugins.get(p.id);
      if (!rec) throw new Error("plugin not found");
      const strikes = Number(rec.crashStrikes ?? 0) + 1;
      rec.crashStrikes = strikes;
      rec.lastError = String(p.reason ?? "error");
      if (strikes >= 2) rec.enabled = false;
      return { ...rec };
    }],
    ["plugins_export_backup", () => JSON.stringify({ schemaVersion: 1, safeMode: mockSafeMode, plugins: Array.from(mockPlugins.values()) })],
    ["plugins_import_backup", (args: unknown[]) => {
      const p = args[0] as { rawJson: string };
      const parsed = JSON.parse(p.rawJson) as { safeMode?: boolean; plugins?: Record<string, unknown>[] };
      mockSafeMode = mockSafeMode || parsed.safeMode === true;
      mockPlugins.clear();
      for (const item of parsed.plugins ?? []) {
        mockPlugins.set(String(item.id), { ...item, enabled: false, grantedPermissions: [], builtin: false });
      }
      return { safeMode: mockSafeMode, plugins: Array.from(mockPlugins.values()) };
    }],
  ];
  defaults = new Map(fallbacks);
}

/** Calls recorded since the last reset, in order. */
export function tauriCalls(): readonly InvokeCall[] {
  return calls;
}

/** Recorded calls of one command, in order. */
export function callsOf(command: string): InvokeCall[] {
  return calls.filter((call) => call.command === command);
}

export function lastCallOf(command: string): InvokeCall | undefined {
  const list = callsOf(command);
  return list[list.length - 1];
}

/**
 * Replaces the default response for a command (all calls that are not
 * captured by an explicit deferred route).
 */
export function stubCommand(command: string, resolver: Resolver | unknown): void {
  defaults.set(command, typeof resolver === "function" ? (resolver as Resolver) : () => resolver);
}

/**
 * Reserves a promise for a command call. By default the next call to that
 * command gets it; `callIndex` pins an absolute per-command call number.
 */
export function deferredInvoke<T = unknown>(
  command: string,
  options: { callIndex?: number } = {},
): DeferredInvoke<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  const route: Route = {
    command,
    callIndex: options.callIndex ?? null,
    promise: promise as Promise<unknown>,
    resolve: (value) => {
      route.settled = true;
      resolvePromise(value as T);
    },
    reject: (reason) => {
      route.settled = true;
      rejectPromise(reason);
    },
    settled: false,
  };
  routes.push(route);
  return {
    command,
    promise,
    resolve: route.resolve,
    reject: route.reject,
    get settled() {
      return route.settled;
    },
  };
}

export function deferredOutgoing() {
  const request = deferredInvoke<{ queued: boolean; messages: Message[] }>("submit_outgoing");
  return {
    resolve: (message: Message) => request.resolve({ queued: false, messages: [message] }),
    reject: request.reject,
  };
}

/** Replaces the response of the next command call with an already-settled value. */
export function resolveNext<T>(command: string, value: T): void {
  deferredInvoke<T>(command).resolve(value);
}

function nextIndex(command: string): number {
  const at = perCommand.get(command) ?? 0;
  perCommand.set(command, at + 1);
  return at;
}

function takeRoute(command: string, index: number): Route | undefined {
  let found = routes.findIndex(
    (route) => route.command === command && route.callIndex === index,
  );
  if (found < 0) {
    found = routes.findIndex(
      (route) => route.command === command && route.callIndex === null,
    );
  }
  if (found < 0) return undefined;
  return routes.splice(found, 1)[0];
}

/** The mocked `invoke`: routes, records, and falls back to defaults. */
export function handleInvoke(command: string, ...args: unknown[]): Promise<unknown> {
  const index = nextIndex(command);
  calls.push({ command, args, index });
  const route = takeRoute(command, index);
  if (route) return route.promise;
  const fallback = defaults.get(command);
  try {
    return Promise.resolve(fallback ? fallback(args) : undefined);
  } catch (error) {
    return Promise.reject(error);
  }
}

/** `Channel` stand-in: the component only assigns `onmessage`. */
export class MockChannel {
  private static nextId = 0;
  readonly id = ++MockChannel.nextId;
  onmessage: ((message: unknown) => void) | null = null;
}

/** Module shape of `@tauri-apps/api/core` for `vi.mock` factories. */
export function tauriCoreMock() {
  return {
    invoke: handleInvoke,
    Channel: MockChannel,
    convertFileSrc: (path: string) => path,
  };
}

function sentMessageFrom(args: unknown[]): Message {
  const payload = (args[0] ?? {}) as {
    peerId?: number;
    text?: string;
    replyTo?: number | null;
  };
  return {
    id: 1_000_000 + nextIndex("__sent_message"),
    peerId: payload.peerId ?? 0,
    senderId: null,
    senderName: "Вы",
    date: Math.floor(Date.now() / 1000),
    text: payload.text ?? "",
    kind: "text",
    outgoing: true,
    edited: false,
    imageW: 0,
    imageH: 0,
    fileName: "",
    fileSize: 0,
    playable: false,
    groupedId: null,
    reactions: [],
    duration: 0,
    entities: [],
    web: null,
    replyToId: payload.replyTo ?? null,
    deleted: false,
    deletedAt: null,
    mediaPath: null,
  };
}
