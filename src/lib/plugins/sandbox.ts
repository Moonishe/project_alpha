import { normalizePluginMenus, PLUGIN_API_VERSION } from "./menus";
import type {
  ComposerChangeHookCtx,
  ComposerChangeHookResult,
  CopyTextHookCtx,
  CopyTextHookResult,
  IncomingMessageHookCtx,
  IncomingMessageHookResult,
  LinkClickHookCtx,
  LinkClickHookResult,
  NotificationHookCtx,
  NotificationHookResult,
  PluginMenuActionCtx,
  PluginMenuActionResult,
  PluginMenuRegistration,
  PluginPermission,
  PluginSettingItem,
  ProfileRenderHookCtx,
  ProfileRenderHookResult,
  RenderMessageHookCtx,
  RenderMessageHookResult,
  SendMessageHookCtx,
  SendMessageHookResult,
} from "./types";

export type ActiveSandboxPlugin = {
  id: string;
  source: string;
  grantedPermissions: PluginPermission[];
  settings: Record<string, unknown>;
};

export type SandboxHooks = {
  createSettings?: () => PluginSettingItem[];
  onSendMessage?: (ctx: SendMessageHookCtx) => SendMessageHookResult | void | Promise<SendMessageHookResult | void>;
  onIncomingMessage?: (
    ctx: IncomingMessageHookCtx,
  ) => IncomingMessageHookResult | void | Promise<IncomingMessageHookResult | void>;
  onRenderMessage?: (
    ctx: RenderMessageHookCtx,
  ) => RenderMessageHookResult | void | Promise<RenderMessageHookResult | void>;
  onMenuAction?: (
    menuId: string,
    ctx: PluginMenuActionCtx,
  ) => PluginMenuActionResult | void | Promise<PluginMenuActionResult | void>;
  onSettingButton?: (
    buttonId: string,
  ) => PluginMenuActionResult | void | Promise<PluginMenuActionResult | void>;
  onComposerChange?: (
    ctx: ComposerChangeHookCtx,
  ) => ComposerChangeHookResult | void | Promise<ComposerChangeHookResult | void>;
  onNotification?: (
    ctx: NotificationHookCtx,
  ) => NotificationHookResult | void | Promise<NotificationHookResult | void>;
  onProfileRender?: (
    ctx: ProfileRenderHookCtx,
  ) => ProfileRenderHookResult | void | Promise<ProfileRenderHookResult | void>;
  onLinkClick?: (
    ctx: LinkClickHookCtx,
  ) => LinkClickHookResult | void | Promise<LinkClickHookResult | void>;
  onCopyText?: (
    ctx: CopyTextHookCtx,
  ) => CopyTextHookResult | void | Promise<CopyTextHookResult | void>;
};

const HOOK_TIMEOUT_MS = 450;
export const PLUGIN_WIRE_MAX_BYTES = 256 * 1024;
const PLUGIN_WIRE_MAX_DEPTH = 32;
const PLUGIN_WIRE_MAX_NODES = 20_000;

