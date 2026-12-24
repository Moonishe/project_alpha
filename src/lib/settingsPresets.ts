import { getCurrentAccountSlot } from "./ipc";
import {
  exportSettingsJson,
  getSettingsDefaultsSnapshot,
  importSettingsJson,
  settings as liveSettings,
  validateSettingsJson,
} from "./settings.svelte";
import type { Theme } from "./theme";

const PRESETS_KEY = "project_alpha.settings.presets";
const LEGACY_PRESETS_KEY = "kyus.settings.presets";
const MAX_PRESETS = 20;
const SECRET_SETTING_KEYS = new Set(["groqApiKey", "llmApiKeys", "translationDeeplKey"]);
export const SAVED_PRESET_TAG = "#project_alpha_preset";
export const LEGACY_SAVED_PRESET_TAG = "#kyus_preset";
export const SAVED_SEARCH_PAGE_CAP = 100;
export const SAVED_SEARCH_MAX_PAGES = 500;

export interface SavedMessagesBackupCandidate {
  id: number;
  date: number;
  name: string;
  json: string;
}

export interface BackupSettingChange {
  key: string;
  from: unknown;
  to: unknown;
}

function presetsStorageKey(slot = getCurrentAccountSlot()): string {
  return slot ? `${PRESETS_KEY}:${slot}` : PRESETS_KEY;
}

export function clearSettingsPresetsSlot(slot: string): boolean {
  if (!slot) return true;
  try {
    localStorage.removeItem(presetsStorageKey(slot));
    localStorage.removeItem(`${LEGACY_PRESETS_KEY}:${slot}`);
    return true;
  } catch {
    return false;
  }
}

export type SettingsPreset = {
  id: string;
  name: string;
  createdAt: number;
  json: string;
};

function sanitizePresetName(name: string): string {
  return name.trim().replace(/\s+/g, " ").slice(0, 48);
}

function stripDeviceWallpaperAsset(json: string): { json: string; changed: boolean } {
  try {
    const parsed = JSON.parse(json) as { settings?: unknown };
    if (!parsed.settings || typeof parsed.settings !== "object" || Array.isArray(parsed.settings)) {
      return { json, changed: false };
    }
    const settings = parsed.settings as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(settings, "chatWallpaperCustom")) {
      return { json, changed: false };
    }
    // The wallpaper bytes are device-local and already live in IndexedDB. Keep
    // the preset's `custom` selection, while importSettingsJson preserves the
    // current IndexedDB-backed asset when this field is absent.
    const { chatWallpaperCustom: _deviceAsset, ...portableSettings } = settings;
    parsed.settings = portableSettings;
    return { json: JSON.stringify(parsed, null, 2), changed: true };
  } catch {
    return { json, changed: false };
  }
}

function parsePresetsList(rawJson: string | null, onSanitized?: () => void): SettingsPreset[] {
  if (!rawJson) return [];
  const raw = JSON.parse(rawJson);
  if (!Array.isArray(raw)) return [];
  const out: SettingsPreset[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as SettingsPreset).id === "string" &&
      typeof (item as SettingsPreset).name === "string" &&
      typeof (item as SettingsPreset).json === "string"
    ) {
      const presetJson = (item as SettingsPreset).json;
      const sanitized = stripDeviceWallpaperAsset(presetJson);
      if (sanitized.changed) onSanitized?.();
      out.push({
        id: (item as SettingsPreset).id,
        name: sanitizePresetName((item as SettingsPreset).name) || "Пресет",
        createdAt:
          typeof (item as SettingsPreset).createdAt === "number"
            ? (item as SettingsPreset).createdAt
            : 0,
        json: sanitized.json,
      });
      if (out.length >= MAX_PRESETS) break;
    }
  }
  return out;
}

export function listSettingsPresets(slot = getCurrentAccountSlot()): SettingsPreset[] {
  try {
    return readPresets(slot);
  } catch {
    return [];
  }
}

