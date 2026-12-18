import type { PluginMenuContext, PluginMenuRegistration, PluginMenuWhen, PluginPermission } from "./types";

export const PLUGIN_API_VERSION = 2;

function parseConditions(raw: unknown, location: PluginMenuRegistration["location"]): PluginMenuWhen | null {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const when: PluginMenuWhen = {};
  const fields = raw as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    const value = fields[key];
    if (key === "chatKinds" && location !== "drawer") {
      if (!Array.isArray(value) || !value.length || value.length > 3 ||
          !value.every((k) => k === "user" || k === "group" || k === "channel")) return null;
      when.chatKinds = [...new Set(value)];
    } else if (key === "kinds" && location === "message") {
      if (!Array.isArray(value) || !value.length || value.length > 32 ||
          !value.every((k) => typeof k === "string" && k.trim() && k.length <= 32)) return null;
      when.kinds = [...new Set(value)];
    } else if ((key === "outgoing" || key === "hasText") && location === "message" && typeof value === "boolean") {
      when[key] = value;
    } else {
      // A malformed condition must not accidentally broaden where the action is shown.
      return null;
    }
  }
  return when;
}

/** Shared by browser workers and the deterministic test host. First registration wins. */
export function normalizePluginMenus(
  pluginId: string,
  permissions: readonly PluginPermission[],
  rawMenus: unknown,
): PluginMenuRegistration[] {
  const out: PluginMenuRegistration[] = [];
  if (!permissions.includes("menus") || !Array.isArray(rawMenus)) return out;
  const ids = new Set<string>();
  for (let i = 0; i < Math.min(rawMenus.length, 64) && out.length < 32; i++) {
    const raw = rawMenus[i];
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || typeof raw.label !== "string") continue;
    const id = raw.id.slice(0, 64);
    const label = raw.label.trim().slice(0, 64);
    if (!id.trim() || !label) continue;
    const location = raw.location === "chat_header" || raw.location === "drawer" ? raw.location : "message";
    const key = location + ":" + id;
    if (ids.has(key)) continue;
    const when = parseConditions(raw.when, location);
    if (!when) continue;
    const hostAction = raw.hostAction;
    if (hostAction !== undefined) {
      if (hostAction !== "copySingleLine" || location !== "message" || !permissions.includes("ui") || when.hasText === false) continue;
      when.hasText = true;
    }
    ids.add(key);
    out.push({
      pluginId, id, location,
      label: hostAction ? "Копировать в одну строку" : label,
      icon: hostAction ? "copy" : typeof raw.icon === "string" ? raw.icon.slice(0, 32) : undefined,
      danger: !hostAction && Boolean(raw.danger),
      ...(hostAction && { hostAction }),
      ...(Object.keys(when).length && { when }),
    });
  }
  return out;
}

export function matchesMenuContext(when: PluginMenuWhen | undefined, context: Partial<PluginMenuContext>): boolean {
  if (!when) return true;
  return (!when.chatKinds || (context.chatKind !== undefined && when.chatKinds.includes(context.chatKind))) &&
    (!when.kinds || (context.kind !== undefined && when.kinds.includes(context.kind))) &&
    (when.hasText === undefined || context.hasText === when.hasText) &&
    (when.outgoing === undefined || context.outgoing === when.outgoing);
}