/** Bounds JSON-like values before structured-clone transport. */
function pluginWirePayloadWithinLimit(
  value: unknown,
  maxBytes: number,
  maxDepth: number,
  maxNodes: number,
  isArray: typeof Array.isArray,
  hasOwn: (item: object, key: string) => boolean,
  getPrototypeOf: typeof Object.getPrototypeOf,
  getOwnPropertyDescriptor: typeof Object.getOwnPropertyDescriptor,
  toIndexString: typeof String,
  plainObjectPrototype: object,
  seen: WeakSet<object>,
  seenHas: (seen: WeakSet<object>, value: object) => boolean,
  seenAdd: (seen: WeakSet<object>, value: object) => void,
): boolean {
  const stack: unknown[] = [value];
  const depths: number[] = [0];
  let bytes = 0;
  let nodes = 0;
  try {
    while (stack.length > 0) {
      const at = stack.length - 1;
      const item = stack[at];
      const depth = depths[at];
      stack.length = at;
      depths.length = at;
      nodes += 1;
      if (nodes > maxNodes || depth > maxDepth) return false;

      if (item === null || typeof item === "undefined") {
        bytes += 4;
      } else if (typeof item === "boolean") {
        bytes += 4;
      } else if (typeof item === "number") {
        bytes += 8;
      } else if (typeof item === "string") {
        bytes += 8 + item.length * 3;
      } else if (typeof item === "object") {
        if (seenHas(seen, item)) return false;
        seenAdd(seen, item);

        if (isArray(item)) {
          const length = item.length;
          if (length > maxNodes - nodes) return false;
          bytes += 8 + length * 8;
          for (let i = length - 1; i >= 0; i -= 1) {
            const descriptor = getOwnPropertyDescriptor(item, toIndexString(i));
            if (!descriptor) continue;
            if (!("value" in descriptor)) return false;
            stack[stack.length] = descriptor.value;
            depths[depths.length] = depth + 1;
          }
        } else {
          const prototype = getPrototypeOf(item);
          if (prototype !== null && prototype !== plainObjectPrototype) return false;
          let enumeratedKeys = 0;
          for (const key in item) {
            enumeratedKeys += 1;
            if (enumeratedKeys > maxNodes - nodes) return false;
            if (!hasOwn(item, key)) continue;
            bytes += 16 + key.length * 3;
            const descriptor = getOwnPropertyDescriptor(item, key);
            if (!descriptor || !("value" in descriptor)) return false;
            stack[stack.length] = descriptor.value;
            depths[depths.length] = depth + 1;
          }
        }
      } else {
        return false;
      }

      if (bytes > maxBytes) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isBoundedPluginWireValue(value: unknown): boolean {
  return pluginWirePayloadWithinLimit(
    value,
    PLUGIN_WIRE_MAX_BYTES,
    PLUGIN_WIRE_MAX_DEPTH,
    PLUGIN_WIRE_MAX_NODES,
    Array.isArray,
    (item, key) => Object.prototype.hasOwnProperty.call(item, key),
    Object.getPrototypeOf,
    Object.getOwnPropertyDescriptor,
    String,
    Object.prototype,
    new WeakSet<object>(),
    (seen, item) => WeakSet.prototype.has.call(seen, item),
    (seen, item) => { WeakSet.prototype.add.call(seen, item); },
  );
}

export class SandboxDisposedError extends Error {
  readonly sandboxDisposed = true;
  constructor(message = "plugin sandbox disposed") {
    super(message);
    this.name = "SandboxDisposedError";
  }
}

export function isSandboxDisposedError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      (err as { sandboxDisposed?: boolean }).sandboxDisposed === true,
  );
}

/**
 * Generates an isolated, CSP-safe single-plugin Worker script (zero eval / zero new Function).
 * Runs one plugin per Blob Worker, strips hazardous globals on both `self` and its prototype chain
 * (`WorkerGlobalScope.prototype` / `DedicatedWorkerGlobalScope.prototype`), captures a private
 * message transport, and locks `self.postMessage` / `self.onmessage` before executing plugin code.
 */
let forceProductionNoWorkerFailClosed = false;

/** Test-only hook to verify production fail-closed behavior when Worker is unavailable. */
export function setForceProductionNoWorkerForTests(enabled: boolean): void {
  forceProductionNoWorkerFailClosed = enabled;
}

export function buildWorkerScript(plugin: ActiveSandboxPlugin): string {
  const pluginIdLit = JSON.stringify(plugin.id);
  return `"use strict";
const __projectAlphaPlugin = (() => {
  const nativePost = self.postMessage.bind(self);
  const addListener = self.addEventListener.bind(self);
  const nativeSetTimeout = self.setTimeout.bind(self);
  const nativeClearTimeout = self.clearTimeout.bind(self);
  const nativeSetInterval = self.setInterval.bind(self);
  const nativeClearInterval = self.clearInterval.bind(self);
  const nativeQueueMicrotask = typeof self.queueMicrotask === "function"
    ? self.queueMicrotask.bind(self)
    : null;
  const timerRegistry = new Map();
  const _mapSet = Function.prototype.call.bind(Map.prototype.set);
  const _mapGet = Function.prototype.call.bind(Map.prototype.get);
  const _mapHas = Function.prototype.call.bind(Map.prototype.has);
  const _mapDelete = Function.prototype.call.bind(Map.prototype.delete);
  const _mapForEach = Function.prototype.call.bind(Map.prototype.forEach);
  const _mapClear = Function.prototype.call.bind(Map.prototype.clear);
  const MAX_HOOK_TIMERS = 64;
  const MAX_HOOK_SCHEDULED_TASKS = 256;
  let activeHookToken = 0;
  let nextHookToken = 0;
  let hookScheduledTasks = 0;
  let activeTimerCount = 0;
  const consumeHookTask = () => {
    if (!activeHookToken) {
      throw new TypeError("Plugin timers are only available while a hook is running");
    }
    hookScheduledTasks += 1;
    if (hookScheduledTasks > MAX_HOOK_SCHEDULED_TASKS) {
      throw new TypeError("Plugin hook exceeded its scheduled-task limit");
    }
    return activeHookToken;
  };
  const scheduleHookTimer = (schedule, cancel, repeating, callback, delay, args) => {
    const token = consumeHookTask();
    if (typeof callback !== "function") {
      throw new TypeError("Plugin timers require a callback function");
    }
    if (activeTimerCount >= MAX_HOOK_TIMERS) {
      throw new TypeError("Plugin hook exceeded its active-timer limit");
    }
    let timerId;
    const wrapped = () => {
      if (token !== activeHookToken) return;
      consumeHookTask();
      if (!repeating) {
        _mapDelete(timerRegistry, timerId);
        activeTimerCount -= 1;
      }
      callback(...args);
    };
    timerId = schedule(wrapped, delay);
    _mapSet(timerRegistry, timerId, () => cancel(timerId));
    activeTimerCount += 1;
    return timerId;
  };
  const clearHookTimer = (timerId) => {
    if (!_mapHas(timerRegistry, timerId)) return;
    const cancel = _mapGet(timerRegistry, timerId);
    _mapDelete(timerRegistry, timerId);
    activeTimerCount -= 1;
    cancel();
  };
  const clearHookTimers = () => {
    _mapForEach(timerRegistry, (cancel) => {
      try { cancel(); } catch {}
    });
    _mapClear(timerRegistry);
    activeTimerCount = 0;
  };
  const guardedSetTimeout = (callback, delay, ...args) =>
    scheduleHookTimer(nativeSetTimeout, nativeClearTimeout, false, callback, delay, args);
  const guardedSetInterval = (callback, delay, ...args) =>
    scheduleHookTimer(nativeSetInterval, nativeClearInterval, true, callback, delay, args);
  const guardedQueueMicrotask = nativeQueueMicrotask
    ? (callback) => {
        const token = consumeHookTask();
        if (typeof callback !== "function") {
          throw new TypeError("queueMicrotask requires a callback function");
        }
        nativeQueueMicrotask(() => {
          if (token !== activeHookToken) return;
          consumeHookTask();
          callback();
        });
      }
    : undefined;
  const pluginId = ${pluginIdLit};
  const blockedGlobals = [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "WebTransport",
    "importScripts",
    "indexedDB",
    "caches",
    "BroadcastChannel",
    "MessageChannel",
    "SharedWorker",
    "Worker",
    "navigator",
    "close",
    "eval",
    "Function",
    "WebAssembly",
  ];
  const _fnCall = Function.prototype.call;
  const fnProtos = [
    Function.prototype,
    Object.getPrototypeOf(async function () {}),
    Object.getPrototypeOf(function* () {}),
    Object.getPrototypeOf(async function* () {}),
  ];
  const blockCtor = () => {
    throw new TypeError("Function constructor is blocked in plugin sandbox");
  };
  for (const fp of fnProtos) {
    if (!fp) continue;
    try {
      Object.defineProperty(fp, "constructor", {
        get: blockCtor,
        set: blockCtor,
        configurable: false,
      });
    } catch {}
  }
  const targets = [];
  let proto = self;
  for (let i = 0; i < 4 && proto; i++) {
    if (!targets.includes(proto)) targets.push(proto);
    try { proto = Object.getPrototypeOf(proto); } catch { break; }
  }
  for (const target of targets) {
    for (const k of blockedGlobals) {
      try {
        Object.defineProperty(target, k, {
          value: undefined,
          writable: false,
          configurable: false,
        });
      } catch {}
    }
  }

  const scopedGlobals = [
    ["setTimeout", guardedSetTimeout],
    ["clearTimeout", clearHookTimer],
    ["setInterval", guardedSetInterval],
    ["clearInterval", clearHookTimer],
  ];
  if (guardedQueueMicrotask) scopedGlobals.push(["queueMicrotask", guardedQueueMicrotask]);
  for (const target of targets) {
    for (const [key, value] of scopedGlobals) {
      try {
        Object.defineProperty(target, key, {
          value,
          writable: false,
          configurable: false,
        });
      } catch {}
    }
  }
  for (const target of targets) {
    for (const k of [
      "postMessage",
      "onmessage",
      "onmessageerror",
      "addEventListener",
      "removeEventListener",
      "dispatchEvent",
    ]) {
      try {
        Object.defineProperty(target, k, {
          value: undefined,
          writable: false,
          configurable: false,
        });
      } catch {}
    }
  }

  const _freeze = Object.freeze;
  const _assign = Object.assign;
  const _create = Object.create;
  const _hasOwn = Object.prototype.hasOwnProperty;
  const _isArray = Array.isArray;
  const _String = String;
  const _Boolean = Boolean;
  const _hasOwnCall = _fnCall.bind(_hasOwn);
  const _getPrototypeOf = Object.getPrototypeOf;
  const _getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const _plainObjectPrototype = Object.prototype;
  const _WeakSet = WeakSet;
  const _weakSetHas = _fnCall.bind(WeakSet.prototype.has);
  const _weakSetAdd = _fnCall.bind(WeakSet.prototype.add);
  const _markSeen = (seen, value) => { _weakSetAdd(seen, value); };
  const _withinWireLimit = (value) => (${pluginWirePayloadWithinLimit.toString()})(
    value,
    ${PLUGIN_WIRE_MAX_BYTES},
    ${PLUGIN_WIRE_MAX_DEPTH},
    ${PLUGIN_WIRE_MAX_NODES},
    _isArray,
    _hasOwnCall,
    _getPrototypeOf,
    _getOwnPropertyDescriptor,
    _String,
    _plainObjectPrototype,
    new _WeakSet(),
    _weakSetHas,
    _markSeen,
  );
  const post = (message) => {
    if (_withinWireLimit(message)) {
      nativePost(message);
      return;
    }
    let reqId;
    try {
      const descriptor = message && typeof message === "object"
        ? _getOwnPropertyDescriptor(message, "reqId")
        : undefined;
      reqId = descriptor && "value" in descriptor ? descriptor.value : undefined;
    } catch {}
    nativePost({ reqId, ok: false, error: "plugin worker message exceeds the safe payload limit" });
  };
  const _strSlice = String.prototype.slice;
  const _arrPush = Array.prototype.push;

  let activeEntry = null;
  let entryGen = 0;
  let currentDraft = "";
  let activeDraftBox = null;
  let callChain = Promise.resolve();
  function makeSdk(perms, settings) {
    const permMap = _create(null);
    for (let i = 0; i < perms.length; i += 1) {
      if (typeof perms[i] === "string") permMap[perms[i]] = true;
    }
    _freeze(permMap);
    const has = (p) => typeof p === "string" && permMap[p] === true;
    const menus = [];
    return {
      menus,
      sdk: _freeze({
        id: pluginId,
        apiVersion: ${PLUGIN_API_VERSION},
        hasPermission: has,
        getSetting(key, fallback) {
          if (!has("storage") && !has("ui")) return fallback;
          return _hasOwn.call(settings, key) ? settings[key] : fallback;
        },
        getDraft() {
          if (!has("messages.send") && !has("ui")) return "";
          return currentDraft;
        },
        setDraft(next) {
          if (!has("messages.send")) return;
          if (typeof next === "string" && activeDraftBox) activeDraftBox.patch = next;
        },
        registerMenu(item) {
          if (!has("menus") || !item || typeof item.id !== "string" || typeof item.label !== "string") return;
          if (menus.length >= 64) return;
          const loc = item.location === "chat_header" || item.location === "drawer" ? item.location : "message";
          _arrPush.call(menus, {
            pluginId,
            id: item.id,
            location: loc,
            label: _strSlice.call(_String(item.label), 0, 64),
            icon: typeof item.icon === "string" ? item.icon : undefined,
            danger: _Boolean(item.danger),
            when: item.when,
            hostAction: item.hostAction,
          });
        },
      }),
    };
  }

  let registeredFactory = null;
  function bindFactory(fn) {
    if (!registeredFactory && typeof fn === "function") {
      registeredFactory = fn;
    }
  }

  // Capture native MessageEvent.prototype.data getter as a bound function BEFORE
  // untrusted plugin code runs so tampering with MessageEvent.prototype or
  // Function.prototype.call cannot intercept/mutate host messages.
  const _getMsgEventData =
    typeof MessageEvent !== "undefined" && MessageEvent.prototype
      ? Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data")?.get ?? null
      : null;
  const _readMsgEventData = _getMsgEventData
    ? _fnCall.bind(_getMsgEventData)
    : null;

  addListener("message", async (ev) => {
    const rawData = _readMsgEventData ? _readMsgEventData(ev) : ev.data;
    const msg = rawData || {};
    try {
      if (msg.type === "sync") {
        entryGen += 1;
        activeEntry = null;
        const p = msg.plugin || {};
        const settings = p.settings && typeof p.settings === "object" ? p.settings : {};
        const perms = _isArray(p.grantedPermissions) ? p.grantedPermissions : [];
        const { sdk, menus } = makeSdk(perms, settings);
        let hooks = null;
        if (typeof registeredFactory === "function") {
          hooks = registeredFactory(sdk);
        }
        activeEntry = hooks && typeof hooks === "object" ? { gen: entryGen, perms, settings, hooks } : null;
        post({ reqId: msg.reqId, ok: true, result: { menus, error: null } });
        return;
      }
      if (msg.type === "call") {
        if (!activeEntry || !activeEntry.hooks || typeof activeEntry.hooks[msg.method] !== "function") {
          post({ reqId: msg.reqId, ok: true, result: null });
          return;
        }
        const entry = activeEntry;
        const genAtQueue = entry.gen;
        const args = msg.args || [];
        const run = async () => {
          if (entryGen !== genAtQueue || activeEntry !== entry) {
            post({ reqId: msg.reqId, ok: false, error: "plugin entry superseded" });
            return;
          }
          post({ reqId: msg.reqId, started: true });
          if (msg.method === "onComposerChange" && args[0] && typeof args[0].draft === "string") {
            currentDraft = args[0].draft;
          }
          const draftBox = { patch: null };
          activeDraftBox = msg.method === "onComposerChange" ? draftBox : null;
          let res;
          const hookToken = ++nextHookToken;
          activeHookToken = hookToken;
          hookScheduledTasks = 0;
          try {
            res = await entry.hooks[msg.method](...args);
          } finally {
            if (activeHookToken === hookToken) activeHookToken = 0;
            clearHookTimers();
            if (activeDraftBox === draftBox) {
              activeDraftBox = null;
              currentDraft = "";
            }
          }
          if (entryGen !== genAtQueue || activeEntry !== entry) {
            post({ reqId: msg.reqId, ok: false, error: "plugin entry superseded" });
            return;
          }
          if (draftBox.patch !== null && msg.method === "onComposerChange") {
            res = _assign({}, res && typeof res === "object" ? res : {}, { setDraft: draftBox.patch });
          }
          post({ reqId: msg.reqId, ok: true, result: res ?? null });
        };
        callChain = callChain.then(run, run).catch((err) => {
          post({ reqId: msg.reqId, ok: false, error: _String(err && err.message ? err.message : err) });
        });
        return;
      }
      if (msg.type === "ping") {
        post({ reqId: msg.reqId, ok: true, pong: true });
        return;
      }
      post({ reqId: msg.reqId, ok: false, error: "unknown message type" });
    } catch (err) {
      post({ reqId: msg.reqId, ok: false, error: _String(err && err.message ? err.message : err) });
    }
  });

  return _freeze({ bindFactory });
})();
__projectAlphaPlugin.bindFactory(function(sdk) {
"use strict";
${plugin.source}
});
`;
}

/**
 * Verifies balanced delimiters outside JS strings, template literals, and comments
 * so untrusted plugin source cannot close `bindFactory(function(sdk) {` early and
 * execute arbitrary code at worker top-level scope (zero `eval`/`new Function` for CSP).
 */
const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "case", "throw", "in", "of", "typeof", "void", "delete", "new", "yield", "await", "else", "do",
]);
const PAREN_REGEX_KEYWORDS = new Set(["if", "while", "for", "with"]);
const MAX_AMBIGUOUS_SLASH_SPLITS = 16;

