// Controllable stand-in for `@tauri-apps/api/core` used by DOM tests.
//
// Commands are recorded with their per-command call index, and any command
// can be answered by a "deferred" promise the test resolves or rejects when
// it wants to. Everything else falls back to small happy-path defaults so a
// mounted component can finish its initial load without a backend.
import type { AppSettings, Message } from "../ipc";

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
  ghostRead: false,
  ghostTyping: false,
  ghostOnline: false,
  saveDeleted: false,
  saveTtl: false,
  cacheRemovedChats: false,
  stripTrackingOnOpen: false,
  stripTrackingOnPaste: false,
  dateOfForwardedMsg: true,
  showResultsBeforeVoting: true,
  unlimitedPins: false,
  showSeconds: false,
  lazyAccounts: false,
  shredBeforeDelete: false,
  proxyUrl: "",
  deviceModel: "",
  systemVersion: "",
  appVersion: "",
};

export function resetTauriMock(): void {
  calls = [];
  routes = [];
  perCommand = new Map();
  const fallbacks: [string, Resolver][] = [
    ["get_settings", () => ({ ...DEFAULT_SETTINGS })],
    ["allowed_reactions", () => null],
    ["search_people", () => []],
    ["chat_receipts", () => []],
    ["shared_media", () => []],
    ["cached_history", () => []],
    ["history", () => []],
    ["quote_previews", () => []],
    ["mark_read", () => undefined],
    ["subscribe", () => undefined],
    ["set_typing", () => undefined],
    ["react", () => undefined],
    ["burn_ephemeral", () => null],
    ["message_image", () => ""],
    ["deleted_media_path", () => ""],
    ["message_file", () => ""],
    ["send_message", (args: unknown[]) => sentMessageFrom(args)],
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
    ["save_folder", () => []],
    ["delete_folder", () => []],
    ["reorder_folders", () => []],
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