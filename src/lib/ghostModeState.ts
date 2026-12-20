import type { AccountPrivacyPatch, AccountPrivacyProfile, AppSettings } from "./ipc";

/**
 * Pure Ghost Mode & privacy preset state model.
 * Shared between SettingsModal / PrivacySecuritySection (W01) and
 * DialogList / Main quick-toggle + tray status (W04).
 * Zero Svelte, DOM, or Tauri dependencies.
 */

export const GHOST_TRIPLE_KEYS = [
  "ghostRead",
  "ghostTyping",
  "ghostOnline",
] as const;

export type GhostTripleKey = (typeof GHOST_TRIPLE_KEYS)[number];

export const ACCOUNT_RETENTION_KEYS = [
  "markReadAfterSend",
  "saveDeleted",
  "saveTtl",
  "cacheRemovedChats",
] as const;

export type AccountRetentionKey = (typeof ACCOUNT_RETENTION_KEYS)[number];

export const GLOBAL_ONLY_PRIVACY_KEYS = [
  "ghostStories",
  "ghostReadOnReply",
  "ghostReadOnReact",
  "ghostReadOnVoice",
  "shredBeforeDelete",
] as const;

export type GlobalOnlyPrivacyKey = (typeof GLOBAL_ONLY_PRIVACY_KEYS)[number];

export type GhostTripleFlags = Record<GhostTripleKey, boolean>;
export type AccountRetentionFlags = Record<AccountRetentionKey, boolean>;

export type GlobalOnlyFeatures = Record<GlobalOnlyPrivacyKey, boolean> & {
  theLookerEnabled: boolean;
};

export type GhostTripleState = "loading" | "off" | "partial" | "on";
export type GhostSource = "loading" | "account" | "global" | "invalid";
export type GhostToggleAction = "enable" | "disable" | "none";
export type PrivacyScope = "global" | "account";
export type PrivacyPresetId = "normal" | "stealth" | "max";
export type PrivacyPresetMatch = PrivacyPresetId | "custom";

export interface PrivacyFieldMeta<K extends string = string> {
  key: K;
  label: string;
  shortLabel: string;
  scope: PrivacyScope;
  group: "triple" | "retention" | "global";
  /** True for fields that preserve/archive messages or overwrite outgoing text. */
  sensitive: boolean;
}

export const GHOST_TRIPLE_META: { [K in GhostTripleKey]: PrivacyFieldMeta<K> } = {
  ghostRead: {
    key: "ghostRead",
    label: "Скрывать прочтение",
    shortLabel: "прочтение",
    scope: "account",
    group: "triple",
    sensitive: false,
  },
  ghostTyping: {
    key: "ghostTyping",
    label: "Скрывать набор текста",
    shortLabel: "набор",
    scope: "account",
    group: "triple",
    sensitive: false,
  },
  ghostOnline: {
    key: "ghostOnline",
    label: "Скрывать статус онлайн",
    shortLabel: "онлайн",
    scope: "account",
    group: "triple",
    sensitive: false,
  },
};

export const ACCOUNT_RETENTION_META: { [K in AccountRetentionKey]: PrivacyFieldMeta<K> } = {
  markReadAfterSend: {
    key: "markReadAfterSend",
    label: "Показывать прочтение после ответа",
    shortLabel: "прочтение после ответа",
    scope: "account",
    group: "retention",
    sensitive: false,
  },
  saveDeleted: {
    key: "saveDeleted",
    label: "Сохранять удалённые сообщения",
    shortLabel: "сохранение удалённых",
    scope: "account",
    group: "retention",
    sensitive: true,
  },
  saveTtl: {
    key: "saveTtl",
    label: "Сохранять исчезающие медиа (View-Once)",
    shortLabel: "исчезающие медиа",
    scope: "account",
    group: "retention",
    sensitive: true,
  },
  cacheRemovedChats: {
    key: "cacheRemovedChats",
    label: "Кэшировать удалённые чаты",
    shortLabel: "кэш удалённых чатов",
    scope: "account",
    group: "retention",
    sensitive: true,
  },
};