function findSameLineRegexEnd(source: string, openSlashIndex: number): number {
  let escaped = false;
  let inClass = false;
  for (let j = openSlashIndex + 1; j < source.length; j += 1) {
    const c = source[j];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (c === "\\") {
      escaped = true;
      continue;
    }
    if (c === "[") {
      inClass = true;
      continue;
    }
    if (c === "]") {
      inClass = false;
      continue;
    }
    if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") {
      return -1;
    }
    if (c === "/" && !inClass) {
      return j;
    }
  }
  return -1;
}

type GuardState = {
  stack: string[];
  parenAllowsRegex: boolean[];
  tplBraceDepths: number[];
  braceDepth: number;
  lastSig: string;
  lastWord: string;
  prevWord: string;
  wordAfterDot: boolean;
  lastWasIncDec: boolean;
  lastCloseParenAllowsRegex: boolean;
  atLineStart: boolean;
};

function scanWrapperBalance(
  source: string,
  startIndex: number,
  initial: GuardState,
  startInRegex: boolean,
  budget: { splitsLeft: number },
): void {
  const stack = initial.stack.slice();
  const parenAllowsRegex = initial.parenAllowsRegex.slice();
  const tplBraceDepths = initial.tplBraceDepths.slice();
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inRegex = startInRegex;
  let inRegexClass = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  let braceDepth = initial.braceDepth;
  let lastSig = initial.lastSig;
  let lastWord = initial.lastWord;
  let prevWord = initial.prevWord;
  let inWord = false;
  let wordAfterDot = initial.wordAfterDot;
  let lastWasIncDec = initial.lastWasIncDec;
  let lastCloseParenAllowsRegex = initial.lastCloseParenAllowsRegex;
  let atLineStart = initial.atLineStart;

  const canStartRegex = () =>
    lastSig === "" ||
    (lastSig === ")" && lastCloseParenAllowsRegex) ||
    (!lastWasIncDec && "([,{;:!&=|?~^+-*%<>".includes(lastSig)) ||
    (!wordAfterDot && REGEX_PRECEDING_KEYWORDS.has(lastWord));

  for (let i = startIndex; i < source.length; i += 1) {
    const ch = source[i];
    const next = i + 1 < source.length ? source[i + 1] : "";

    if (inLineComment) {
      if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
        inLineComment = false;
        lastWasIncDec = false;
        atLineStart = true;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
        atLineStart = true;
      } else if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "'") {
        inSingle = false;
        lastSig = "'";
        prevWord = lastWord;
        lastWord = "";
        lastCloseParenAllowsRegex = false;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') {
        inDouble = false;
        lastSig = '"';
        prevWord = lastWord;
        lastWord = "";
        lastCloseParenAllowsRegex = false;
      }
      continue;
    }
    if (inRegex) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "[") inRegexClass = true;
      else if (ch === "]") inRegexClass = false;
      else if (ch === "/" && !inRegexClass) {
        inRegex = false;
        lastSig = "/";
        prevWord = "";
        lastWord = "";
        wordAfterDot = false;
        lastWasIncDec = false;
        lastCloseParenAllowsRegex = false;
      } else if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
        throw new Error("Плагин отклонён wrapper guard: незакрытый regex литерал");
      }
      continue;
    }
    if (inTemplate) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "`") {
        inTemplate = false;
        lastSig = "`";
        prevWord = "";
        lastWord = "";
        lastCloseParenAllowsRegex = false;
      } else if (ch === "$" && next === "{") {
        tplBraceDepths.push(braceDepth);
        braceDepth += 1;
        stack.push("{");
        inTemplate = false;
        lastSig = "{";
        prevWord = "";
        lastWord = "";
        lastCloseParenAllowsRegex = false;
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "<" && next === "!" && source[i + 2] === "-" && source[i + 3] === "-") {
      throw new Error("Плагин отклонён wrapper guard: HTML-комментарий '<!--' запрещён");
    }
    if (atLineStart && ch === "-" && next === "-" && source[i + 2] === ">") {
      throw new Error("Плагин отклонён wrapper guard: HTML-комментарий '-->' запрещён");
    }
    if (ch === "/") {
      if (canStartRegex()) {
        inRegex = true;
        inRegexClass = false;
        atLineStart = false;
        continue;
      }
      // After `}` (block statement vs object/function expression), JS allows a
      // regex literal when a closing `/` appears on the same line. Verify BOTH
      // division and regex interpretations so neither can break out of the wrapper.
      if (lastSig === "}" && findSameLineRegexEnd(source, i) !== -1) {
        if (budget.splitsLeft <= 0) {
          throw new Error("Плагин отклонён wrapper guard: слишком много неоднозначных regex после '}'");
        }
        budget.splitsLeft -= 1;
        scanWrapperBalance(
          source,
          i + 1,
          {
            stack,
            parenAllowsRegex,
            tplBraceDepths,
            braceDepth,
            lastSig,
            lastWord,
            prevWord,
            wordAfterDot,
            lastWasIncDec,
            lastCloseParenAllowsRegex,
            atLineStart: false,
          },
          true,
          budget,
        );
      }
    }
    if (ch === "'") { inSingle = true; atLineStart = false; continue; }
    if (ch === '"') { inDouble = true; atLineStart = false; continue; }
    if (ch === "`") { inTemplate = true; atLineStart = false; continue; }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (!inWord) {
        if (lastWord !== "") prevWord = lastWord;
        lastWord = ch;
        wordAfterDot = lastSig === ".";
        inWord = true;
      } else {
        lastWord += ch;
      }
      lastSig = ch;
      lastWasIncDec = false;
      lastCloseParenAllowsRegex = false;
      atLineStart = false;
      continue;
    }
    inWord = false;
    if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
      // ASI can terminate postfix `++`/`--` at line end, allowing a regex on the next line.
      if (lastWasIncDec) {
        lastWasIncDec = false;
        lastSig = ";";
      }
      atLineStart = true;
      continue;
    }
    if (/\s/.test(ch)) {
      continue;
    }
    atLineStart = false;
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      lastWasIncDec = true;
      prevWord = lastWord;
      lastWord = "";
      wordAfterDot = false;
      lastCloseParenAllowsRegex = false;
      lastSig = ch;
      i += 1;
      continue;
    }

    const wordBeforePunct = lastWord;
    const prevBeforePunct = prevWord;
    const afterDotBeforePunct = wordAfterDot;
    lastWasIncDec = false;
    prevWord = lastWord !== "" ? lastWord : prevWord;
    lastWord = "";
    wordAfterDot = false;
    lastCloseParenAllowsRegex = false;
    lastSig = ch;

    if (ch === "{") {
      braceDepth += 1;
      stack.push("{");
    } else if (ch === "(") {
      stack.push("(");
      const isControlHeader =
        !afterDotBeforePunct &&
        (PAREN_REGEX_KEYWORDS.has(wordBeforePunct) ||
          (wordBeforePunct === "await" && prevBeforePunct === "for"));
      parenAllowsRegex.push(isControlHeader);
    } else if (ch === "[") {
      stack.push("[");
    } else if (ch === "}" || ch === ")" || ch === "]") {
      const expected = ch === "}" ? "{" : ch === ")" ? "(" : "[";
      if (stack.length === 0 || stack[stack.length - 1] !== expected) {
        throw new Error("Некорректный синтаксис плагина: несбалансированные скобки (wrapper guard)");
      }
      stack.pop();
      if (ch === ")") {
        lastCloseParenAllowsRegex = parenAllowsRegex.pop() ?? false;
      } else if (ch === "}") {
        braceDepth -= 1;
        if (tplBraceDepths.length > 0 && tplBraceDepths[tplBraceDepths.length - 1] === braceDepth) {
          tplBraceDepths.pop();
          inTemplate = true;
        }
      }
    }
  }

  if (inSingle || inDouble || inTemplate || inRegex || inBlockComment || stack.length > 0) {
    throw new Error("Некорректный синтаксис плагина: незакрытый блок или строка");
  }
}

