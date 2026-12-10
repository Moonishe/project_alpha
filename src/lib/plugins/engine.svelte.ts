import { api, type Message, type PluginRecord, type PluginRegistrySnapshot } from "../ipc";
import { settings } from "../settings.svelte";
import { AYU_FILTER_SETTINGS, BUILTIN_PLUGINS, isBuiltinAyuFilter } from "./builtins";
import { AyuFilter, type RuleDiagnostic } from "./ayuFilter";
import { checkPluginOutboundDlp, type PluginDlpAction } from "./dlp";
import { PluginSandboxHost, isSandboxDisposedError, type ActiveSandboxPlugin } from "./sandbox";
import { computePluginSha256, parsePluginManifest, scanPluginSource } from "./scanner";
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
  PluginActivityEntry,
  PluginDependencyStatus,
  PluginHookStat,
  PluginLogEntry,
  PluginMenuActionCtx,
  PluginMenuActionResult,
  PluginMenuLocation,
  PluginMenuRegistration,
  PluginPermission,
  PluginSettingItem,
  ProfileRenderHookCtx,
  ProfileRenderHookResult,
  ProfileRenderRow,
  RenderMessageHookCtx,
  RenderMessageHookResult,
  SendMessageHookCtx,
  SendMessageHookResult,
} from "./types";

const MAX_LOGS = 150;
const MAX_ACTIVITY_PER_PLUGIN = 50;
const MAX_RENDER_CACHE = 512;
const SAFE_REWRITE_URL_RE = /^(?:https?:\/\/|tg:\/\/|mailto:)/i;

function isPersisted(plugins: readonly PluginRecord[], id: string): boolean {
  const builtin = BUILTIN_PLUGINS.find((b) => b.id === id);
  const found = plugins.find((p) => p.id === id);
  if (!found) return false;
  if (!builtin) return true;
  return (
    found.installedAt > 0 ||
    found.enabled ||
    found.pinned ||
    Object.keys(found.settings).length > 0
  );
}

function isCanonicalBuiltin(p: Pick<PluginRecord, "id" | "source">): boolean {
  if (isBuiltinAyuFilter(p)) return true;
  const b = BUILTIN_PLUGINS.find((item) => item.id === p.id);
  return Boolean(b && b.source === p.source);
}

function mergeWithBuiltins(persisted: readonly PluginRecord[]): PluginRecord[] {
  const byId = new Map<string, PluginRecord>();
  for (const p of persisted) {
    if (isBuiltinAyuFilter(p)) {
      const builtin = BUILTIN_PLUGINS.find((b) => b.id === p.id)!;
      byId.set(p.id, { ...p, source: builtin.source, version: builtin.version, builtin: true });
    } else {
      byId.set(p.id, { ...p, builtin: isCanonicalBuiltin(p) });
    }
  }
  for (const b of BUILTIN_PLUGINS) {
    if (!byId.has(b.id)) {
      byId.set(b.id, {
        id: b.id,
        name: b.name,
        version: b.version,
        author: b.author,
        description: b.description,
        enabled: false,
        pinned: false,
        builtin: true,
        permissions: [...b.permissions],
        grantedPermissions: [...b.permissions],
        settings: {},
        crashStrikes: 0,
        lastError: null,
        installedAt: 0,
        source: b.source,
      });
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.builtin !== b.builtin) return a.builtin ? -1 : 1;
    return a.name.localeCompare(b.name, "ru");
  });
}

function toPermissions(list: readonly string[]): PluginPermission[] {
  return list.filter((p): p is PluginPermission =>
    p === "ui" ||
    p === "messages.read" ||
    p === "messages.send" ||
    p === "menus" ||
    p === "storage" ||
    p === "render" ||
    p === "filters",
  );
}

