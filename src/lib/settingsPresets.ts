import { exportSettingsJson, getSettingsDefaultsSnapshot, importSettingsJson } from "./settings.svelte";
import type { Theme } from "./theme";

const PRESETS_KEY = "kyus.settings.presets";
const MAX_PRESETS = 20;
export const SAVED_PRESET_TAG = "#kyus_preset";

export type SettingsPreset = {
  id: string;
  name: string;
  createdAt: number;
  json: string;
};

function sanitizePresetName(name: string): string {
  return name.trim().replace(/\s+/g, " ").slice(0, 48);
}

export function listSettingsPresets(): SettingsPreset[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PRESETS_KEY) ?? "[]");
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
  } catch {
    return [];
  }
}

function writePresets(list: SettingsPreset[]): void {
  try {
    localStorage.setItem(PRESETS_KEY, JSON.stringify(list.slice(0, MAX_PRESETS)));
  } catch {
    // Storage full or disabled.
  }
}

/** Saves current settings (always secret-redacted via `exportSettingsJson`) as a named preset. */
export function saveSettingsPreset(name: string, theme?: Theme): SettingsPreset {
  const cleanName = sanitizePresetName(name);
  if (!cleanName) {
    throw new Error("Введите название пресета");
  }
  const json = exportSettingsJson(true, theme);
  const list = listSettingsPresets();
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
  writePresets(next.slice(0, MAX_PRESETS));
  return preset;
}

export function applySettingsPreset(id: string, applyTheme?: (theme: Theme | undefined) => void): SettingsPreset {
  const found = listSettingsPresets().find((p) => p.id === id);
  if (!found) {
    throw new Error("Пресет не найден");
  }
  const theme = importSettingsJson(found.json);
  applyTheme?.(theme);
  return found;
}

export function deleteSettingsPreset(id: string): SettingsPreset[] {
  const next = listSettingsPresets().filter((p) => p.id !== id);
  writePresets(next);
  return next;
}

/**
 * Formats a compact secret-redacted delta settings backup message for Telegram
 * Saved Messages (only non-default keys are serialized so it fits easily inside
 * Telegram's 4096-character limit without external bots).
 */
export function buildSavedMessagesBackupPayload(presetName = "Kyus", includeTheme = true, theme?: Theme): string {
  const cleanName = sanitizePresetName(presetName) || "Kyus";
  const parsed = JSON.parse(exportSettingsJson(includeTheme, theme)) as {
    schemaVersion: number;
    themeIncluded: boolean;
    theme?: Theme;
    settings: Record<string, unknown>;
  };
  const defaults = getSettingsDefaultsSnapshot();
  const delta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed.settings)) {
    if (k === "groqApiKey") continue;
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
    throw new Error("В сообщении нет данных пресета Kyus");
  }
  const parsed = JSON.parse(raw) as {
    schemaVersion?: unknown;
    themeIncluded?: unknown;
    theme?: unknown;
    name?: unknown;
    settings?: unknown;
  };
  if (parsed.schemaVersion !== 1 || !parsed.settings || typeof parsed.settings !== "object") {
    throw new Error("Неизвестный формат пресета Kyus");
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