export function assertNoWrapperBreakout(source: string): void {
  scanWrapperBalance(
    source,
    0,
    {
      stack: [],
      parenAllowsRegex: [],
      tplBraceDepths: [],
      braceDepth: 0,
      lastSig: "",
      lastWord: "",
      prevWord: "",
      wordAfterDot: false,
      lastWasIncDec: false,
      lastCloseParenAllowsRegex: false,
      atLineStart: true,
    },
    false,
    { splitsLeft: MAX_AMBIGUOUS_SLASH_SPLITS },
  );
}

const HEARTBEAT_INTERVAL_MS = 12_000;
const HEARTBEAT_TIMEOUT_MS = 1_500;

type PendingReq = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  armExecutionTimer: () => void;
};

type WorkerSlot = {
  pluginId: string;
  worker: Worker;
  url: string;
  source: string;
  permsKey: string;
  settingsKey: string;
  menus: PluginMenuRegistration[];
  loaded: boolean;
  startupError?: string;
  pending: Map<number, PendingReq>;
  callQueue: Array<{ start: () => void; reject: (err: Error) => void }>;
  callActive: boolean;
  nextPingAt: number;
  heartbeatDeadline: number | null;
  heartbeatReqId: number | null;
};

function permissionsKey(perms: readonly PluginPermission[]): string {
  return [...perms].sort().join("\0");
}