export const GLOBAL_ONLY_PRIVACY_META: { [K in GlobalOnlyPrivacyKey]: PrivacyFieldMeta<K> } = {
  ghostStories: {
    key: "ghostStories",
    label: "Скрывать просмотр историй",
    shortLabel: "истории",
    scope: "global",
    group: "global",
    sensitive: false,
  },
  ghostReadOnReply: {
    key: "ghostReadOnReply",
    label: "Читать при ответе",
    shortLabel: "чтение при ответе",
    scope: "global",
    group: "global",
    sensitive: false,
  },
  ghostReadOnReact: {
    key: "ghostReadOnReact",
    label: "Читать при реакции",
    shortLabel: "чтение при реакции",
    scope: "global",
    group: "global",
    sensitive: false,
  },
  ghostReadOnVoice: {
    key: "ghostReadOnVoice",
    label: "Читать голосовые",
    shortLabel: "чтение голосовых",
    scope: "global",
    group: "global",
    sensitive: false,
  },
  shredBeforeDelete: {
    key: "shredBeforeDelete",
    label: "Затирать свои сообщения перед удалением",
    shortLabel: "перезапись перед удалением",
    scope: "global",
    group: "global",
    sensitive: true,
  },
};

/** Exact mirror of `crate::tg::validate_slot` (`src-tauri/src/tg.rs:1193`). */
const VALID_SLOT_RE = /^[A-Za-z0-9_-]+$/;

export function isValidPrivacySlot(slot: string | null | undefined): slot is string {
  return typeof slot === "string" && VALID_SLOT_RE.test(slot);
}