// A failed read must never become an empty list for a subsequent write.
function readPresets(slot: string): SettingsPreset[] {
  try {
    const key = presetsStorageKey(slot);
    const stored = localStorage.getItem(key);
    let sanitizedWallpaper = false;
    if (slot && stored === null) {
      const legacyCandidates = [`${LEGACY_PRESETS_KEY}:${slot}`, PRESETS_KEY, LEGACY_PRESETS_KEY];
      for (const candidate of legacyCandidates) {
        const legacy = parsePresetsList(localStorage.getItem(candidate), () => { sanitizedWallpaper = true; });
        if (legacy.length > 0) {
          try {
            localStorage.setItem(key, JSON.stringify(legacy));
            localStorage.removeItem(candidate);
          } catch {
            // Storage full or disabled; still return parsed legacy presets cleanly.
          }
          return legacy;
        }
      }
      return [];
    }
    const presets = parsePresetsList(stored, () => { sanitizedWallpaper = true; });
    if (sanitizedWallpaper) {
      try {
        localStorage.setItem(key, JSON.stringify(presets));
      } catch {
        // The in-memory list is still safe to return if storage is read-only.
      }
    }
    return presets;
  } catch {
    throw new Error("Не удалось прочитать пресеты настроек");
  }
}

function writePresets(list: SettingsPreset[], slot = getCurrentAccountSlot()): void {
  try {
    localStorage.setItem(presetsStorageKey(slot), JSON.stringify(list.slice(0, MAX_PRESETS)));
  } catch {
    throw new Error("Не удалось сохранить изменения в списке пресетов");
  }
}

