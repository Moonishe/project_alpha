import type { PluginSettingCondition, PluginSettingItem } from "./types";

const MAX_KEYS = 128;
const MAX_ROWS = 256;

function validKey(key: unknown): key is string {
  return typeof key === "string" && Boolean(key.trim()) && key.length <= 192 && [...key].length <= 96;
}

function normalizeItem(item: Record<string, unknown>): PluginSettingItem | null {
  const { type, key, id, min, max, step, rows, default: initial } = item;
  if (type === "divider") return { type };
  if (typeof item.text !== "string" || !item.text.trim()) return null;
  const text = item.text.trim().slice(0, 1024);
  const subtext = typeof item.subtext === "string" ? item.subtext.slice(0, 1024) : undefined;
  if (type === "header") return { type, text };
  if (type === "text") return { type, text, subtext };
  if (type === "button") return validKey(id) ? { type, text, id, danger: item.danger === true || undefined } : null;
  if (!validKey(key) || key.trim() !== key) return null;
  if (type === "switch") return { type, key, text, subtext, default: typeof initial === "boolean" ? initial : undefined };
  if (type === "input" || type === "textarea") {
    const placeholder = typeof item.placeholder === "string" ? item.placeholder.slice(0, 1024) : undefined;
    const value = typeof initial === "string" ? initial.slice(0, 16384) : undefined;
    return {
      type, key, text, placeholder, default: value,
      ...(type === "textarea" && typeof rows === "number" && Number.isFinite(rows) && {
        rows: Math.min(20, Math.max(1, Math.round(rows))),
      }),
    };
  }
  if (type === "slider") {
    if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(max - min) || min >= max) return null;
    return {
      type, key, text, min, max,
      step: typeof step === "number" && Number.isFinite(step) && step > 0 ? step : undefined,
      default: typeof initial === "number" && Number.isFinite(initial) ? Math.max(min, Math.min(initial, max)) : undefined,
    };
  }
  if (type === "select" && Array.isArray(item.options)) {
    const options: { value: string; label: string }[] = [];
    const seen = new Set<string>();
    for (const opt of item.options.slice(0, MAX_ROWS)) {
      if (typeof opt?.value !== "string" || seen.has(opt.value) || typeof opt.label !== "string" || !opt.label.trim()) continue;
      seen.add(opt.value);
      options.push({ value: opt.value, label: opt.label.slice(0, 256) });
    }
    if (!options.length) return null;
    return { type, key, text, options, default: typeof initial === "string" && seen.has(initial) ? initial : undefined };
  }
  return null;
}

/** Invalid controls cannot break the rest of a plugin's settings page. */
export function normalizeSettingsSchema(raw: unknown): PluginSettingItem[] {
  if (!Array.isArray(raw)) return [];
  const keys = new Set<string>();
  const buttons = new Set<string>();
  const schema: PluginSettingItem[] = [];
  for (const value of raw.slice(0, MAX_ROWS)) {
    if (!value || typeof value !== "object") continue;
    const item = normalizeItem(value);
    if (!item) continue;
    if (value.when !== undefined) {
      const { key, equals } = value.when ?? {};
      if (!validKey(key) || (typeof equals !== "string" && typeof equals !== "boolean" && !Number.isFinite(equals))) continue;
      item.when = { key, equals };
    }
    if ("key" in item) {
      if (keys.size >= MAX_KEYS || keys.has(item.key)) continue;
      keys.add(item.key);
    } else if (item.type === "button") {
      if (buttons.has(item.id)) continue;
      buttons.add(item.id);
    }
    schema.push(item);
  }
  return schema;
}

export function settingVisible(
  when: PluginSettingCondition | undefined,
  schema: PluginSettingItem[],
  settings: Record<string, unknown>,
): boolean {
  if (!when) return true;
  const control = schema.find((item) => "key" in item && item.key === when.key);
  if (!control || !("key" in control)) return false;
  const fallback = control.type === "switch" ? false : control.type === "slider" ? control.min
    : control.type === "select" ? control.options[0]?.value : "";
  const saved = Object.hasOwn(settings, when.key) ? settings[when.key] : undefined;
  return (saved ?? control.default ?? fallback) === when.equals;
}