function hasOwn<T extends object>(obj: T | null | undefined, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function mergeUniqueIds(a?: readonly number[], b?: readonly number[]): number[] {
  if (!a?.length && !b?.length) return [];
  return [...new Set([...(a ?? []), ...(b ?? [])])].sort((x, y) => x - y);
}

function formatHiddenList(activeKeys: readonly GhostTripleKey[]): string {
  if (activeKeys.length === 0) return "";
  if (activeKeys.length === 1) {
    const k = activeKeys[0];
    if (k === "ghostRead") return "скрыто прочтение";
    if (k === "ghostTyping") return "скрыт набор";
    return "скрыт онлайн";
  }
  const names = activeKeys.map((k) => GHOST_TRIPLE_META[k].shortLabel);
  if (names.length === 2) return `скрыты ${names[0]} и ${names[1]}`;
  return `скрыты ${names.slice(0, -1).join(", ")} и ${names[names.length - 1]}`;
}

export interface GhostModeState {
  state: GhostTripleState;
  source: GhostSource;
  validSlot: boolean;
  hasOverride: boolean;
  triple: GhostTripleFlags;
  activeCount: 0 | 1 | 2 | 3;
  activeKeys: GhostTripleKey[];
  statusLabel: string;
  statusDetail: string;
  scopeLabel: string;
  /** Accessible name describing current state + scope (safe for header button/menu). */
  ariaLabel: string;
  /** Action-oriented accessible label for the toggle switch/button. */
  actionAriaLabel: string;
  /** `true` when all 3 on, `"mixed"` when 1–2 on, `false` when 0 on / loading / invalid. */
  ariaPressed: boolean | "mixed";
  /** Matches Rust `toggle_account_ghost`: any active flag -> disable triple; none -> enable triple. */
  toggleAction: GhostToggleAction;
  toggleLabel: string;
  /** Per-account exception IDs from AppSettings (read/typing exceptions live in SQLite). */
  exceptions: {
    spoilerChatIds: number[];
  };
  /** Per-account retention/read-after-send settings kept separate from Ghost triple status. */
  retention: AccountRetentionFlags;
  /** Global-only flags that do NOT exist in `AccountPrivacyProfile`. */
  globalFeatures: GlobalOnlyFeatures;
  /** Valid other slots that have an explicit entry in `accountPrivacy`. */
  otherOverrideSlots: string[];
  /** Subset of `otherOverrideSlots` with at least one triple flag enabled. */
  otherActiveOverrideSlots: string[];
  /** Effective profile snapshot (for account writes without mutating caller data). */
  effectiveProfile: AccountPrivacyProfile | null;
}

export interface GhostModeOptions {
  theLookerEnabled?: boolean;
}

export function computeGhostModeState(
  privacy: AppSettings | null | undefined,
  slot?: string | null,
  opts?: GhostModeOptions,
): GhostModeState {
  const validSlot = isValidPrivacySlot(slot);
  const rawNonEmptyInvalid = slot !== null && slot !== undefined && slot !== "" && !validSlot;
  const emptyTriple: GhostTripleFlags = {
    ghostRead: false,
    ghostTyping: false,
    ghostOnline: false,
  };
  const emptyRetention: AccountRetentionFlags = {
    markReadAfterSend: false,
    saveDeleted: false,
    saveTtl: false,
    cacheRemovedChats: false,
  };
  const emptyGlobal: GlobalOnlyFeatures = {
    ghostStories: false,
    ghostReadOnReply: false,
    ghostReadOnReact: false,
    ghostReadOnVoice: false,
    shredBeforeDelete: false,
    theLookerEnabled: false,
  };

  if (!privacy) {
    return {
      state: "loading",
      source: "loading",
      validSlot,
      hasOverride: false,
      triple: emptyTriple,
      activeCount: 0,
      activeKeys: [],
      statusLabel: "Проверяем…",
      statusDetail: "",
      scopeLabel: "Загружаем настройки…",
      ariaLabel: "Ghost Mode: проверяем настройки",
      actionAriaLabel: "Ghost Mode: проверяем настройки",
      ariaPressed: false,
      toggleAction: "none",
      toggleLabel: "Проверяем…",
      exceptions: { spoilerChatIds: [] },
      retention: emptyRetention,
      globalFeatures: emptyGlobal,
      otherOverrideSlots: [],
      otherActiveOverrideSlots: [],
      effectiveProfile: null,
    };
  }

  const globalFeatures: GlobalOnlyFeatures = {
    ghostStories: Boolean(privacy.ghostStories),
    ghostReadOnReply: Boolean(privacy.ghostReadOnReply),
    ghostReadOnReact: Boolean(privacy.ghostReadOnReact),
    ghostReadOnVoice: Boolean(privacy.ghostReadOnVoice),
    shredBeforeDelete: Boolean(privacy.shredBeforeDelete),
    theLookerEnabled: Boolean(opts?.theLookerEnabled),
  };

  const otherOverrideSlots: string[] = [];
  const otherActiveOverrideSlots: string[] = [];
  const map = privacy.accountPrivacy;
  if (map) {
    for (const key of Object.keys(map)) {
      if (!isValidPrivacySlot(key)) continue;
      if (validSlot && key === slot) continue;
      const profile = map[key];
      if (!profile) continue;
      otherOverrideSlots.push(key);
      if (profile.ghostRead || profile.ghostTyping || profile.ghostOnline) {
        otherActiveOverrideSlots.push(key);
      }
    }
    otherOverrideSlots.sort();
    otherActiveOverrideSlots.sort();
  }

  if (rawNonEmptyInvalid) {
    return {
      state: "loading",
      source: "invalid",
      validSlot: false,
      hasOverride: false,
      triple: emptyTriple,
      activeCount: 0,
      activeKeys: [],
      statusLabel: "Неизвестный аккаунт",
      statusDetail: "Недопустимый идентификатор слота",
      scopeLabel: "Действие недоступно",
      ariaLabel: "Ghost Mode: неизвестный аккаунт",
      actionAriaLabel: "Ghost Mode: действие недоступно для неизвестного аккаунта",
      ariaPressed: false,
      toggleAction: "none",
      toggleLabel: "Недоступно",
      exceptions: { spoilerChatIds: [] },
      retention: emptyRetention,
      globalFeatures,
      otherOverrideSlots,
      otherActiveOverrideSlots,
      effectiveProfile: null,
    };
  }

  const hasOverride = validSlot && hasOwn(map, slot) && Boolean(map?.[slot]);
  const overrideProfile = hasOverride ? map![slot!] : null;
  const extraSpoilers = validSlot ? privacy.spoilerChatsBySlot?.[slot!] : undefined;
  const spoilerChatIds = mergeUniqueIds(overrideProfile?.spoilerChatIds, extraSpoilers);

  // Explicit false in an account override always wins over global true.
  const src: Pick<
    AccountPrivacyProfile,
    GhostTripleKey | AccountRetentionKey
  > = overrideProfile ?? privacy;

  const triple: GhostTripleFlags = {
    ghostRead: Boolean(src.ghostRead),
    ghostTyping: Boolean(src.ghostTyping),
    ghostOnline: Boolean(src.ghostOnline),
  };
  const retention: AccountRetentionFlags = {
    markReadAfterSend: Boolean(src.markReadAfterSend),
    saveDeleted: Boolean(src.saveDeleted),
    saveTtl: Boolean(src.saveTtl),
    cacheRemovedChats: Boolean(src.cacheRemovedChats),
  };
  const effectiveProfile: AccountPrivacyProfile = {
    ...triple,
    ...retention,
    spoilerChatIds,
  };

  const activeKeys = GHOST_TRIPLE_KEYS.filter((k) => triple[k]);
  const activeCount = activeKeys.length as 0 | 1 | 2 | 3;

  const state: GhostTripleState =
    activeCount === 0 ? "off" : activeCount === 3 ? "on" : "partial";
  const source: GhostSource = hasOverride ? "account" : "global";

  const statusLabel =
    state === "off"
      ? "Выключен"
      : state === "on"
        ? "Включён"
        : `Частично · ${activeCount} из 3`;
  const statusDetail = formatHiddenList(activeKeys);
  const scopeLabel = hasOverride ? "Для этого аккаунта" : "По умолчанию";

  const toggleAction: GhostToggleAction = activeCount > 0 ? "disable" : "enable";
  const toggleLabel =
    state === "off"
      ? "Включить все три"
      : state === "on"
        ? "Выключить все три"
        : "Выключить все три";

  const actionAriaLabel =
    state === "off"
      ? "Включить Ghost Mode"
      : state === "on"
        ? "Выключить Ghost Mode"
        : "Выключить все три опции Ghost Mode";

  const ariaLabel = statusDetail
    ? `Ghost Mode: ${statusLabel} (${statusDetail}) — ${scopeLabel}`
    : `Ghost Mode: ${statusLabel} — ${scopeLabel}`;

  const ariaPressed: boolean | "mixed" =
    state === "on" ? true : state === "partial" ? "mixed" : false;

  return {
    state,
    source,
    validSlot,
    hasOverride,
    triple,
    activeCount,
    activeKeys,
    statusLabel,
    statusDetail,
    scopeLabel,
    ariaLabel,
    actionAriaLabel,
    ariaPressed,
    toggleAction,
    toggleLabel,
    exceptions: { spoilerChatIds },
    retention,
    globalFeatures,
    otherOverrideSlots,
    otherActiveOverrideSlots,
    effectiveProfile,
  };
}

/**
 * Returns a copy of `base` with ONLY the Ghost Mode triple updated.
 * Preserves `markReadAfterSend`, retention flags, and `spoilerChatIds`.
 */
export function applyTripleToProfile(
  base: AccountPrivacyProfile,
  enabled: boolean,
): AccountPrivacyProfile {
  return {
    ...base,
    ghostRead: enabled,
    ghostTyping: enabled,
    ghostOnline: enabled,
    spoilerChatIds: [...(base.spoilerChatIds ?? [])],
  };
}

export function formatGhostToggleToast(next: GhostModeState): string {
  if (next.state === "on") {
    return next.source === "account"
      ? "Ghost Mode включён для аккаунта"
      : "Ghost Mode включён по умолчанию";
  }
  if (next.state === "off") {
    return next.source === "account"
      ? "Ghost Mode выключен для аккаунта"
      : "Ghost Mode выключен по умолчанию";
  }
  if (next.state === "partial") {
    return next.statusDetail
      ? `Ghost Mode: ${next.statusLabel.toLowerCase()} · ${next.statusDetail}`
      : `Ghost Mode: ${next.statusLabel.toLowerCase()}`;
  }
  return next.statusLabel;
}

/* -------------------------------------------------------------------------- */
/* Single-source-of-truth privacy presets & reset-to-inherit diff             */
/* -------------------------------------------------------------------------- */

export type PresetManagedKey =
  | GhostTripleKey
  | "saveDeleted"
  | "saveTtl"
  | "cacheRemovedChats"
  | "shredBeforeDelete";

export type PresetFieldValue = boolean | "leave";

export interface PrivacyPresetDef {
  id: PrivacyPresetId;
  label: string;
  description: string;
  /** Whether applying requires explicit confirmation listing every changed field. */
  requiresConfirm: boolean;
  /** Scopes where this preset is offered. */
  scopes: readonly PrivacyScope[];
  /**
   * Managed values. `"leave"` fields are neither written nor compared.
   * Note: `ghostStories` is intentionally NOT part of any preset so it is never
   * silently toggled off by "Обычный".
   */
  values: Record<PresetManagedKey, PresetFieldValue>;
}

export const PRIVACY_PRESET_DEFS: readonly PrivacyPresetDef[] = [
  {
    id: "normal",
    label: "Обычный",
    description: "Отключает тройку невидимки и сохранение удалённых/исчезающих данных.",
    requiresConfirm: false,
    scopes: ["global", "account"],
    values: {
      ghostRead: false,
      ghostTyping: false,
      ghostOnline: false,
      saveDeleted: false,
      saveTtl: false,
      cacheRemovedChats: false,
      shredBeforeDelete: false,
    },
  },
  {
    id: "stealth",
    label: "Скрытный",
    description: "Включает тройку невидимки, сохранение удалённых сообщений и кэширование чатов.",
    requiresConfirm: true,
    scopes: ["global", "account"],
    values: {
      ghostRead: true,
      ghostTyping: true,
      ghostOnline: true,
      saveDeleted: true,
      saveTtl: false,
      cacheRemovedChats: true,
      shredBeforeDelete: false,
    },
  },
  {
    id: "max",
    label: "Максимум",
    description: "Максимум защиты: невидимка, анти-удаление, сохранение View-Once и перезапись перед удалением (в общих настройках).",
    requiresConfirm: true,
    scopes: ["global", "account"],
    values: {
      ghostRead: true,
      ghostTyping: true,
      ghostOnline: true,
      saveDeleted: true,
      saveTtl: true,
      cacheRemovedChats: true,
      shredBeforeDelete: true,
    },
  },
] as const;

export const PRESET_FIELD_META: { [K in PresetManagedKey]: PrivacyFieldMeta<K> } = {
  ghostRead: GHOST_TRIPLE_META.ghostRead,
  ghostTyping: GHOST_TRIPLE_META.ghostTyping,
  ghostOnline: GHOST_TRIPLE_META.ghostOnline,
  saveDeleted: ACCOUNT_RETENTION_META.saveDeleted,
  saveTtl: ACCOUNT_RETENTION_META.saveTtl,
  cacheRemovedChats: ACCOUNT_RETENTION_META.cacheRemovedChats,
  shredBeforeDelete: GLOBAL_ONLY_PRIVACY_META.shredBeforeDelete,
};

export type PresetSnapshot = Partial<Record<PresetManagedKey, boolean>>;

export interface PrivacyFieldChange<K extends string = string> {
  key: K;
  label: string;
  shortLabel: string;
  scope: PrivacyScope;
  sensitive: boolean;
  from: boolean;
  to: boolean;
}

export function getPresetDef(id: PrivacyPresetId): PrivacyPresetDef {
  return PRIVACY_PRESET_DEFS.find((p) => p.id === id) ?? PRIVACY_PRESET_DEFS[0];
}

function keysForScope(preset: PrivacyPresetDef, scope: PrivacyScope): PresetManagedKey[] {
  return (Object.keys(preset.values) as PresetManagedKey[]).filter((key) => {
    if (preset.values[key] === "leave") return false;
    if (scope === "account" && PRESET_FIELD_META[key].scope === "global") return false;
    return true;
  });
}

/**
 * Compares EVERY managed field for the given `scope`.
 * Fields marked `"leave"` and global-only fields (when `scope === "account"`)
 * do not participate in comparison. Returns `"custom"` on any mismatch.
 */
export function computePrivacyPresetId(
  snapshot: PresetSnapshot | null | undefined,
  scope: PrivacyScope,
): PrivacyPresetMatch {
  if (!snapshot) return "custom";
  for (const preset of PRIVACY_PRESET_DEFS) {
    if (!preset.scopes.includes(scope)) continue;
    const keys = keysForScope(preset, scope);
    if (keys.every((k) => Boolean(snapshot[k]) === preset.values[k])) {
      return preset.id;
    }
  }
  return "custom";
}

/** Exact list of changes applying `presetId` in `scope` would perform. */
export function diffPrivacyPreset(
  snapshot: PresetSnapshot | null | undefined,
  presetId: PrivacyPresetId,
  scope: PrivacyScope,
): PrivacyFieldChange<PresetManagedKey>[] {
  const preset = getPresetDef(presetId);
  const changes: PrivacyFieldChange<PresetManagedKey>[] = [];
  for (const key of keysForScope(preset, scope)) {
    const target = preset.values[key];
    if (typeof target !== "boolean") continue;
    const current = Boolean(snapshot?.[key]);
    if (current !== target) {
      const meta = PRESET_FIELD_META[key];
      changes.push({
        key,
        label: meta.label,
        shortLabel: meta.shortLabel,
        scope: meta.scope,
        sensitive: meta.sensitive,
        from: current,
        to: target,
      });
    }
  }
  return changes;
}

/** Exact write list derived from `diffPrivacyPreset` (single source of truth). */
export function getPresetWrites(
  snapshot: PresetSnapshot | null | undefined,
  presetId: PrivacyPresetId,
  scope: PrivacyScope,
): Array<{ key: PresetManagedKey; value: boolean; scope: PrivacyScope }> {
  return diffPrivacyPreset(snapshot, presetId, scope).map((c) => ({
    key: c.key,
    value: c.to,
    scope: c.scope,
  }));
}

export interface ResetToDefaultDiff {
  hasOverride: boolean;
  validSlot: boolean;
  spoilerCount: number;
  changes: PrivacyFieldChange<GhostTripleKey | AccountRetentionKey>[];
}

/**
 * Exact preview of what clearing an account override (`clear_account_privacy`)
 * will change when returning to inherited global defaults.
 * Per-chat spoiler exceptions are always preserved by Rust.
 */
export function diffResetToDefault(
  privacy: AppSettings | null | undefined,
  slot: string | null | undefined,
): ResetToDefaultDiff {
  if (!privacy || !isValidPrivacySlot(slot)) {
    return { hasOverride: false, validSlot: false, spoilerCount: 0, changes: [] };
  }
  const hasOverride = hasOwn(privacy.accountPrivacy, slot) && Boolean(privacy.accountPrivacy?.[slot]);
  const overrideProfile = hasOverride ? privacy.accountPrivacy[slot] : null;
  const spoilerCount = mergeUniqueIds(
    overrideProfile?.spoilerChatIds,
    privacy.spoilerChatsBySlot?.[slot],
  ).length;
  if (!overrideProfile) {
    return { hasOverride: false, validSlot: true, spoilerCount, changes: [] };
  }
  const changes: PrivacyFieldChange<GhostTripleKey | AccountRetentionKey>[] = [];
  const allAccountKeys = [...GHOST_TRIPLE_KEYS, ...ACCOUNT_RETENTION_KEYS] as const;
  for (const key of allAccountKeys) {
    const from = Boolean(overrideProfile[key]);
    const to = Boolean(privacy[key]);
    if (from !== to) {
      const meta =
        key in GHOST_TRIPLE_META
          ? GHOST_TRIPLE_META[key as GhostTripleKey]
          : ACCOUNT_RETENTION_META[key as AccountRetentionKey];
      changes.push({
        key,
        label: meta.label,
        shortLabel: meta.shortLabel,
        scope: "account",
        sensitive: meta.sensitive,
        from,
        to,
      });
    }
  }
  return { hasOverride: true, validSlot: true, spoilerCount, changes };
}

/** Builds a `PresetSnapshot` for the selected scope from confirmed `AppSettings`. */
export function presetSnapshotFromSettings(
  privacy: AppSettings | null | undefined,
  slot: string | null | undefined,
  scope: PrivacyScope,
): PresetSnapshot | null {
  if (!privacy) return null;
  if (scope === "account" && isValidPrivacySlot(slot)) {
    const override = hasOwn(privacy.accountPrivacy, slot) ? privacy.accountPrivacy[slot] : null;
    const src = override ?? privacy;
    return {
      ghostRead: Boolean(src.ghostRead),
      ghostTyping: Boolean(src.ghostTyping),
      ghostOnline: Boolean(src.ghostOnline),
      saveDeleted: Boolean(src.saveDeleted),
      saveTtl: Boolean(src.saveTtl),
      cacheRemovedChats: Boolean(src.cacheRemovedChats),
    };
  }
  return {
    ghostRead: Boolean(privacy.ghostRead),
    ghostTyping: Boolean(privacy.ghostTyping),
    ghostOnline: Boolean(privacy.ghostOnline),
    saveDeleted: Boolean(privacy.saveDeleted),
    saveTtl: Boolean(privacy.saveTtl),
    cacheRemovedChats: Boolean(privacy.cacheRemovedChats),
    shredBeforeDelete: Boolean(privacy.shredBeforeDelete),
  };
}

/** Builds a full `AccountPrivacyProfile` applying a preset's account-scoped fields while preserving retention/spoilers not managed by the preset. */
export function applyPresetToProfile(
  base: AccountPrivacyProfile,
  presetId: PrivacyPresetId,
): AccountPrivacyProfile {
  const preset = getPresetDef(presetId);
  const next: AccountPrivacyProfile = {
    ...base,
    spoilerChatIds: [...(base.spoilerChatIds ?? [])],
  };
  for (const key of keysForScope(preset, "account")) {
    const val = preset.values[key];
    if (typeof val === "boolean" && key !== "shredBeforeDelete") {
      next[key] = val;
    }
  }
  return next;
}

/**
 * Builds an atomic `AccountPrivacyPatch` containing ONLY the account-scoped
 * fields managed by `presetId`. Never includes `markReadAfterSend`,
 * `spoilerChatIds`, or global-only fields (`shredBeforeDelete`, `ghostStories`).
 */
export function buildPresetPatch(presetId: PrivacyPresetId): AccountPrivacyPatch {
  const preset = getPresetDef(presetId);
  const patch: AccountPrivacyPatch = {};
  for (const key of keysForScope(preset, "account")) {
    const val = preset.values[key];
    if (typeof val === "boolean" && key !== "shredBeforeDelete") {
      patch[key] = val;
    }
  }
  return patch;
}

/**
 * Builds an atomic `AccountPrivacyPatch` updating ONLY the Ghost Mode triple
 * keys that currently differ from `targetEnabled`.
 */
export function buildTriplePatch(
  triple: GhostTripleFlags,
  targetEnabled: boolean,
): AccountPrivacyPatch {
  const patch: AccountPrivacyPatch = {};
  for (const key of GHOST_TRIPLE_KEYS) {
    if (triple[key] !== targetEnabled) {
      patch[key] = targetEnabled;
    }
  }
  return patch;
}

/**
 * Builds an explicit full-triple patch (`{ ghostRead: v, ghostTyping: v, ghostOnline: v }`)
 * so an explicit enable/disable intent cannot invert under a stale snapshot (G3).
 */
export function buildExplicitTriplePatch(targetEnabled: boolean): AccountPrivacyPatch {
  return {
    ghostRead: targetEnabled,
    ghostTyping: targetEnabled,
    ghostOnline: targetEnabled,
  };
}

/**
 * Builds a global privacy patch for `patch_global_privacy` (G1).
 * Note: contains ONLY preset-managed global fields (never `ghostStories`,
 * `spoilerChatIds`, or per-account `accountPrivacy` profiles).
 */
export function buildGlobalPresetPatch(presetId: PrivacyPresetId): Partial<Record<PresetManagedKey, boolean>> {
  const preset = getPresetDef(presetId);
  const patch: Partial<Record<PresetManagedKey, boolean>> = {};
  for (const key of keysForScope(preset, "global")) {
    const val = preset.values[key];
    if (typeof val === "boolean") {
      patch[key] = val;
    }
  }
  return patch;
}

/* -------------------------------------------------------------------------- */
/* G5 · Safe masked account labels (never leaks real names or Telegram IDs)   */
/* -------------------------------------------------------------------------- */

export interface PrivacyAccountLike {
  slot: string;
  name?: string | null;
  username?: string | null;
}

export function formatMaskedAccountLabel(
  slot: string,
  accounts: readonly PrivacyAccountLike[],
  streamerActive: boolean,
  fallbackDisplay?: (raw: string) => string,
  extraSlots?: readonly string[],
): string {
  // Ordered unique slots determine stable session numbering ("Аккаунт 1", "Аккаунт 2", ...).
  const orderedSlots: string[] = [];
  const seen = new Set<string>();
  const pushSlot = (s: string) => {
    if (s && !seen.has(s)) {
      seen.add(s);
      orderedSlots.push(s);
    }
  };
  for (const a of accounts) pushSlot(a.slot);
  if (extraSlots) {
    for (const s of extraSlots) pushSlot(s);
  }
  pushSlot(slot);

  const index = orderedSlots.indexOf(slot);
  const maskedLabel = index >= 0 ? `Аккаунт ${index + 1}` : "Аккаунт";

  if (streamerActive) {
    return maskedLabel;
  }

  const acc = accounts.find((a) => a.slot === slot);
  if (acc) {
    const clean = fallbackDisplay
      ? fallbackDisplay(acc.name || "")
      : (acc.name ?? "").trim();
    if (clean) return clean;
    const handle = (acc.username ?? "").replace(/^@+/, "").trim();
    if (handle) return `@${handle}`;
  }
  return maskedLabel;
}

/* -------------------------------------------------------------------------- */
/* G3 · Single authoritative Ghost Mode editor target resolver                */
/* -------------------------------------------------------------------------- */

export type GhostEditorTarget =
  | { kind: "global"; slot: null; hasOverride: false; valid: true }
  | { kind: "account"; slot: string; hasOverride: boolean; valid: boolean }
  | { kind: "loading"; slot: null; hasOverride: false; valid: false }
  | { kind: "invalid"; slot: string | null; hasOverride: false; valid: false };

/**
 * Computes the SINGLE authoritative write target for the Ghost Mode card (G3):
 * - Loading (`privacy == null`): `"loading"` (disabled).
 * - Card collapsed: ALWAYS `activeSlot` (never a previously selected dropdown account B).
 * - Card expanded + `"global"` tab (`По умолчанию`): ALWAYS `"global"` (never account A).
 * - Card expanded + `"account"` tab (`Этот аккаунт`): ALWAYS `selectedSlot`
 *   (even if `selectedSlot` currently has no override — first edit creates its profile).
 */
export function resolveGhostEditorTarget(params: {
  privacy: AppSettings | null | undefined;
  cardExpanded: boolean;
  ghostScope: PrivacyScope;
  activeSlot: string | null | undefined;
  selectedSlot: string | null | undefined;
}): GhostEditorTarget {
  const { privacy, cardExpanded, ghostScope, activeSlot, selectedSlot } = params;
  if (!privacy) {
    return { kind: "loading", slot: null, hasOverride: false, valid: false };
  }

  // Invalid non-empty slot ALWAYS fails closed even when card is expanded on "global".
  if (activeSlot && !isValidPrivacySlot(activeSlot) && !(cardExpanded && ghostScope === "account" && selectedSlot && isValidPrivacySlot(selectedSlot))) {
    return { kind: "invalid", slot: activeSlot, hasOverride: false, valid: false };
  }

  if (cardExpanded && ghostScope === "global") {
    return { kind: "global", slot: null, hasOverride: false, valid: true };
  }

  const rawSlot = cardExpanded
    ? (selectedSlot || activeSlot || "")
    : (activeSlot || "");

  if (rawSlot && !isValidPrivacySlot(rawSlot)) {
    return { kind: "invalid", slot: rawSlot, hasOverride: false, valid: false };
  }

  if (!rawSlot) {
    // No active slot in standalone/global-only contexts (e.g. unit tests with no account).
    return { kind: "global", slot: null, hasOverride: false, valid: true };
  }

  const hasOverride =
    Boolean(privacy.accountPrivacy) &&
    Object.prototype.hasOwnProperty.call(privacy.accountPrivacy, rawSlot) &&
    Boolean(privacy.accountPrivacy[rawSlot]);

  return { kind: "account", slot: rawSlot, hasOverride, valid: true };
}

/** Canonical lock key for a target (`"global"` or validated slot). */
export function ghostTargetKey(target: GhostEditorTarget): string | null {
  if (target.kind === "global") return "global";
  if (target.kind === "account") return target.slot;
  return null;
}

/* -------------------------------------------------------------------------- */
/* G2 · Bidirectional overlapping-field busy lock                             */
/* -------------------------------------------------------------------------- */

export type GhostBusyFieldMap = Record<string, Record<string, number>>;

export function addBusyFields(
  map: GhostBusyFieldMap,
  targetKey: string,
  fields: readonly string[],
): GhostBusyFieldMap {
  if (!targetKey || fields.length === 0) return map;
  const currentTarget = { ...(map[targetKey] ?? {}) };
  for (const field of fields) {
    currentTarget[field] = (currentTarget[field] ?? 0) + 1;
  }
  return { ...map, [targetKey]: currentTarget };
}

export function removeBusyFields(
  map: GhostBusyFieldMap,
  targetKey: string,
  fields: readonly string[],
): GhostBusyFieldMap {
  if (!targetKey || fields.length === 0 || !map[targetKey]) return map;
  const currentTarget = { ...map[targetKey] };
  for (const field of fields) {
    const nextCount = (currentTarget[field] ?? 0) - 1;
    if (nextCount > 0) currentTarget[field] = nextCount;
    else delete currentTarget[field];
  }
  const next = { ...map };
  if (Object.keys(currentTarget).length > 0) next[targetKey] = currentTarget;
  else delete next[targetKey];
  return next;
}

export function isFieldBusy(
  map: GhostBusyFieldMap,
  targetKey: string | null | undefined,
  field: string,
): boolean {
  if (!targetKey) return false;
  return (map[targetKey]?.[field] ?? 0) > 0;
}

export function isAnyFieldBusy(
  map: GhostBusyFieldMap,
  targetKey: string | null | undefined,
  fields: readonly string[],
): boolean {
  if (!targetKey) return false;
  const entry = map[targetKey];
  if (!entry) return false;
  return fields.some((f) => (entry[f] ?? 0) > 0);
}

export const ALL_ACCOUNT_PRIVACY_LOCK_FIELDS = [
  ...GHOST_TRIPLE_KEYS,
  ...ACCOUNT_RETENTION_KEYS,
] as const;

/** Returns field keys owned by a preset in the given scope (for G2 lock overlap). */
export function presetOwnedFields(presetId: PrivacyPresetId, scope: PrivacyScope): string[] {
  const preset = getPresetDef(presetId);
  return keysForScope(preset, scope);
}