function createPluginEngine() {
  let initialized = $state(false);
  let busy = $state(false);
  let safeMode = $state(false);
  let plugins = $state<PluginRecord[]>(mergeWithBuiltins([]));
  let logs = $state<PluginLogEntry[]>([]);
  let activityByPlugin = $state<Record<string, PluginActivityEntry[]>>({});
  let stats = $state<Record<string, PluginHookStat>>({});
  let registeredMenus = $state<PluginMenuRegistration[]>([]);
  let renderTick = $state(0);
  let ayuFilterDiagnostics = $state<RuleDiagnostic[]>([]);
  let ayuFilterValidationFailed = $state(false);
  let ayuFilterActive = false;

  let logSeq = 0;
  let activitySeq = 0;
  let renderGeneration = 0;
  let syncGen = 0;
  let syncChain: Promise<void> = Promise.resolve();
  const renderCache = new Map<string, RenderMessageHookResult>();
  const pendingRenderKeys = new Set<string>();
  const strikingPlugins = new Set<string>();
  let initPromise: Promise<void> | null = null;

  const sandbox = new PluginSandboxHost((pluginId, reason) => {
    void handleRuntimeStrike(pluginId, reason);
  });
  const ayuFilter = new AyuFilter((issues) => (ayuFilterDiagnostics = issues));

  function ayuFilterConfig(record: PluginRecord) {
    const grants = record.grantedPermissions;
    const canReadSettings = grants.includes("ui") || grants.includes("storage");
    return {
      rules: canReadSettings ? String(record.settings.rules || "") : "",
      ignoreCase: !canReadSettings ||
        !Object.hasOwn(record.settings, "caseInsensitive") ||
        Boolean(record.settings.caseInsensitive),
      includePrivate: canReadSettings && Boolean(record.settings.includePrivate),
    };
  }

  function syncAyuFilter(): void {
    const record = plugins.find(isBuiltinAyuFilter);
    const active = !safeMode && Boolean(record?.enabled && ["messages.read", "filters", "render"].every(
      (permission) => record.grantedPermissions.includes(permission),
    ));
    if (ayuFilterActive && !active) ayuFilter.stop();
    ayuFilterActive = active;
    const config = record ? ayuFilterConfig(record) : null;
    ayuFilter.configure(config?.rules ?? "", config?.ignoreCase ?? true);
  }

  async function validateAyuFilter(id: string): Promise<boolean> {
    const record = plugins.find((p) => p.id === id);
    if (safeMode || !record || !isBuiltinAyuFilter(record)) return true;
    const { rules, ignoreCase } = ayuFilterConfig(record);
    ayuFilter.configure(rules, ignoreCase);
    ayuFilterValidationFailed = false;
    const result = await ayuFilter.validate();
    const current = plugins.find(isBuiltinAyuFilter);
    if (!safeMode && current) {
      const config = ayuFilterConfig(current);
      if (config.rules === rules && config.ignoreCase === ignoreCase) {
        ayuFilterValidationFailed = !result;
        if (!ayuFilterActive) ayuFilter.stop();
      }
    }
    return result;
  }

  function pushLog(level: PluginLogEntry["level"], pluginId: string, message: string) {
    const entry: PluginLogEntry = {
      id: ++logSeq,
      at: Date.now(),
      level,
      pluginId,
      message: sanitizeAuditDetail(message, 320),
    };
    const next = [entry, ...logs];
    if (next.length > MAX_LOGS) next.length = MAX_LOGS;
    logs = next;
  }

  function classifyPluginError(
    reason: string,
    origin: "host" | "plugin" = "plugin",
  ): {
    decision: NonNullable<PluginActivityEntry["decision"]>;
    countsAsStrike: boolean;
  } {
    const low = reason.toLowerCase();
    if (low.includes("лимит времени") || low.includes("timed out") || low.includes("heartbeat timeout")) {
      return { decision: "timeout", countsAsStrike: true };
    }
    if (low.includes("wrapper guard") || low.includes("синтаксис") || low.includes("schema") || low.includes("invalid result")) {
      return { decision: "schema", countsAsStrike: true };
    }
    // Only exempt explicit host-originated denial/network messages from quarantine
    // strikes so malicious plugins cannot spoof `throw new Error("econnrefused")`
    // or `"запрещено пользователем"` to bypass the watchdog.
    if (origin === "host") {
      if (
        low.startsWith("запрещено пользователем") ||
        low.startsWith("недостаточно прав") ||
        low.startsWith("нет разрешения") ||
        low.includes("[dlp]") ||
        low.includes("отклонено dlp")
      ) {
        return { decision: "deny", countsAsStrike: false };
      }
      if (low.startsWith("flood_wait") || low.includes("econnrefused")) {
        return { decision: "error", countsAsStrike: false };
      }
    }
    if (low.includes("crashed") || low.includes("uncaught") || low.includes("referenceerror") || low.includes("typeerror")) {
      return { decision: "crash", countsAsStrike: true };
    }
    return { decision: "error", countsAsStrike: true };
  }

  function sanitizeAuditDetail(detail: string, maxLen = 180): string {
    // Strip URL credentials, query strings, and fragments across http(s)/tg schemes.
    return detail
      .replace(/((?:https?|tg):\/\/)[^\s/@]+@/gi, "$1<redacted>@")
      .replace(/((?:https?|tg):\/\/[^\s?#]+)[?#][^\s]*/gi, "$1?<redacted>")
      .slice(0, maxLen);
  }

  function pushActivity(
    pluginId: string,
    kind: PluginActivityEntry["kind"],
    detail: string,
    hook?: string,
    opts?: { decision?: PluginActivityEntry["decision"]; durationMs?: number },
  ) {
    const entry: PluginActivityEntry = {
      id: ++activitySeq,
      at: Date.now(),
      pluginId,
      kind,
      hook,
      detail: sanitizeAuditDetail(detail),
      decision: opts?.decision ?? (kind === "error" ? "error" : kind === "dlp" ? "deny" : "allow"),
      durationMs: opts?.durationMs !== undefined ? Math.max(0, Math.round(opts.durationMs)) : undefined,
    };
    const prev = Object.hasOwn(activityByPlugin, pluginId) ? activityByPlugin[pluginId] : [];
    const next = [entry, ...prev];
    if (next.length > MAX_ACTIVITY_PER_PLUGIN) next.length = MAX_ACTIVITY_PER_PLUGIN;
    activityByPlugin = { ...activityByPlugin, [pluginId]: next };
  }

  function recordStat(pluginId: string, elapsedMs: number, error: string | null) {
    const prev = Object.hasOwn(stats, pluginId)
      ? stats[pluginId]
      : {
          calls: 0,
          errors: 0,
          totalMs: 0,
          avgMs: 0,
          maxMs: 0,
          lastError: null,
        };
    const calls = prev.calls + 1;
    const totalMs = prev.totalMs + elapsedMs;
    stats = {
      ...stats,
      [pluginId]: {
        calls,
        errors: prev.errors + (error ? 1 : 0),
        totalMs,
        avgMs: Number((totalMs / calls).toFixed(2)),
        maxMs: Math.max(prev.maxMs, Number(elapsedMs.toFixed(2))),
        lastError: error ?? prev.lastError,
      },
    };
  }

  function invalidateRenderCache() {
    renderGeneration += 1;
    renderCache.clear();
    pendingRenderKeys.clear();
    renderTick += 1;
  }

  async function checkPluginPolicy(p: Pick<PluginRecord, "id" | "source" | "builtin">): Promise<string | null> {
    if (p.builtin && isCanonicalBuiltin(p)) return null;
    const sha256 =
      settings.pluginBlockedHashes.length > 0 ? await computePluginSha256(p.source) : undefined;
    const scan = scanPluginSource(p.source, {
      level: settings.pluginProtectionLevel,
      blockedHashes: settings.pluginBlockedHashes,
      sha256,
    });
    if (!scan.valid) {
      return scan.validationError || "Плагин заблокирован политикой безопасности";
    }
    return null;
  }

  async function disablePolicyViolators(myResetGen: number): Promise<void> {
    const hasBlocklist = settings.pluginBlockedHashes.length > 0;
    const isMax = settings.pluginProtectionLevel === "maximum";
    if (!hasBlocklist && !isMax) return;
    for (const p of [...plugins]) {
      if (myResetGen !== resetGen) return;
      if (!p.enabled || (p.builtin && isCanonicalBuiltin(p))) continue;
      const violation = await checkPluginPolicy(p);
      if (myResetGen !== resetGen || !violation) continue;
      await runSerializedPluginMutation(p.id, myResetGen, async () => {
        // Re-check current plugin record so an in-flight edit/reload cannot be disabled by a stale scan.
        const current = plugins.find((item) => item.id === p.id);
        if (!current || !current.enabled || current.source !== p.source) return;
        pushLog("warn", p.id, `Плагин отключён: ${violation}`);
        pushActivity(p.id, "sandbox", violation);
        try {
          const updated = await api.pluginsToggle(p.id, false);
          if (myResetGen !== resetGen) return;
          upsertRecord(updated);
        } catch {
          if (myResetGen !== resetGen) return;
          plugins = plugins.map((item) => (item.id === p.id ? { ...item, enabled: false } : item));
        }
      });
    }
  }

  async function syncSandbox(expectedResetGen = resetGen): Promise<void> {
    if (expectedResetGen !== resetGen) return;
    const myGen = ++syncGen;
    let loadErrors: { id: string; error: string }[] = [];

    const run = syncChain.then(async () => {
      if (myGen !== syncGen || expectedResetGen !== resetGen) return;
      invalidateRenderCache();
      syncAyuFilter();
      if (safeMode) {
        await sandbox.syncPlugins([]);
        if (myGen === syncGen && expectedResetGen === resetGen) registeredMenus = [];
        return;
      }
      await disablePolicyViolators(expectedResetGen);
      if (myGen !== syncGen || expectedResetGen !== resetGen) return;

      const active: ActiveSandboxPlugin[] = plugins
        .filter((p) => p.enabled && p.source.trim().length > 0 && !isBuiltinAyuFilter(p))
        .map((p) => ({
          id: p.id,
          source: p.source,
          grantedPermissions: toPermissions(p.grantedPermissions),
          settings: JSON.parse(JSON.stringify(p.settings ?? {})) as Record<string, unknown>,
        }));

      const { menus, errors } = await sandbox.syncPlugins(active);
      if (myGen !== syncGen || expectedResetGen !== resetGen) return;
      registeredMenus = menus;
      loadErrors = errors;
    });

    syncChain = run.catch(() => {});
    await run;

    if (myGen !== syncGen || expectedResetGen !== resetGen || loadErrors.length === 0) return;
    for (const err of loadErrors) {
      if (myGen !== syncGen || expectedResetGen !== resetGen) return;
      pushLog("error", err.id, `Ошибка загрузки: ${err.error}`);
      pushActivity(err.id, "error", `Ошибка загрузки: ${err.error}`);
      await handleRuntimeStrike(err.id, err.error);
    }
  }

  async function applySnapshot(
    snap: PluginRegistrySnapshot,
    expectedResetGen = resetGen,
    expectedMutationRev?: number,
  ): Promise<boolean> {
    if (expectedResetGen !== resetGen) return false;
    safeMode = snap.safeMode;
    let applied = false;
    try {
      if (expectedMutationRev === undefined || mutationRev === expectedMutationRev) {
        plugins = mergeWithBuiltins(snap.plugins);
        applied = true;
      } else {
        // A serialized plugin mutation committed while this snapshot IPC was in flight.
        // Refetch so we never overwrite newer settings with a stale full-registry snapshot.
        for (let attempt = 0; attempt < 3; attempt++) {
          const rev = mutationRev;
          const fresh = await api.pluginsList();
          if (expectedResetGen !== resetGen) return false;
          safeMode = fresh.safeMode;
          if (mutationRev === rev) {
            plugins = mergeWithBuiltins(fresh.plugins);
            applied = true;
            break;
          }
        }
      }
    } finally {
      // Always sync the sandbox under the committed `safeMode` even if retries exhausted or
      // a refetch rejected, while preserving `applied` so `init()` stays retryable.
      if (expectedResetGen === resetGen) {
        await syncSandbox(expectedResetGen);
      }
    }
    return applied && expectedResetGen === resetGen;
  }

  function upsertRecord(record: PluginRecord) {
    mutationRev += 1;
    const others = plugins.filter((p) => p.id !== record.id);
    plugins = mergeWithBuiltins([...others, record]);
  }

  async function handleRuntimeStrike(
    pluginId: string,
    reason: string,
    origin: "host" | "plugin" = "plugin",
  ) {
    const myResetGen = resetGen;
    if (strikingPlugins.has(pluginId)) {
      return;
    }
    strikingPlugins.add(pluginId);
    const safeReason = sanitizeAuditDetail(reason, 240);
    const classified = classifyPluginError(reason, origin);
    pushLog("error", pluginId, safeReason);
    pushActivity(pluginId, "error", safeReason, undefined, { decision: classified.decision });
    if (!classified.countsAsStrike) {
      if (myResetGen === resetGen) strikingPlugins.delete(pluginId);
      return;
    }
    try {
      const committed = await runSerializedPluginMutation(pluginId, myResetGen, async () => {
        try {
          const updated = await api.pluginsRecordStrike(pluginId, safeReason);
          if (myResetGen !== resetGen) return false;
          upsertRecord(updated);
          if (!updated.enabled) {
            pushLog("warn", pluginId, "Плагин автоматически отключён после 2 сбоев (Watchdog)");
          }
          return true;
        } catch {
          if (myResetGen !== resetGen) return false;
          // Built-in not persisted yet or backend unavailable in unit tests: disable locally.
          mutationRev += 1;
          plugins = plugins.map((p) =>
            p.id === pluginId
              ? {
                  ...p,
                  crashStrikes: p.crashStrikes + 1,
                  lastError: safeReason,
                  enabled: p.crashStrikes + 1 >= 2 ? false : p.enabled,
                }
              : p,
          );
          return true;
        }
      });
      if (committed && myResetGen === resetGen) {
        await syncSandbox(myResetGen);
      }
    } finally {
      if (myResetGen === resetGen) {
        strikingPlugins.delete(pluginId);
      }
    }
  }

  async function ensurePersisted(id: string, myResetGen = resetGen): Promise<PluginRecord> {
    const existing = plugins.find((p) => p.id === id);
    if (!existing) throw new Error("Плагин не найден");
    if (isPersisted(plugins, id)) return existing;
    const installed = await api.pluginsInstall({
      id: existing.id,
      name: existing.name,
      version: existing.version,
      author: existing.author,
      description: existing.description,
      permissions: existing.permissions,
      grantedPermissions: existing.grantedPermissions,
      source: existing.source,
      enabled: existing.enabled,
      builtin: existing.builtin,
    });
    if (myResetGen !== resetGen) {
      throw new Error("Состояние плагинов было сброшено");
    }
    upsertRecord(installed);
    return installed;
  }

  const activePlugins = $derived(
    safeMode ? [] : plugins.filter((p) => p.enabled && p.source.trim().length > 0),
  );
  const activeCount = $derived(activePlugins.length);
  const hasActivePlugins = $derived(activeCount > 0);
  const hasSendHooks = $derived(
    hasActivePlugins &&
      activePlugins.some(
        (p) => p.grantedPermissions.includes("messages.send") && /\bonSendMessage\b/.test(p.source),
      ),
  );
  const hasIncomingHooks = $derived(
    hasActivePlugins &&
      activePlugins.some(
        (p) => p.grantedPermissions.includes("messages.read") && /\bonIncomingMessage\b/.test(p.source),
      ),
  );
  const hasRenderHooks = $derived(
    hasActivePlugins &&
      activePlugins.some(
        (p) =>
          p.grantedPermissions.includes("messages.read") &&
          (isBuiltinAyuFilter(p)
            ? p.grantedPermissions.includes("render") && p.grantedPermissions.includes("filters")
            : (p.grantedPermissions.includes("render") || p.grantedPermissions.includes("filters")) &&
              /\bonRenderMessage\b/.test(p.source)),
      ),
  );
  const hasComposerHooks = $derived(
    hasActivePlugins &&
      activePlugins.some(
        (p) => p.grantedPermissions.includes("messages.send") && /\bonComposerChange\b/.test(p.source),
      ),
  );
  const hasNotificationHooks = $derived(
    hasActivePlugins &&
      activePlugins.some(
        (p) => p.grantedPermissions.includes("messages.read") && /\bonNotification\b/.test(p.source),
      ),
  );
  const hasProfileHooks = $derived(
    hasActivePlugins &&
      activePlugins.some(
        (p) =>
          (p.grantedPermissions.includes("ui") || p.grantedPermissions.includes("render")) &&
          /\bonProfileRender\b/.test(p.source),
      ),
  );
  const hasLinkHooks = $derived(
    hasActivePlugins &&
      activePlugins.some(
        (p) => p.grantedPermissions.includes("ui") && /\bonLinkClick\b/.test(p.source),
      ),
  );
  const hasCopyHooks = $derived(
    hasActivePlugins &&
      activePlugins.some(
        (p) => p.grantedPermissions.includes("ui") && /\bonCopyText\b/.test(p.source),
      ),
  );

  let resetGen = 0;
  let mutationRev = 0;
  const pluginMutationQueues = new Map<string, Promise<void>>();
  let snapshotQueue: Promise<void> = Promise.resolve();

  /** Serializes snapshot-producing operations (`init`, `setSafeMode`) in FIFO order
   * so out-of-order responses cannot roll back a newer `safeMode` transition. */
  async function runSerializedSnapshotOp<T>(
    myResetGen: number,
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    const prev = snapshotQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    snapshotQueue = next;
    try {
      await prev;
      if (myResetGen !== resetGen) return undefined;
      return await fn();
    } finally {
      release();
    }
  }

  /** Serializes record-mutating IPC (`ensurePersisted -> IPC -> upsertRecord`) per plugin ID
   * while keeping `syncSandbox()` outside the queue to prevent deadlock on recursive strikes. */
  async function runSerializedPluginMutation<T>(
    id: string,
    myResetGen: number,
    fn: () => Promise<T>,
  ): Promise<T | undefined> {
    const prev = pluginMutationQueues.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    pluginMutationQueues.set(id, next);
    try {
      await prev;
      if (myResetGen !== resetGen) return undefined;
      return await fn();
    } finally {
      release();
      if (pluginMutationQueues.get(id) === next) {
        pluginMutationQueues.delete(id);
      }
    }
  }

  async function init(): Promise<void> {
    if (initialized) return;
    if (initPromise) return initPromise;
    const myResetGen = resetGen;
    initPromise = (async () => {
      busy = true;
      try {
        const applied = await runSerializedSnapshotOp(myResetGen, async () => {
          const revBefore = mutationRev;
          const snap = await api.pluginsList();
          if (myResetGen !== resetGen) return false;
          return applySnapshot(snap, myResetGen, revBefore);
        });
        if (applied && myResetGen === resetGen) initialized = true;
      } catch (err) {
        if (myResetGen !== resetGen) return;
        // Preserve any concurrent built-in mutations committed while init() was in flight;
        // default built-ins are already seeded on startup and reset().
        pushLog("warn", "core", `Не удалось загрузить плагины: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (myResetGen === resetGen) {
          busy = false;
          initPromise = null;
        }
      }
    })();
    return initPromise;
  }

  function reset(): void {
    resetGen += 1;
    syncGen += 1;
    busy = false;
    sandbox.dispose();
    ayuFilter.stop();
    ayuFilter.configure("", true);
    ayuFilterActive = false;
    ayuFilterValidationFailed = false;
    initialized = false;
    initPromise = null;
    safeMode = false;
    plugins = mergeWithBuiltins([]);
    logs = [];
    activityByPlugin = {};
    stats = {};
    registeredMenus = [];
    strikingPlugins.clear();
    pluginMutationQueues.clear();
    invalidateRenderCache();
  }

  function getDependencyStatus(requires: readonly string[], selfId = ""): PluginDependencyStatus {
    const missing: string[] = [];
    const disabled: string[] = [];
    const satisfied: string[] = [];
    for (const raw of requires) {
      const depId = raw.trim().toLowerCase();
      if (!depId || depId === selfId) continue;
      const found = plugins.find((p) => p.id === depId);
      if (!found) {
        missing.push(depId);
      } else if (!found.enabled) {
        disabled.push(depId);
      } else {
        satisfied.push(depId);
      }
    }
    return { missing, disabled, satisfied };
  }

  async function resolveDependenciesForEnable(
    requires: readonly string[],
    selfId: string,
    enableDependencies: boolean,
    visited: Set<string>,
    myResetGen: number,
  ): Promise<void> {
    if (myResetGen !== resetGen) throw new Error("Состояние плагинов было сброшено");
    if (requires.length === 0) return;
    const depStatus = getDependencyStatus(requires, selfId);
    if (depStatus.missing.length > 0) {
      throw new Error(`Отсутствуют зависимости: ${depStatus.missing.join(", ")}`);
    }
    if (depStatus.disabled.length > 0 && !enableDependencies) {
      throw new Error(`Требуется включить зависимости: ${depStatus.disabled.join(", ")}`);
    }
    for (const depId of depStatus.disabled) {
      if (myResetGen !== resetGen) throw new Error("Состояние плагинов было сброшено");
      if (visited.has(depId)) continue;
      await toggle(depId, true, { enableDependencies: true }, visited, myResetGen);
      if (myResetGen !== resetGen) throw new Error("Состояние плагинов было сброшено");
    }
  }

  async function installFromSource(
    source: string,
    grantedPermissions?: PluginPermission[],
    enable = true,
    options?: { enableDependencies?: boolean },
  ): Promise<PluginRecord> {
    const myResetGen = resetGen;
    const sha256 =
      settings.pluginBlockedHashes.length > 0 ? await computePluginSha256(source) : undefined;
    if (myResetGen !== resetGen) throw new Error("Состояние плагинов было сброшено");
    const scan = scanPluginSource(source, {
      level: settings.pluginProtectionLevel,
      blockedHashes: settings.pluginBlockedHashes,
      sha256,
    });
    if (!scan.valid) {
      throw new Error(scan.validationError || "Некорректный плагин");
    }
    if (enable && scan.manifest.requires.length > 0) {
      await resolveDependenciesForEnable(
        scan.manifest.requires,
        scan.manifest.id,
        Boolean(options?.enableDependencies),
        new Set([scan.manifest.id]),
        myResetGen,
      );
      if (myResetGen !== resetGen) throw new Error("Состояние плагинов было сброшено");
    }
    const grants = (grantedPermissions ?? scan.manifest.permissions).filter((g) =>
      g === "ui" || scan.manifest.permissions.includes(g),
    );
    const saved = await runSerializedPluginMutation(scan.manifest.id, myResetGen, async () => {
      const rec = await api.pluginsInstall({
        id: scan.manifest.id,
        name: scan.manifest.name,
        version: scan.manifest.version,
        author: scan.manifest.author,
        description: scan.manifest.description,
        permissions: scan.manifest.permissions,
        grantedPermissions: grants,
        source,
        enabled: enable,
        builtin: false,
      });
      if (myResetGen !== resetGen) return undefined;
      upsertRecord(rec);
      pushLog("info", rec.id, `Установлен плагин ${rec.name} v${rec.version}`);
      return rec;
    });
    if (!saved || myResetGen !== resetGen) {
      throw new Error("Состояние плагинов было сброшено");
    }
    await syncSandbox(myResetGen);
    return saved;
  }

  async function toggle(
    id: string,
    enabled: boolean,
    options?: { enableDependencies?: boolean },
    visited: Set<string> = new Set(),
    myResetGen = resetGen,
  ): Promise<PluginRecord> {
    if (myResetGen !== resetGen) throw new Error("Состояние плагинов было сброшено");
    if (enabled) {
      visited.add(id);
      const existing = plugins.find((p) => p.id === id);
      if (existing) {
        const violation = await checkPluginPolicy(existing);
        if (myResetGen !== resetGen) throw new Error("Состояние плагинов было сброшено");
        if (violation) {
          pushActivity(id, "sandbox", `Включение отклонено: ${violation}`);
          throw new Error(violation);
        }
        const manifest = parsePluginManifest(existing.source);
        await resolveDependenciesForEnable(
          manifest.requires,
          id,
          Boolean(options?.enableDependencies),
          visited,
          myResetGen,
        );
        if (myResetGen !== resetGen) throw new Error("Состояние плагинов было сброшено");
      }
    }
    const updated = await runSerializedPluginMutation(id, myResetGen, async () => {
      await ensurePersisted(id, myResetGen);
      if (myResetGen !== resetGen) return undefined;
      const rec = await api.pluginsToggle(id, enabled);
      if (myResetGen !== resetGen) return undefined;
      upsertRecord(rec);
      pushLog("info", id, enabled ? "Плагин включён" : "Плагин выключен");
      return rec;
    });
    if (!updated || myResetGen !== resetGen) {
      throw new Error("Состояние плагинов было сброшено");
    }
    await syncSandbox(myResetGen);
    if (myResetGen !== resetGen) {
      throw new Error("Состояние плагинов было сброшено");
    }
    return updated;
  }

  async function setPinned(id: string, pinned: boolean): Promise<PluginRecord> {
    const myResetGen = resetGen;
    const updated = await runSerializedPluginMutation(id, myResetGen, async () => {
      await ensurePersisted(id, myResetGen);
      if (myResetGen !== resetGen) return undefined;
      const rec = await api.pluginsSetPinned(id, pinned);
      if (myResetGen !== resetGen) return undefined;
      upsertRecord(rec);
      return rec;
    });
    if (!updated || myResetGen !== resetGen) {
      throw new Error("Состояние плагинов было сброшено");
    }
    return updated;
  }

  async function setGrants(id: string, grants: PluginPermission[]): Promise<PluginRecord> {
    const myResetGen = resetGen;
    const updated = await runSerializedPluginMutation(id, myResetGen, async () => {
      await ensurePersisted(id, myResetGen);
      if (myResetGen !== resetGen) return undefined;
      const rec = await api.pluginsSetGrants(id, grants);
      if (myResetGen !== resetGen) return undefined;
      upsertRecord(rec);
      pushLog("info", id, `Обновлены разрешения: ${rec.grantedPermissions.join(", ") || "нет"}`);
      pushActivity(id, "sandbox", `Разрешения: ${rec.grantedPermissions.join(", ") || "нет"}`);
      return rec;
    });
    if (!updated || myResetGen !== resetGen) {
      throw new Error("Состояние плагинов было сброшено");
    }
    await syncSandbox(myResetGen);
    return updated;
  }

  async function resetAllPermissions(id: string): Promise<PluginRecord> {
    const myResetGen = resetGen;
    const updated = await setGrants(id, ["ui"]);
    if (myResetGen === resetGen) {
      pushActivity(id, "sandbox", "Сброшены все разрешения (оставлен только UI)");
    }
    return updated;
  }

  async function setSetting(id: string, key: string, value: unknown): Promise<PluginRecord> {
    const myResetGen = resetGen;
    const updated = await runSerializedPluginMutation(id, myResetGen, async () => {
      await ensurePersisted(id, myResetGen);
      if (myResetGen !== resetGen) return undefined;
      const rec = await api.pluginsSetSetting(id, key, value);
      if (myResetGen !== resetGen) return undefined;
      upsertRecord(rec);
      return rec;
    });
    if (!updated || myResetGen !== resetGen) {
      throw new Error("Состояние плагинов было сброшено");
    }
    await syncSandbox(myResetGen);
    if (myResetGen === resetGen && isBuiltinAyuFilter(updated) && (key === "rules" || key === "caseInsensitive")) {
      await validateAyuFilter(id);
    }
    return updated;
  }

  async function resetSettings(id: string): Promise<PluginRecord> {
    const myResetGen = resetGen;
    const updated = await runSerializedPluginMutation(id, myResetGen, async () => {
      await ensurePersisted(id, myResetGen);
      if (myResetGen !== resetGen) return undefined;
      const rec = await api.pluginsResetSettings(id);
      if (myResetGen !== resetGen) return undefined;
      upsertRecord(rec);
      pushLog("info", id, "Настройки сброшены");
      return rec;
    });
    if (!updated || myResetGen !== resetGen) {
      throw new Error("Состояние плагинов было сброшено");
    }
    await syncSandbox(myResetGen);
    return updated;
  }

  async function remove(id: string): Promise<boolean> {
    const myResetGen = resetGen;
    const removed = await runSerializedPluginMutation(id, myResetGen, async () => {
      const ok = await api.pluginsRemove(id);
      if (myResetGen !== resetGen) return false;
      if (ok) {
        mutationRev += 1;
        plugins = mergeWithBuiltins(plugins.filter((p) => p.id !== id));
        if (activityByPlugin[id]) {
          const next = { ...activityByPlugin };
          delete next[id];
          activityByPlugin = next;
        }
        if (stats[id]) {
          const nextStats = { ...stats };
          delete nextStats[id];
          stats = nextStats;
        }
        pushLog("info", id, "Плагин удалён");
      }
      return ok;
    });
    if (!removed || myResetGen !== resetGen) return false;
    await syncSandbox(myResetGen);
    return true;
  }

  async function setSafeMode(nextSafeMode: boolean): Promise<void> {
    const myResetGen = resetGen;
    await runSerializedSnapshotOp(myResetGen, async () => {
      const revBefore = mutationRev;
      const snap = await api.pluginsSetSafeMode(nextSafeMode);
      if (myResetGen !== resetGen) return;
      pushLog("warn", "core", nextSafeMode ? "Включён безопасный режим плагинов" : "Безопасный режим отключён");
      await applySnapshot(snap, myResetGen, revBefore);
    });
  }

  function clearLogs(): void {
    logs = [];
  }

  function getActivity(pluginId: string): PluginActivityEntry[] {
    return activityByPlugin[pluginId] ?? [];
  }

  function clearActivity(pluginId?: string): void {
    if (!pluginId) {
      activityByPlugin = {};
      return;
    }
    if (activityByPlugin[pluginId]) {
      const next = { ...activityByPlugin };
      delete next[pluginId];
      activityByPlugin = next;
    }
  }

  async function enforceBlockedHashes(): Promise<void> {
    await syncSandbox();
  }

  async function exportBackup(): Promise<string> {
    return api.pluginsExportBackup();
  }

  async function importBackup(rawJson: string): Promise<void> {
    let payload = rawJson;
    let parsed: { safeMode?: boolean; plugins?: Array<Record<string, unknown>> } | null = null;
    try {
      const candidate = JSON.parse(rawJson);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as { safeMode?: boolean; plugins?: Array<Record<string, unknown>> };
      }
    } catch {
      // Let backend return the canonical JSON parse error.
      parsed = null;
    }
    if (parsed && Array.isArray(parsed.plugins)) {
      const sanitized: Array<Record<string, unknown>> = [];
      for (const raw of parsed.plugins) {
        if (!raw || typeof raw !== "object") continue;
        const id = typeof raw.id === "string" ? raw.id : "";
        const source = typeof raw.source === "string" ? raw.source : "";
        const canonical = isCanonicalBuiltin({ id, source });
        let enabled = raw.enabled === true;
        if (!canonical && enabled) {
          const violation = await checkPluginPolicy({ id, source, builtin: false });
          if (violation) {
            enabled = false;
            pushLog("warn", id || "backup", `Импортирован отключённым: ${violation}`);
          }
        }
        const manifest = parsePluginManifest(source);
        const allowedPerms = new Set<string>([...manifest.permissions, "ui"]);
        const grantedPermissions = Array.isArray(raw.grantedPermissions)
          ? [...new Set(raw.grantedPermissions.filter((p): p is string => typeof p === "string" && allowedPerms.has(p)))]
          : undefined;
        sanitized.push({
          ...raw,
          ...(grantedPermissions ? { grantedPermissions } : {}),
          builtin: canonical,
          enabled,
        });
      }
      payload = JSON.stringify({ ...parsed, plugins: sanitized });
    }
    const expectedGen = syncGen;
    const snap = await api.pluginsImportBackup(payload);
    if (syncGen !== expectedGen) return;
    pushLog("info", "core", `Импортирован бэкап плагинов (${snap.plugins.length})`);
    await applySnapshot(snap);
  }

  function isPluginActiveWithPermission(
    pluginId: string,
    requiredPermission: string | undefined,
    expectedSyncGen: number,
  ): boolean {
    if (safeMode || syncGen !== expectedSyncGen) return false;
    const cur = activePlugins.find((item) => item.id === pluginId);
    if (!cur || !cur.enabled) return false;
    if (requiredPermission && !cur.grantedPermissions.includes(requiredPermission)) return false;
    return true;
  }

  async function guardPluginDlp(
    p: PluginRecord,
    action: PluginDlpAction,
    text: string,
    requiredPermission?: string,
    expectedSyncGen: number = syncGen,
  ): Promise<boolean> {
    const { decision, findings } = await checkPluginOutboundDlp(p.id, p.name, action, text);
    if (!isPluginActiveWithPermission(p.id, requiredPermission, expectedSyncGen)) {
      return false;
    }
    if (findings.length === 0) return true;
    const labels = findings.map((f) => f.label).join(", ");
    if (decision === "once") {
      pushActivity(p.id, "dlp", `Разрешено один раз (${action}): ${labels}`);
      pushLog("warn", p.id, `DLP: разрешено один раз (${labels})`);
      return true;
    }
    if (decision === "disable") {
      pushActivity(p.id, "dlp", `Заблокировано и плагин отключён (${action}): ${labels}`);
      pushLog("warn", p.id, `DLP: плагин отключён при попытке утечки (${labels})`);
      try {
        await toggle(p.id, false);
      } catch {
        plugins = plugins.map((item) => (item.id === p.id ? { ...item, enabled: false } : item));
        await syncSandbox();
      }
      return false;
    }
    pushActivity(p.id, "dlp", `Заблокировано DLP (${action}): ${labels}`);
    pushLog("warn", p.id, `DLP: заблокирован вызов ${action} (${labels})`);
    return false;
  }

  async function runSendMessage(ctx: SendMessageHookCtx): Promise<SendMessageHookResult> {
    if (!hasSendHooks) return { action: "default" };
    let currentText = ctx.text;
    let lastToast: string | undefined;

    for (const p of activePlugins) {
      if (!p.grantedPermissions.includes("messages.send") || !/\bonSendMessage\b/.test(p.source)) {
        continue;
      }
      const t0 = performance.now();
      const genAtStart = syncGen;
      try {
        const res = await sandbox.callHook<SendMessageHookResult>(p.id, "onSendMessage", {
          ...ctx,
          text: currentText,
        });
        recordStat(p.id, performance.now() - t0, null);
        if (!res || !isPluginActiveWithPermission(p.id, "messages.send", genAtStart)) continue;
        if (res.toast) lastToast = String(res.toast).slice(0, 240);
        if (res.action === "cancel") {
          pushActivity(p.id, "hook", "Отправка отменена плагином", "onSendMessage");
          return { action: "cancel", toast: lastToast };
        }
        if (res.action === "modify" && typeof res.text === "string" && res.text !== currentText) {
          const allowed = await guardPluginDlp(p, "sendMessage", res.text, "messages.send", genAtStart);
          if (!allowed) continue;
          currentText = res.text;
          pushActivity(p.id, "hook", "Изменён текст исходящего сообщения", "onSendMessage");
        }
      } catch (err) {
        if (isSandboxDisposedError(err)) continue;
        const msg = err instanceof Error ? err.message : String(err);
        recordStat(p.id, performance.now() - t0, msg);
        await handleRuntimeStrike(p.id, msg);
      }
    }

    if (currentText !== ctx.text) {
      return { action: "modify", text: currentText, toast: lastToast };
    }
    return { action: "default", toast: lastToast };
  }

  async function runComposerChange(ctx: ComposerChangeHookCtx): Promise<ComposerChangeHookResult> {
    if (!hasComposerHooks) return {};
    let currentDraft = ctx.draft;
    let changed = false;
    let toast: string | undefined;

    for (const p of activePlugins) {
      if (!p.grantedPermissions.includes("messages.send") || !/\bonComposerChange\b/.test(p.source)) {
        continue;
      }
      const t0 = performance.now();
      const genAtStart = syncGen;
      try {
        const res = await sandbox.callHook<ComposerChangeHookResult>(p.id, "onComposerChange", {
          ...ctx,
          draft: currentDraft,
        });
        recordStat(p.id, performance.now() - t0, null);
        if (!res || !isPluginActiveWithPermission(p.id, "messages.send", genAtStart)) continue;
        if (res.toast) toast = String(res.toast).slice(0, 240);
        if (typeof res.setDraft === "string" && res.setDraft !== currentDraft) {
          const allowed = await guardPluginDlp(p, "insertDraft", res.setDraft, "messages.send", genAtStart);
          if (!allowed) continue;
          currentDraft = res.setDraft;
          changed = true;
          pushActivity(p.id, "hook", "Обновлён черновик композера", "onComposerChange");
        }
      } catch (err) {
        if (isSandboxDisposedError(err)) continue;
        const msg = err instanceof Error ? err.message : String(err);
        recordStat(p.id, performance.now() - t0, msg);
        await handleRuntimeStrike(p.id, msg);
      }
    }
    return { setDraft: changed ? currentDraft : undefined, toast };
  }

  async function runNotification(ctx: NotificationHookCtx): Promise<NotificationHookResult> {
    if (!hasNotificationHooks) return {};
    let title = ctx.title;
    let body = ctx.body;

    for (const p of activePlugins) {
      if (!p.grantedPermissions.includes("messages.read") || !/\bonNotification\b/.test(p.source)) {
        continue;
      }
      const genAtStart = syncGen;
      const t0 = performance.now();
      try {
        const res = await sandbox.callHook<NotificationHookResult>(p.id, "onNotification", {
          ...ctx,
          title,
          body,
        });
        const elapsed = performance.now() - t0;
        recordStat(p.id, elapsed, null);
        if (!res || !isPluginActiveWithPermission(p.id, "messages.read", genAtStart)) {
          if (res) pushActivity(p.id, "sandbox", "Отброшен устаревший результат после смены прав", "onNotification", { decision: "deny", durationMs: elapsed });
          continue;
        }
        if (res.suppress) {
          pushActivity(p.id, "hook", "Уведомление подавлено", "onNotification", { decision: "allow", durationMs: elapsed });
          return { suppress: true };
        }
        if (typeof res.title === "string" && res.title.trim()) {
          title = res.title.trim().slice(0, 120);
        }
        if (typeof res.body === "string") {
          body = res.body.slice(0, 400);
        }
      } catch (err) {
        if (isSandboxDisposedError(err)) continue;
        const msg = err instanceof Error ? err.message : String(err);
        recordStat(p.id, performance.now() - t0, msg);
        await handleRuntimeStrike(p.id, msg);
      }
    }
    return {
      title: title !== ctx.title ? title : undefined,
      body: body !== ctx.body ? body : undefined,
    };
  }

  async function runProfileRender(ctx: ProfileRenderHookCtx): Promise<ProfileRenderRow[]> {
    if (!hasProfileHooks) return [];
    const rows: ProfileRenderRow[] = [];

    for (const p of activePlugins) {
      if (
        (!p.grantedPermissions.includes("ui") && !p.grantedPermissions.includes("render")) ||
        !/\bonProfileRender\b/.test(p.source)
      ) {
        continue;
      }
      const genAtStart = syncGen;
      const t0 = performance.now();
      try {
        const res = await sandbox.callHook<ProfileRenderHookResult>(p.id, "onProfileRender", ctx);
        const elapsed = performance.now() - t0;
        recordStat(p.id, elapsed, null);
        const stillAllowed =
          isPluginActiveWithPermission(p.id, "ui", genAtStart) ||
          isPluginActiveWithPermission(p.id, "render", genAtStart);
        if (!res || !Array.isArray(res.rows) || !stillAllowed) continue;
        let added = 0;
        for (const row of res.rows.slice(0, 6)) {
          if (
            row &&
            typeof row.label === "string" &&
            row.label.trim() &&
            typeof row.value === "string" &&
            row.value.trim()
          ) {
            rows.push({
              label: row.label.trim().slice(0, 48),
              value: row.value.trim().slice(0, 200),
              copyValue:
                typeof row.copyValue === "string" && row.copyValue.trim()
                  ? row.copyValue.slice(0, 512)
                  : undefined,
              pluginId: p.id,
            });
            added += 1;
            if (rows.length >= 12) break;
          }
        }
        if (added > 0) {
          pushActivity(p.id, "hook", `Добавлено строк в профиль: ${added}`, "onProfileRender");
        }
        if (rows.length >= 12) break;
      } catch (err) {
        if (isSandboxDisposedError(err)) continue;
        const msg = err instanceof Error ? err.message : String(err);
        recordStat(p.id, performance.now() - t0, msg);
        await handleRuntimeStrike(p.id, msg);
      }
    }
    return rows;
  }

  async function verifyPluginCopy(pluginId: string | undefined, text: string): Promise<boolean> {
    if (!pluginId) return true;
    const p = plugins.find((item) => item.id === pluginId);
    if (!p || !p.enabled) return false;
    return await guardPluginDlp(p, "copyToClipboard", text);
  }

  async function runLinkClick(ctx: LinkClickHookCtx): Promise<LinkClickHookResult> {
    if (!hasLinkHooks) return { action: "allow" };
    let currentHref = ctx.href;
    let lastToast: string | undefined;

    for (const p of activePlugins) {
      if (!p.grantedPermissions.includes("ui") || !/\bonLinkClick\b/.test(p.source)) {
        continue;
      }
      const t0 = performance.now();
      const genAtStart = syncGen;
      try {
        const res = await sandbox.callHook<LinkClickHookResult>(p.id, "onLinkClick", {
          ...ctx,
          href: currentHref,
        });
        recordStat(p.id, performance.now() - t0, null);
        if (!res || !isPluginActiveWithPermission(p.id, "ui", genAtStart)) continue;
        if (res.toast) lastToast = String(res.toast).slice(0, 240);
        if (res.action === "block") {
          pushActivity(p.id, "hook", "Переход по ссылке заблокирован", "onLinkClick");
          return { action: "block", toast: lastToast };
        }
        if (res.action === "rewrite" && typeof res.href === "string" && res.href !== currentHref) {
          const nextHref = res.href.trim();
          if (!SAFE_REWRITE_URL_RE.test(nextHref)) {
            pushActivity(p.id, "sandbox", "Отклонена небезопасная подмена схемы ссылки", "onLinkClick");
            continue;
          }
          let decodedHref = nextHref;
          for (let pass = 0; pass < 3; pass += 1) {
            try {
              const once = decodeURIComponent(decodedHref);
              if (once === decodedHref) break;
              decodedHref = once;
            } catch {
              // Malformed percent-encoding: scan best-effort decoded URL.
              break;
            }
          }
          const dlpSample = decodedHref === nextHref ? nextHref : `${nextHref}\n${decodedHref}`;
          const allowed = await guardPluginDlp(p, "sendMessage", dlpSample, "ui", genAtStart);
          if (!allowed) continue;
          currentHref = nextHref;
          pushActivity(p.id, "hook", "Ссылка переписана плагином", "onLinkClick");
        }
      } catch (err) {
        if (isSandboxDisposedError(err)) continue;
        const msg = err instanceof Error ? err.message : String(err);
        recordStat(p.id, performance.now() - t0, msg);
        await handleRuntimeStrike(p.id, msg);
      }
    }

    if (currentHref !== ctx.href) {
      return { action: "rewrite", href: currentHref, toast: lastToast };
    }
    return { action: "allow", toast: lastToast };
  }

  async function runCopyText(ctx: CopyTextHookCtx): Promise<CopyTextHookResult> {
    if (!hasCopyHooks) return { action: "allow" };
    let currentText = ctx.text;
    let lastToast: string | undefined;

    const opGen = syncGen;
    for (const p of [...activePlugins]) {
      if (!isPluginActiveWithPermission(p.id, "ui", opGen) || !/\bonCopyText\b/.test(p.source)) {
        continue;
      }
      const t0 = performance.now();
      try {
        const res = await sandbox.callHook<CopyTextHookResult>(p.id, "onCopyText", {
          ...ctx,
          text: currentText,
        });
        recordStat(p.id, performance.now() - t0, null);
        if (!res || !isPluginActiveWithPermission(p.id, "ui", opGen)) continue;
        if (res.toast) lastToast = res.toast;
        if (res.action === "block") {
          pushActivity(p.id, "hook", "Копирование отменено плагином", "onCopyText");
          return { action: "block", toast: lastToast };
        }
        if (res.action === "modify" && typeof res.text === "string" && res.text !== currentText) {
          const allowed = await guardPluginDlp(p, "copyToClipboard", res.text, "ui", opGen);
          if (!allowed) continue;
          currentText = res.text;
          pushActivity(p.id, "hook", "Изменён копируемый текст", "onCopyText");
        }
      } catch (err) {
        if (isSandboxDisposedError(err)) continue;
        const msg = err instanceof Error ? err.message : String(err);
        recordStat(p.id, performance.now() - t0, msg);
        await handleRuntimeStrike(p.id, msg);
      }
    }

    if (safeMode || syncGen !== opGen) {
      return { action: "allow" };
    }
    if (currentText !== ctx.text) {
      return { action: "modify", text: currentText, toast: lastToast };
    }
    return { action: "allow", toast: lastToast };
  }

  async function runIncomingMessage(ctx: IncomingMessageHookCtx): Promise<IncomingMessageHookResult> {
    if (!hasIncomingHooks) return {};
    let hide = false;
    let reason: string | undefined;
    let toast: string | undefined;

    const opGen = syncGen;
    for (const p of [...activePlugins]) {
      if (!isPluginActiveWithPermission(p.id, "messages.read", opGen) || !/\bonIncomingMessage\b/.test(p.source)) {
        continue;
      }
      const t0 = performance.now();
      try {
        const res = await sandbox.callHook<IncomingMessageHookResult>(p.id, "onIncomingMessage", ctx);
        const elapsed = performance.now() - t0;
        recordStat(p.id, elapsed, null);
        if (!res || !isPluginActiveWithPermission(p.id, "messages.read", opGen)) continue;
        if (res.toast) toast = res.toast;
        if (res.hide) {
          hide = true;
          reason = res.reason ?? reason;
        }
      } catch (err) {
        if (isSandboxDisposedError(err)) continue;
        const msg = err instanceof Error ? err.message : String(err);
        recordStat(p.id, performance.now() - t0, msg);
        await handleRuntimeStrike(p.id, msg);
      }
    }
    if (safeMode || syncGen !== opGen) {
      return {};
    }
    return { hide, reason, toast };
  }

  function fnv1a32(input: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < input.length; i += 1) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  }

  function renderCacheKey(msg: Message, chatKind: "user" | "group" | "channel"): string {
    return `${renderGeneration}:${chatKind}:${msg.peerId}:${msg.id}:${msg.edited ? 1 : 0}:${msg.text.length}:${fnv1a32(msg.text)}`;
  }

  function getRenderDecoration(
    msg: Message,
    chatKind: "user" | "group" | "channel",
  ): RenderMessageHookResult | null {
    void renderTick;
    if (!hasRenderHooks || msg.kind === "service") return null;
    const key = renderCacheKey(msg, chatKind);
    const cached = renderCache.get(key);
    if (cached !== undefined) return cached;

    if (!pendingRenderKeys.has(key)) {
      pendingRenderKeys.add(key);
      void computeRenderDecoration(key, renderGeneration, {
        peerId: msg.peerId,
        messageId: msg.id,
        chatKind,
        text: msg.text,
        outgoing: msg.outgoing,
        kind: msg.kind,
        senderName: msg.senderName,
      });
    }
    return null;
  }

  async function computeRenderDecoration(
    key: string,
    gen: number,
    ctx: RenderMessageHookCtx,
  ): Promise<void> {
    try {
      const badges: NonNullable<RenderMessageHookResult["badges"]> = [];
      let hidden = false;
      let hideReason: string | undefined;

      for (const p of activePlugins) {
        const builtinAyu = isBuiltinAyuFilter(p);
        if (!builtinAyu && (
          !p.grantedPermissions.includes("messages.read") ||
          (!p.grantedPermissions.includes("render") && !p.grantedPermissions.includes("filters")) ||
          !/\bonRenderMessage\b/.test(p.source)
        )) {
          continue;
        }
        if (gen !== renderGeneration) return;
        const t0 = performance.now();
        try {
          let res: RenderMessageHookResult | null;
          if (builtinAyu) {
            if (!ayuFilterActive || ctx.outgoing || (ctx.chatKind === "user" && !ayuFilterConfig(p).includePrivate)) continue;
            const pattern = await ayuFilter.match(ctx.text ?? "");
            res = pattern === null ? null : { hidden: true, hideReason: `Скрыто фильтром: ${pattern}` };
          } else {
            res = await sandbox.callHook<RenderMessageHookResult>(p.id, "onRenderMessage", ctx);
          }
          recordStat(p.id, performance.now() - t0, null);
          if (gen !== renderGeneration) return;
          if (!res) continue;
          if (Array.isArray(res.badges) && p.grantedPermissions.includes("render")) {
            for (const b of res.badges.slice(0, 3)) {
              if (b && typeof b.label === "string" && b.label.trim()) {
                badges.push({ label: b.label.trim().slice(0, 24), tone: b.tone });
              }
            }
          }
          if (res.hidden && p.grantedPermissions.includes("filters")) {
            hidden = true;
            if (typeof res.hideReason === "string" && res.hideReason.trim()) {
              hideReason = res.hideReason.trim().slice(0, 160);
            }
          }
        } catch (err) {
          if (isSandboxDisposedError(err) || gen !== renderGeneration) return;
          const errMsg = err instanceof Error ? err.message : String(err);
          recordStat(p.id, performance.now() - t0, errMsg);
          await handleRuntimeStrike(p.id, errMsg);
        }
      }

      if (gen !== renderGeneration) return;
      if (renderCache.size >= MAX_RENDER_CACHE) {
        const oldest = renderCache.keys().next().value;
        if (oldest !== undefined) renderCache.delete(oldest);
      }
      renderCache.set(key, {
        badges: badges.length > 0 ? badges : undefined,
        hidden: hidden || undefined,
        hideReason,
      });
      renderTick += 1;
    } finally {
      if (gen === renderGeneration) pendingRenderKeys.delete(key);
    }
  }

  function getMenuItems(location: PluginMenuLocation): PluginMenuRegistration[] {
    if (!hasActivePlugins) return [];
    const allowedIds = new Set(
      activePlugins.filter((p) => p.grantedPermissions.includes("menus")).map((p) => p.id),
    );
    return registeredMenus.filter((m) => m.location === location && allowedIds.has(m.pluginId));
  }

  async function sanitizeActionResult(
    p: PluginRecord,
    res: PluginMenuActionResult | null,
  ): Promise<PluginMenuActionResult | null> {
    if (!res) return null;
    const out: PluginMenuActionResult = { ...res };
    if (typeof out.insertDraft === "string" && out.insertDraft.length > 0) {
      if (!p.grantedPermissions.includes("messages.send")) {
        delete out.insertDraft;
        pushActivity(p.id, "sandbox", "insertDraft требует разрешения messages.send", "onMenuAction");
      } else {
        const ok = await guardPluginDlp(p, "insertDraft", out.insertDraft, "messages.send");
        if (!ok) delete out.insertDraft;
      }
    }
    if (typeof out.copyText === "string" && out.copyText.length > 0) {
      if (!p.grantedPermissions.includes("ui")) {
        delete out.copyText;
        pushActivity(p.id, "sandbox", "copyText требует разрешения ui", "onMenuAction");
      } else {
        const ok = await guardPluginDlp(p, "copyToClipboard", out.copyText, "ui");
        if (!ok) delete out.copyText;
      }
    }
    return out;
  }

  async function invokeMenuItem(
    pluginId: string,
    menuId: string,
    ctx: PluginMenuActionCtx,
  ): Promise<PluginMenuActionResult | null> {
    const p = activePlugins.find((item) => item.id === pluginId);
    if (!p || !p.grantedPermissions.includes("menus")) return null;
    const scopedCtx: PluginMenuActionCtx = p.grantedPermissions.includes("messages.read")
      ? ctx
      : {
          peerId: ctx.peerId,
          messageId: ctx.messageId,
          chatKind: ctx.chatKind,
          slot: ctx.slot,
        };
    const genAtStart = syncGen;
    const t0 = performance.now();
    try {
      const res = await sandbox.callHook<PluginMenuActionResult>(pluginId, "onMenuAction", menuId, scopedCtx);
      const elapsed = performance.now() - t0;
      recordStat(pluginId, elapsed, null);
      if (!isPluginActiveWithPermission(pluginId, "menus", genAtStart)) {
        pushActivity(pluginId, "sandbox", `Действие меню отклонено (права изменены): ${menuId}`, "onMenuAction", { decision: "deny", durationMs: elapsed });
        return null;
      }
      pushActivity(pluginId, "hook", `Действие меню: ${menuId}`, "onMenuAction", { decision: "allow", durationMs: elapsed });
      return await sanitizeActionResult(p, res);
    } catch (err) {
      if (isSandboxDisposedError(err)) return null;
      const msg = err instanceof Error ? err.message : String(err);
      recordStat(pluginId, performance.now() - t0, msg);
      await handleRuntimeStrike(pluginId, msg);
      return null;
    }
  }

  async function getPluginSettingsSchema(id: string): Promise<PluginSettingItem[]> {
    if (safeMode) return [];
    const record = plugins.find((p) => p.id === id);
    if (!record) return [];
    if (isBuiltinAyuFilter(record)) return AYU_FILTER_SETTINGS;
    const violation = await checkPluginPolicy(record);
    if (violation) return [];
    // If plugin is active in sandbox, call it directly; otherwise use a temporary read-only inspect host.
    if (record.enabled) {
      try {
        const items = await sandbox.callHook<PluginSettingItem[]>(id, "createSettings");
        return Array.isArray(items) ? items : [];
      } catch {
        return [];
      }
    }
    const tempHost = new PluginSandboxHost();
    try {
      await tempHost.syncPlugins([
        {
          id: record.id,
          source: record.source,
          grantedPermissions: toPermissions(record.grantedPermissions),
          settings: JSON.parse(JSON.stringify(record.settings ?? {})) as Record<string, unknown>,
        },
      ]);
      const items = await tempHost.callHook<PluginSettingItem[]>(id, "createSettings");
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    } finally {
      tempHost.dispose();
    }
  }

  async function invokeSettingButton(id: string, buttonId: string): Promise<PluginMenuActionResult | null> {
    const p = plugins.find((item) => item.id === id);
    if (!p?.enabled || safeMode) return null;
    const genAtStart = syncGen;
    const t0 = performance.now();
    try {
      const res = await sandbox.callHook<PluginMenuActionResult>(id, "onSettingButton", buttonId);
      const elapsed = performance.now() - t0;
      recordStat(id, elapsed, null);
      const stillActive =
        syncGen === genAtStart &&
        !safeMode &&
        plugins.some((item) => item.id === id && item.enabled);
      if (!stillActive) {
        pushActivity(id, "sandbox", `Кнопка настроек отклонена (плагин обновлён): ${buttonId}`, "onSettingButton", { decision: "deny", durationMs: elapsed });
        return null;
      }
      pushActivity(id, "hook", `Кнопка настроек: ${buttonId}`, "onSettingButton", { decision: "allow", durationMs: elapsed });
      return await sanitizeActionResult(p, res);
    } catch (err) {
      if (isSandboxDisposedError(err)) return null;
      const msg = err instanceof Error ? err.message : String(err);
      recordStat(id, performance.now() - t0, msg);
      await handleRuntimeStrike(id, msg);
      return null;
    }
  }

  return {
    get initialized() {
      return initialized;
    },
    get busy() {
      return busy;
    },
    get safeMode() {
      return safeMode;
    },
    get plugins() {
      return plugins;
    },
    get logs() {
      return logs;
    },
    get stats() {
      return stats;
    },
    get registeredMenus() {
      return registeredMenus;
    },
    get activeCount() {
      return activeCount;
    },
    get hasActivePlugins() {
      return hasActivePlugins;
    },
    get hasSendHooks() {
      return hasSendHooks;
    },
    get hasIncomingHooks() {
      return hasIncomingHooks;
    },
    get hasRenderHooks() {
      return hasRenderHooks;
    },
    get hasComposerHooks() {
      return hasComposerHooks;
    },
    get hasNotificationHooks() {
      return hasNotificationHooks;
    },
    get hasProfileHooks() {
      return hasProfileHooks;
    },
    get hasLinkHooks() {
      return hasLinkHooks;
    },
    get hasCopyHooks() {
      return hasCopyHooks;
    },
    get isWorkerAlive() {
      return sandbox.isWorkerAlive || ayuFilter.isWorkerAlive;
    },
    get ayuFilterDiagnostics() {
      return ayuFilterDiagnostics;
    },
    get ayuFilterValidationFailed() {
      return ayuFilterValidationFailed;
    },
    validateAyuFilter,
    init,
    reset,
    getDependencyStatus,
    installFromSource,
    toggle,
    setPinned,
    setGrants,
    resetAllPermissions,
    setSetting,
    resetSettings,
    remove,
    setSafeMode,
    clearLogs,
    getActivity,
    clearActivity,
    enforceBlockedHashes,
    exportBackup,
    importBackup,
    runSendMessage,
    runComposerChange,
    runIncomingMessage,
    runNotification,
    runProfileRender,
    verifyPluginCopy,
    runLinkClick,
    runCopyText,
    getRenderDecoration,
    getMenuItems,
    invokeMenuItem,
    getPluginSettingsSchema,
    invokeSettingButton,
  };
}

export const pluginEngine = createPluginEngine();
