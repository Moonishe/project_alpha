import { getCurrentAccountSlot } from "./ipc";
import {
  exportSettingsJson,
  getSettingsDefaultsSnapshot,
  importSettingsJsonWithStatus,
  previewSettingsImport,
  type PersistStatus,
  type WallpaperImport,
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
  return applySettingsPresetWithStatus(id, applyTheme, slot).preset;
}

export function applySettingsPresetWithStatus(
  id: string,
  applyTheme?: (theme: Theme | undefined) => void,
  slot = getCurrentAccountSlot(),
): { preset: SettingsPreset; persistence: PersistStatus; wallpaper: WallpaperImport | null } {
  const found = readPresets(slot).find((p) => p.id === id);
  if (!found) {
    throw new Error("Пресет не найден");
  }
  const { theme, persistence, wallpaper } = importSettingsJsonWithStatus(found.json, { slot });
  applyTheme?.(theme);
  return { preset: found, persistence, wallpaper };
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

/**
 * Computes the effective read-only diff with the same normalization/defaults
 * as importSettingsJson, without mutating settings, storage or theme.
 */
export function previewSettingsChanges(
  rawJson: string,
  options?: { theme?: Theme; slot?: string; includeSecurity?: boolean },
): { themeChange: { from: Theme; to: Theme } | null; changes: BackupSettingChange[] } {
  try {
    return previewSettingsImport(rawJson, options);
  } catch {
    // Invalid backups never reach the restore offer (validated during search).
    return { themeChange: null, changes: [] };
  }
}

// In-memory per-account/method deadline: remounting settings must not bypass
// the last Telegram wait. No writes containing account identifiers to disk.
const savedSearchCooldowns = new Map<string, number>();
const savedSearchCooldownListeners = new Set<(slot: string, meId: number) => void>();

export function subscribeSavedSearchCooldown(listener: (slot: string, meId: number) => void): () => void {
  savedSearchCooldownListeners.add(listener);
  return () => { savedSearchCooldownListeners.delete(listener); };
}

function cooldownKey(slot: string, meId: number) {
  return JSON.stringify([slot, meId]);
}
export function savedSearchCooldownUntil(slot: string, meId: number, now = Date.now()): number | null {
  for (const [key, until] of savedSearchCooldowns) {
    if (until <= now) savedSearchCooldowns.delete(key);
  }
  return savedSearchCooldowns.get(cooldownKey(slot, meId)) ?? null;
}
export function rememberSavedSearchCooldown(slot: string, meId: number, waitSec: number, now = Date.now()): number {
  const current = savedSearchCooldownUntil(slot, meId, now);
  const until = Math.max(current ?? 0, now + Math.max(1, Math.ceil(waitSec)) * 1000);
  savedSearchCooldowns.set(cooldownKey(slot, meId), until);
  if (until !== current) {
    for (const listener of savedSearchCooldownListeners) listener(slot, meId);
  }
  return until;
}
export function _resetSavedSearchCooldownsForTest(): void {
  savedSearchCooldowns.clear();
}