export class PluginSandboxHost {
  private workers = new Map<string, WorkerSlot>();
  private reqSeq = 0;
  private disposed = false;
  private syncEpoch = 0;
  private activePlugins: ActiveSandboxPlugin[] = [];
  private inMemory = new Map<
    string,
    {
      source: string;
      permsKey: string;
      settingsKey: string;
      menus: PluginMenuRegistration[];
      hooks: SandboxHooks;
      draftBox?: { current: string; patch: string | null };
    }
  >();
  private onTimeoutStrike?: (pluginId: string, reason: string) => void;
  private syncChain: Promise<void> = Promise.resolve();
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTargetMs = 0;

  constructor(onTimeoutStrike?: (pluginId: string, reason: string) => void) {
    this.onTimeoutStrike = onTimeoutStrike;
  }

  get isWorkerAlive(): boolean {
    return this.workers.size > 0;
  }

  private canUseWebWorker(): boolean {
    return (
      typeof Worker !== "undefined" &&
      typeof Blob !== "undefined" &&
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    );
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatTargetMs = 0;
  }

  private scheduleHeartbeat(): void {
    if (this.disposed || this.workers.size === 0) {
      this.clearHeartbeatTimer();
      return;
    }
    let soonest = Infinity;
    for (const slot of this.workers.values()) {
      const due = slot.heartbeatDeadline !== null ? slot.heartbeatDeadline : slot.nextPingAt;
      if (due < soonest) soonest = due;
    }
    if (soonest === Infinity) {
      this.clearHeartbeatTimer();
      return;
    }
    if (this.heartbeatTimer !== null && Math.abs(this.heartbeatTargetMs - soonest) <= 10) return;
    this.clearHeartbeatTimer();
    this.heartbeatTargetMs = soonest;
    const delay = Math.max(0, soonest - Date.now());
    this.heartbeatTimer = setTimeout(() => this.tickHeartbeats(), delay);
  }