/** Saves current settings (always secret-redacted) as a named preset. */
export function saveSettingsPreset(name: string, theme?: Theme, slot = getCurrentAccountSlot()): SettingsPreset {
  const cleanName = sanitizePresetName(name);
  if (!cleanName) {
    throw new Error("Введите название пресета");
  }
  const parsed = JSON.parse(exportSettingsJson(true, theme, slot, true)) as {
    schemaVersion: number;
    themeIncluded: boolean;
    theme?: Theme;
    settings: Record<string, unknown>;
  };
  for (const key of SECRET_SETTING_KEYS) delete parsed.settings[key];
  // Custom wallpaper bytes live in IndexedDB and are device-local. The importer
  // preserves the existing local asset when the preset omits this field.
  delete parsed.settings.chatWallpaperCustom;
  const json = JSON.stringify(parsed, null, 2);
  const list = readPresets(slot);
  const existingIdx = list.findIndex(
    (p) => p.name.toLocaleLowerCase() === cleanName.toLocaleLowerCase(),
  );
  if (existingIdx < 0 && list.length >= MAX_PRESETS) {
    throw new Error(`Уже есть ${MAX_PRESETS} пресетов. Удалите один или обновите существующий`);
  }
  const preset: SettingsPreset = {
    id: existingIdx >= 0 ? list[existingIdx].id : `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: cleanName,
    createdAt: Date.now(),
    json,
  };
  const next = existingIdx >= 0
    ? [preset, ...list.filter((_, i) => i !== existingIdx)]
    : [preset, ...list];
  writePresets(next.slice(0, MAX_PRESETS), slot);
  return preset;
}

export function applySettingsPreset(id: string, applyTheme?: (theme: Theme | undefined) => void, slot = getCurrentAccountSlot()): SettingsPreset {
  const found = readPresets(slot).find((p) => p.id === id);
  if (!found) {
    throw new Error("Пресет не найден");
  }
  const theme = importSettingsJson(found.json, { slot });
  applyTheme?.(theme);
  return found;
}

export function deleteSettingsPreset(id: string, slot = getCurrentAccountSlot()): SettingsPreset[] {
  const next = readPresets(slot).filter((p) => p.id !== id);
  writePresets(next, slot);
  return next;
}

/**
 * Formats a compact secret-redacted delta settings backup message for Telegram
 * Saved Messages (only non-default keys are serialized so it fits easily inside
 * Telegram's 4096-character limit without external bots).
 */
export function buildSavedMessagesBackupPayload(
  presetName = "project_alpha", includeTheme = true, theme?: Theme, slot = getCurrentAccountSlot(),
): string {
  const cleanName = sanitizePresetName(presetName) || "project_alpha";
  const parsed = JSON.parse(exportSettingsJson(includeTheme, theme, slot, true)) as {
    schemaVersion: number;
    themeIncluded: boolean;
    theme?: Theme;
    settings: Record<string, unknown>;
  };
  const defaults = getSettingsDefaultsSnapshot();
  const delta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed.settings)) {
    if (SECRET_SETTING_KEYS.has(k) || k === "photoPickerCustomFolders" || k === "chatWallpaperCustom") continue;
    // Wallpaper defaults also carry intent: omitting "none" or the standard
    // opacity makes importSettingsJson preserve the recipient's current value.
    if (k === "chatWallpaperPattern" || k === "chatWallpaperOpacity" || JSON.stringify(v) !== JSON.stringify(defaults[k])) {
      delta[k] = v;
    }
  }
  const envelope = {
    schemaVersion: parsed.schemaVersion,
    themeIncluded: parsed.themeIncluded,
    theme: parsed.theme,
    name: cleanName,
    settings: delta,
  };
  const compact = JSON.stringify(envelope);
  const text = `${SAVED_PRESET_TAG} ${cleanName}\n${compact}`;
  if (text.length > 4096) {
    throw new Error("Размер бэкапа превышает лимит сообщения Telegram (4096 символов)");
  }
  return text;
}

/** Extracts and validates a Saved Messages settings backup payload from message text. */
export function parseSavedMessagesBackupPayload(text: string): { name: string; json: string } {
  const nl = text.indexOf("\n");
  const tail = nl >= 0 ? text.slice(nl + 1).trim() : "";
  const idx = tail.indexOf("{");
  const raw = idx >= 0 ? tail.slice(idx).trim() : (() => {
    const fallback = text.indexOf("{");
    return fallback >= 0 ? text.slice(fallback).trim() : "";
  })();
  if (!raw) {
    throw new Error("В сообщении нет данных пресета project_alpha");
  }
  let parsed: {
    schemaVersion?: unknown;
    themeIncluded?: unknown;
    theme?: unknown;
    name?: unknown;
    settings?: unknown;
  };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Некорректный JSON пресета");
  }
  if (parsed.schemaVersion !== 1 || !parsed.settings || typeof parsed.settings !== "object" || Array.isArray(parsed.settings)) {
    throw new Error("Неизвестный формат пресета project_alpha");
  }
  const header = text.split(/\r?\n/, 1)[0] ?? "";
  const tagged = [SAVED_PRESET_TAG, LEGACY_SAVED_PRESET_TAG].some((tag) =>
    header.startsWith(`${tag} `) && header.slice(tag.length + 1).trim().length > 0,
  );
  if (!tagged) {
    throw new Error("В сообщении нет данных пресета project_alpha");
  }
  // The exact first-line tag also allows a legacy backup with an empty delta;
  // casual notes containing a tag later in the body never reach this point.
  const { photoPickerCustomFolders: _deviceFolders, chatWallpaperCustom: _deviceWallpaper, ...portable } = parsed.settings as Record<string, unknown>;
  const name =
    typeof parsed.name === "string" && parsed.name.trim()
      ? sanitizePresetName(parsed.name)
      : "Избранное";
  return {
    name,
    json: JSON.stringify({
      schemaVersion: 1,
      themeIncluded: parsed.themeIncluded !== false,
      theme: parsed.theme === "dark" || parsed.theme === "light" ? parsed.theme : undefined,
      delta: true,
      settings: portable,
    }),
  };
}

/**
 * Selects the newest valid Saved Messages backup candidate from a page of
 * messages. Compares message IDs BEFORE parsing or running full schema
 * validation so older records never incur redundant validations.
 */
export function selectLatestBackupCandidate(
  messages: readonly { id: number; date?: number; text: string }[],
  currentBest: SavedMessagesBackupCandidate | null,
  validate: (json: string) => void = validateSettingsJson,
): SavedMessagesBackupCandidate | null {
  let best = currentBest;
  const sorted = [...messages].sort((a, b) => b.id - a.id);
  for (const message of sorted) {
    if (best && message.id <= best.id) break;
    try {
      const parsed = parseSavedMessagesBackupPayload(message.text);
      validate(parsed.json);
      best = {
        id: message.id,
        date: typeof message.date === "number" && Number.isFinite(message.date) ? message.date : 0,
        name: parsed.name,
        json: parsed.json,
      };
      // Sorted descending by ID: no remaining message on this page can beat best.id.
      break;
    } catch {
      // Skip casual notes and incompatible candidates.
    }
  }
  return best;
}

/** Formats a Unix timestamp (seconds) for display in the preset restore UI. */
export function formatBackupDate(unixSeconds: number | undefined): string {
  if (!unixSeconds || !Number.isFinite(unixSeconds) || unixSeconds <= 0) return "";
  try {
    return new Date(unixSeconds * 1000).toLocaleString("ru-RU", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

const PREVIEW_SKIP_KEYS = new Set(["groqApiKey", "photoPickerCustomFolders", "chatWallpaperCustom"]);

// Must match the security keys preserved by `importSettingsJson` when `includeSecurity` is false/unset.
const PREVIEW_SECURITY_KEYS = new Set([
  "pluginProtectionLevel",
  "pluginBlockedHashes",
  "adBlockEnabled",
  "hideBotsInBlacklist",
  "linkGuardMode",
  "linkGuardAllowlist",
  "scamRegistryEnabled",
  "hidePhoneMode",
  "streamerMode",
  "zalgoFilter",
]);

// Must match `BACKUP_APPEARANCE_KEYS` preserved by `importSettingsJson` when `themeIncluded === false`.
const PREVIEW_APPEARANCE_KEYS = new Set([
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
]);

/**
 * Computes a read-only preview of settings that would change if `rawJson` were
 * restored right now (without mutating settings, storage, or theme).
 */
export function previewSettingsChanges(
  rawJson: string,
  options?: { theme?: Theme; slot?: string; includeSecurity?: boolean },
): { themeChange: { from: Theme; to: Theme } | null; changes: BackupSettingChange[] } {
  let parsed: { schemaVersion?: unknown; themeIncluded?: unknown; theme?: unknown; settings?: unknown };
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { themeChange: null, changes: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { themeChange: null, changes: [] };
  }
  const wrapped =
    parsed.schemaVersion === 1 &&
    Boolean(parsed.settings) &&
    typeof parsed.settings === "object" &&
    !Array.isArray(parsed.settings);
  const payload = wrapped
    ? (parsed.settings as Record<string, unknown>)
    : (parsed as Record<string, unknown>);
  const themeIncluded = wrapped ? parsed.themeIncluded !== false : false;
  const excludeAppearance = wrapped && parsed.themeIncluded === false;
  const includeSecurity = options?.includeSecurity === true;
  const targetTheme: Theme | undefined =
    themeIncluded && (parsed.theme === "dark" || parsed.theme === "light")
      ? parsed.theme
      : undefined;
  const themeChange =
    options?.theme && targetTheme && targetTheme !== options.theme
      ? { from: options.theme, to: targetTheme }
      : null;

  const current = liveSettings as unknown as Record<string, unknown>;
  const changes: BackupSettingChange[] = [];
  for (const [key, nextVal] of Object.entries(payload)) {
    if (PREVIEW_SKIP_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(current, key)) continue;
    if (!includeSecurity && PREVIEW_SECURITY_KEYS.has(key)) continue;
    if (excludeAppearance && PREVIEW_APPEARANCE_KEYS.has(key)) continue;
    const prevVal = current[key];
    if (key === "quickChatsBarPeersBySlot" && options?.slot) {
      const nextSlotPeers = (nextVal as Record<string, unknown> | null)?.[options.slot];
      const prevSlotPeers = (prevVal as Record<string, unknown> | null)?.[options.slot];
      if (!Array.isArray(nextSlotPeers)) continue;
      if (JSON.stringify(prevSlotPeers ?? []) === JSON.stringify(nextSlotPeers)) continue;
      changes.push({ key, from: prevSlotPeers ?? [], to: nextSlotPeers });
      continue;
    }
    if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue;
    changes.push({ key, from: prevVal, to: nextVal });
  }
  return { themeChange, changes };
}
