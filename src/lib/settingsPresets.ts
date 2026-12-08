import { getCurrentAccountSlot } from "./ipc";
import { exportSettingsJson, getSettingsDefaultsSnapshot, importSettingsJson } from "./settings.svelte";
import type { Theme } from "./theme";

const PRESETS_KEY = "project_alpha.settings.presets";
const LEGACY_PRESETS_KEY = "kyus.settings.presets";
const MAX_PRESETS = 20;
const SECRET_SETTING_KEYS = new Set(["groqApiKey", "llmApiKeys", "translationDeeplKey"]);
export const SAVED_PRESET_TAG = "#project_alpha_preset";
export const LEGACY_SAVED_PRESET_TAG = "#kyus_preset";

function presetsStorageKey(slot = getCurrentAccountSlot()): string {
  return slot ? `${PRESETS_KEY}:${slot}` : PRESETS_KEY;
}

export function clearSettingsPresetsSlot(slot: string): void {
  if (!slot) return;
  try {
    localStorage.removeItem(presetsStorageKey(slot));
    localStorage.removeItem(`${LEGACY_PRESETS_KEY}:${slot}`);
  } catch {
    // Ignore storage errors.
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

function parsePresetsList(rawJson: string | null): SettingsPreset[] {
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
      out.push({
        id: (item as SettingsPreset).id,
        name: sanitizePresetName((item as SettingsPreset).name) || "Пресет",
        createdAt:
          typeof (item as SettingsPreset).createdAt === "number"
            ? (item as SettingsPreset).createdAt
            : 0,
        json: (item as SettingsPreset).json,
      });
      if (out.length >= MAX_PRESETS) break;
    }
  }
  return out;
}

export function listSettingsPresets(slot = getCurrentAccountSlot()): SettingsPreset[] {
  try {
    const key = presetsStorageKey(slot);
    const stored = localStorage.getItem(key);
    if (slot && stored === null) {
      const legacyCandidates = [`${LEGACY_PRESETS_KEY}:${slot}`, PRESETS_KEY, LEGACY_PRESETS_KEY];
      for (const candidate of legacyCandidates) {
        const legacy = parsePresetsList(localStorage.getItem(candidate));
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
    return parsePresetsList(stored);
  } catch {
    return [];
  }
}

function writePresets(list: SettingsPreset[], slot = getCurrentAccountSlot()): void {
  try {
    localStorage.setItem(presetsStorageKey(slot), JSON.stringify(list.slice(0, MAX_PRESETS)));
  } catch {
    // Storage full or disabled.
  }
}

/** Saves current settings (always secret-redacted) as a named preset. */
export function saveSettingsPreset(name: string, theme?: Theme, slot = getCurrentAccountSlot()): SettingsPreset {
  const cleanName = sanitizePresetName(name);
  if (!cleanName) {
    throw new Error("Введите название пресета");
  }
  const parsed = JSON.parse(exportSettingsJson(true, theme)) as {
    schemaVersion: number;
    themeIncluded: boolean;
    theme?: Theme;
    settings: Record<string, unknown>;
  };
  for (const key of SECRET_SETTING_KEYS) delete parsed.settings[key];
  const json = JSON.stringify(parsed, null, 2);
  const list = listSettingsPresets(slot);
  const existingIdx = list.findIndex(
    (p) => p.name.toLocaleLowerCase() === cleanName.toLocaleLowerCase(),
  );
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
  const found = listSettingsPresets(slot).find((p) => p.id === id);
  if (!found) {
    throw new Error("Пресет не найден");
  }
  const theme = importSettingsJson(found.json);
  applyTheme?.(theme);
  return found;
}

export function deleteSettingsPreset(id: string, slot = getCurrentAccountSlot()): SettingsPreset[] {
  const next = listSettingsPresets(slot).filter((p) => p.id !== id);
  writePresets(next, slot);
  return next;
}

/**
 * Formats a compact secret-redacted delta settings backup message for Telegram
 * Saved Messages (only non-default keys are serialized so it fits easily inside
 * Telegram's 4096-character limit without external bots).
 */
export function buildSavedMessagesBackupPayload(presetName = "project_alpha", includeTheme = true, theme?: Theme): string {
  const cleanName = sanitizePresetName(presetName) || "project_alpha";
  const parsed = JSON.parse(exportSettingsJson(includeTheme, theme)) as {
    schemaVersion: number;
    themeIncluded: boolean;
    theme?: Theme;
    settings: Record<string, unknown>;
  };
  const defaults = getSettingsDefaultsSnapshot();
  const delta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed.settings)) {
    if (SECRET_SETTING_KEYS.has(k)) continue;
    if (JSON.stringify(v) !== JSON.stringify(defaults[k])) {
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
  const parsed = JSON.parse(raw) as {
    schemaVersion?: unknown;
    themeIncluded?: unknown;
    theme?: unknown;
    name?: unknown;
    settings?: unknown;
  };
  if (parsed.schemaVersion !== 1 || !parsed.settings || typeof parsed.settings !== "object") {
    throw new Error("Неизвестный формат пресета project_alpha");
  }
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
      settings: parsed.settings,
    }),
  };
}