  private tickHeartbeats(): void {
    this.heartbeatTimer = null;
    this.heartbeatTargetMs = 0;
    if (this.disposed || this.workers.size === 0) return;
    const now = Date.now();
    for (const [pluginId, slot] of Array.from(this.workers.entries())) {
      if (this.workers.get(pluginId) !== slot) continue;
      if (slot.heartbeatDeadline !== null) {
        if (now >= slot.heartbeatDeadline) {
          const reason = `Фоновое зависание worker (heartbeat timeout ${HEARTBEAT_TIMEOUT_MS} мс)`;
          this.activePlugins = this.activePlugins.filter((p) => p.id !== pluginId);
          this.disposePlugin(pluginId, reason, slot);
          this.onTimeoutStrike?.(pluginId, reason);
        }
        continue;
      }
      if (now >= slot.nextPingAt) {
        slot.nextPingAt = now + HEARTBEAT_INTERVAL_MS;
        if (!slot.loaded || slot.pending.size > 0 || slot.callActive || slot.heartbeatReqId !== null) {
          continue;
        }
        const hbReqId = ++this.reqSeq;
        slot.heartbeatReqId = hbReqId;
        slot.heartbeatDeadline = now + HEARTBEAT_TIMEOUT_MS;
        try {
          slot.worker.postMessage({ type: "ping", reqId: hbReqId });
        } catch {
          slot.heartbeatReqId = null;
          slot.heartbeatDeadline = null;
        }
      }
    }
    this.scheduleHeartbeat();
  }

  disposePlugin(
    pluginId: string,
    reason = "plugin sandbox disposed",
    expectedSlot?: WorkerSlot,
  ): void {
    const slot = this.workers.get(pluginId);
    if (!slot || (expectedSlot && slot !== expectedSlot)) return;
    this.workers.delete(pluginId);
    slot.heartbeatDeadline = null;
    slot.heartbeatReqId = null;
    this.scheduleHeartbeat();
    for (const req of slot.pending.values()) {
      clearTimeout(req.timer);
      req.reject(new SandboxDisposedError(reason));
    }
    slot.pending.clear();
    const queued = slot.callQueue.splice(0, slot.callQueue.length);
    slot.callActive = false;
    for (const item of queued) {
      item.reject(new SandboxDisposedError(reason));
    }
    slot.worker.terminate();
    try {
      URL.revokeObjectURL(slot.url);
    } catch {
      // Ignore URL revoke issues in test environments.
    }
  }

  dispose(): void {
    this.disposed = true;
    this.syncEpoch += 1;
    this.clearHeartbeatTimer();
    for (const id of Array.from(this.workers.keys())) {
      this.disposePlugin(id);
    }
    this.workers.clear();
    this.inMemory.clear();
    this.activePlugins = [];
  }

  private spawnPluginWorker(plugin: ActiveSandboxPlugin): WorkerSlot {
    this.disposePlugin(plugin.id);
    assertNoWrapperBreakout(plugin.source);
    const script = buildWorkerScript(plugin);
    const blob = new Blob([script], { type: "text/javascript" });
    const url = URL.createObjectURL(blob);
    const pending = new Map<number, PendingReq>();
    let worker: Worker;
    try {
      worker = new Worker(url);
    } catch (err) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke failures in test environments.
      }
      throw err;
    }

    const slot: WorkerSlot = {
      pluginId: plugin.id,
      worker,
      url,
      source: plugin.source,
      permsKey: permissionsKey(plugin.grantedPermissions),
      settingsKey: "",
      menus: [],
      loaded: false,
      pending,
      callQueue: [],
      callActive: false,
      nextPingAt: Date.now() + HEARTBEAT_INTERVAL_MS,
      heartbeatDeadline: null,
      heartbeatReqId: null,
    };

    worker.onmessage = (
      ev: MessageEvent<{ reqId: number; started?: boolean; pong?: boolean; ok?: boolean; result?: unknown; error?: string }>,
    ) => {
      const data = ev.data;
      if (!data || typeof data.reqId !== "number") return;
      if (data.pong && slot.heartbeatReqId === data.reqId) {
        slot.heartbeatDeadline = null;
        slot.heartbeatReqId = null;
        slot.nextPingAt = Date.now() + HEARTBEAT_INTERVAL_MS;
        this.scheduleHeartbeat();
        return;
      }
      const req = slot.pending.get(data.reqId);
      if (!req) return;
      if (data.started) {
        req.armExecutionTimer();
        return;
      }
      slot.pending.delete(data.reqId);
      clearTimeout(req.timer);
      if (data.ok) req.resolve(data.result);
      else req.reject(new Error(data.error || "plugin worker error"));
    };

    worker.onerror = (err) => {
      if (this.workers.get(plugin.id) !== slot) return;
      const msg = err?.message || "plugin worker crashed";
      this.activePlugins = this.activePlugins.filter((p) => p.id !== plugin.id);
      this.disposePlugin(plugin.id, msg, slot);
      // Startup failures belong to the pending sync, so the installer can await recovery.
      if (slot.loaded) this.onTimeoutStrike?.(plugin.id, msg);
      else slot.startupError = msg;
    };

    this.workers.set(plugin.id, slot);
    this.scheduleHeartbeat();
    return slot;
  }

  private dispatchToSlot(slot: WorkerSlot, payload: Record<string, unknown>): Promise<unknown> {
    if (this.workers.get(slot.pluginId) !== slot) {
      return Promise.reject(new SandboxDisposedError(`Plugin ${slot.pluginId} disposed`));
    }
    const reqId = ++this.reqSeq;
    return new Promise((resolve, reject) => {
      const onTimeout = () => {
        slot.pending.delete(reqId);
        // Kill hung plugin worker immediately to reclaim CPU/RAM without affecting siblings.
        const reason = `Превышен лимит времени (${HOOK_TIMEOUT_MS} мс)`;
        if (this.workers.get(slot.pluginId) === slot) {
          this.activePlugins = this.activePlugins.filter((p) => p.id !== slot.pluginId);
          this.disposePlugin(slot.pluginId, reason, slot);
          if (slot.loaded) this.onTimeoutStrike?.(slot.pluginId, reason);
          else slot.startupError = reason;
        }
        reject(new SandboxDisposedError(`Plugin ${slot.pluginId} timed out after ${HOOK_TIMEOUT_MS}ms`));
      };
      let startedOnce = false;
      const pendingReq: PendingReq = {
        resolve,
        reject,
        timer: setTimeout(onTimeout, HOOK_TIMEOUT_MS),
        armExecutionTimer() {
          if (startedOnce) return;
          startedOnce = true;
          clearTimeout(pendingReq.timer);
          pendingReq.timer = setTimeout(onTimeout, HOOK_TIMEOUT_MS);
        },
      };

      slot.pending.set(reqId, pendingReq);
      try {
        const message = { ...payload, reqId };
        if (!isBoundedPluginWireValue(message)) {
          slot.pending.delete(reqId);
          clearTimeout(pendingReq.timer);
          reject(new Error("Plugin worker message exceeds the safe payload limit"));
          return;
        }
        slot.worker.postMessage(message);
      } catch (err) {
        slot.pending.delete(reqId);
        clearTimeout(pendingReq.timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private pumpSlotQueue(slot: WorkerSlot): void {
    if (this.workers.get(slot.pluginId) !== slot) {
      slot.callActive = false;
      return;
    }
    const next = slot.callQueue.shift();
    if (!next) {
      slot.callActive = false;
      return;
    }
    slot.callActive = true;
    next.start();
  }

  private postToSlot(slot: WorkerSlot, payload: Record<string, unknown>): Promise<unknown> {
    if (payload.type !== "call") {
      return this.dispatchToSlot(slot, payload);
    }
    // Validate before a queued call can retain an unbounded payload; dispatch checks again
    // because callers may mutate a queued object before it reaches postMessage.
    if (!isBoundedPluginWireValue(payload)) {
      return Promise.reject(new Error("Plugin worker message exceeds the safe payload limit"));
    }
    return new Promise((resolve, reject) => {
      const start = () => {
        this.dispatchToSlot(slot, payload).then(
          (value) => {
            resolve(value);
            this.pumpSlotQueue(slot);
          },
          (err) => {
            reject(err);
            this.pumpSlotQueue(slot);
          },
        );
      };
      if (!slot.callActive) {
        slot.callActive = true;
        start();
      } else if (slot.callQueue.length >= 64) {
        reject(new Error("Plugin call queue overflow"));
      } else {
        slot.callQueue.push({ start, reject });
      }
    });
  }

  syncPlugins(
    plugins: ActiveSandboxPlugin[],
  ): Promise<{ menus: PluginMenuRegistration[]; errors: { id: string; error: string }[] }> {
    this.disposed = false;
    const epoch = ++this.syncEpoch;
    const task = this.syncChain.then(() => this.runSyncPlugins(plugins, epoch));
    this.syncChain = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  private async runSyncPlugins(
    plugins: ActiveSandboxPlugin[],
    epoch: number,
  ): Promise<{ menus: PluginMenuRegistration[]; errors: { id: string; error: string }[] }> {
    if (this.disposed || this.syncEpoch !== epoch) {
      return { menus: [], errors: [] };
    }
    this.activePlugins = plugins.map((p) => ({
      id: p.id,
      source: p.source,
      grantedPermissions: [...p.grantedPermissions],
      settings: JSON.parse(JSON.stringify(p.settings ?? {})) as Record<string, unknown>,
    }));

    // Zero RAM overhead when no plugins are enabled.
    if (this.activePlugins.length === 0) {
      this.dispose();
      return { menus: [], errors: [] };
    }

    if (this.canUseWebWorker()) {
      const nextIds = new Set(this.activePlugins.map((p) => p.id));
      for (const existingId of Array.from(this.workers.keys())) {
        if (!nextIds.has(existingId)) {
          this.disposePlugin(existingId);
        }
      }

      const errors: { id: string; error: string }[] = [];

      await Promise.all(
        this.activePlugins.map(async (p) => {
          const existing = this.workers.get(p.id);
          const nextPermsKey = permissionsKey(p.grantedPermissions);
          const settingsKey = JSON.stringify(p.settings);
          // A sibling's settings must not reset a healthy plugin's local state.
          // A changed factory gets a new worker, cancelling old timers and calls.
          if (existing?.loaded && existing.source === p.source &&
              existing.permsKey === nextPermsKey && existing.settingsKey === settingsKey) return;
          let slot: WorkerSlot;
          try {
            slot = this.spawnPluginWorker(p);
          } catch (err) {
            errors.push({
              id: p.id,
              error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          const canReadSettings =
            p.grantedPermissions.includes("ui") || p.grantedPermissions.includes("storage");
          const slim = {
            id: p.id,
            grantedPermissions: p.grantedPermissions,
            settings: canReadSettings ? p.settings : {},
          };
          try {
            const res = (await this.postToSlot(slot, {
              type: "sync",
              plugin: slim,
            })) as { menus?: PluginMenuRegistration[]; error?: string | null } | undefined;
            if (this.disposed || this.syncEpoch !== epoch || this.workers.get(p.id) !== slot) {
              this.disposePlugin(p.id, "sandbox disposed during sync", slot);
              return;
            }
            if (res?.error) throw new Error(res.error);
            slot.settingsKey = settingsKey;
            slot.menus = normalizePluginMenus(p.id, p.grantedPermissions, res?.menus);
            slot.loaded = true;
          } catch (err) {
            this.disposePlugin(p.id, "plugin sync failed", slot);
            if (slot.startupError || !isSandboxDisposedError(err)) {
              errors.push({
                id: p.id,
                error: slot.startupError ?? (err instanceof Error ? err.message : String(err)),
              });
            }
          }
        }),
      );
      if (this.disposed || this.syncEpoch !== epoch) {
        return { menus: [], errors: [] };
      }
      // Preserve registry order, independent of worker startup latency.
      const menus = this.activePlugins.flatMap((p) => this.workers.get(p.id)?.menus ?? []);
      return { menus, errors };
    }

    const isTestEnv = !forceProductionNoWorkerFailClosed && Boolean(
      (import.meta as { env?: { MODE?: string } }).env?.MODE === "test" ||
        (typeof process !== "undefined" && process.env?.VITEST),
    );
    if (!isTestEnv) {
      this.inMemory.clear();
      return {
        menus: [],
        errors: this.activePlugins.map((p) => ({
          id: p.id,
          error: "Песочница Web Worker недоступна",
        })),
      };
    }

    // Deterministic fallback when Worker is unavailable (Vitest / JSDOM tests only).
    const nextIds = new Set(this.activePlugins.map((p) => p.id));
    for (const id of this.inMemory.keys()) if (!nextIds.has(id)) this.inMemory.delete(id);
    const menus: PluginMenuRegistration[] = [];
    const errors: { id: string; error: string }[] = [];
    for (const p of this.activePlugins) {
      try {
        const permsKey = permissionsKey(p.grantedPermissions);
        const settingsKey = JSON.stringify(p.settings);
        const existing = this.inMemory.get(p.id);
        if (existing && existing.source === p.source && existing.permsKey === permsKey && existing.settingsKey === settingsKey) {
          menus.push(...existing.menus);
          continue;
        }
        this.inMemory.delete(p.id);
        const rawMenus: PluginMenuRegistration[] = [];
        const has = (perm: PluginPermission) => p.grantedPermissions.includes(perm);
        const draftBox = { current: "", patch: null as string | null };
        const sdk = Object.freeze({
          id: p.id,
          apiVersion: PLUGIN_API_VERSION,
          hasPermission: has,
          getSetting<T>(key: string, fallback: T): T {
            if (!has("storage") && !has("ui")) return fallback;
            return Object.prototype.hasOwnProperty.call(p.settings, key)
              ? (p.settings[key] as T)
              : fallback;
          },
          getDraft(): string {
            if (!has("messages.send") && !has("ui")) return "";
            return draftBox.current;
          },
          setDraft(next: string): void {
            if (!has("messages.send")) return;
            if (typeof next === "string") draftBox.patch = next;
          },
          registerMenu(item: Omit<PluginMenuRegistration, "pluginId">) {
            if (has("menus") && item && rawMenus.length < 64) rawMenus.push({ ...item, pluginId: p.id });
          },
        });
        const blocked = () => {
          throw new TypeError("Dynamic code execution is blocked in plugin sandbox");
        };
        const factory = new Function(
          "sdk",
          "Function",
          "globalThis",
          "self",
          "window",
          "document",
          "WebAssembly",
          `"use strict";\n${p.source}`,
        ) as (
          s: typeof sdk,
          _Fn: typeof blocked,
          _globalThis: undefined,
          _self: undefined,
          _window: undefined,
          _document: undefined,
          _wasm: undefined,
        ) => SandboxHooks;
        const hooks = factory(sdk, blocked, undefined, undefined, undefined, undefined, undefined);
        if (hooks && typeof hooks === "object") {
          const pluginMenus = normalizePluginMenus(p.id, p.grantedPermissions, rawMenus);
          this.inMemory.set(p.id, { source: p.source, permsKey, settingsKey, menus: pluginMenus, hooks, draftBox });
          menus.push(...pluginMenus);
        }
      } catch (err) {
        errors.push({ id: p.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { menus, errors };
  }

  async callHook<T = unknown>(pluginId: string, method: keyof SandboxHooks, ...args: unknown[]): Promise<T | null> {
    if (this.activePlugins.length === 0) return null;

    if (this.canUseWebWorker()) {
      const slot = this.workers.get(pluginId);
      if (!slot || !slot.loaded) return null;
      const res = await this.postToSlot(slot, {
        type: "call",
        method,
        args,
      });
      if (this.disposed || this.workers.get(pluginId) !== slot || !slot.loaded) {
        return null;
      }
      return (res as T | null) ?? null;
    }

    const entry = this.inMemory.get(pluginId);
    const fn = entry?.hooks?.[method] as ((...a: unknown[]) => unknown) | undefined;
    if (typeof fn !== "function") return null;
    if (entry?.draftBox) {
      if (method === "onComposerChange" && args[0] && typeof (args[0] as { draft?: unknown }).draft === "string") {
        entry.draftBox.current = (args[0] as { draft: string }).draft;
      }
      entry.draftBox.patch = null;
    }
    let result;
    try {
      result = await fn(...args);
    } finally {
      if (entry?.draftBox && method === "onComposerChange") entry.draftBox.current = "";
    }
    if (entry !== this.inMemory.get(pluginId)) return null;
    if (entry?.draftBox && entry.draftBox.patch !== null && method === "onComposerChange") {
      result = {
        ...(result && typeof result === "object" ? (result as Record<string, unknown>) : {}),
        setDraft: entry.draftBox.patch,
      };
    }
    return (result as T | null) ?? null;
  }
}
