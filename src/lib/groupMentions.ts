/**
 * Group mention keyword expansion (e.g. typing "команда" or "all" in a group
 * expands to `@user1 @user2 ...` with per-group cooldown and Unicode boundaries).
 */

export type MentionGroup = {
  id: string;
  trigger: string;
  usernames: string[];
  cooldownSec: number;
  enabled: boolean;
  lastUsedAt?: number;
};

export type GroupMentionsConfig = {
  enabled: boolean;
  groupsOnly: boolean;
  groups: MentionGroup[];
};

export type ExpandResult = {
  text: string;
  expanded: boolean;
  triggeredIds: string[];
  config: GroupMentionsConfig;
};

const STORAGE_KEY = "oxigram.groupMentions";

const DEFAULT_CONFIG: GroupMentionsConfig = {
  enabled: true,
  groupsOnly: true,
  groups: [],
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Parses comma/whitespace-separated usernames, stripping leading `@` or `t.me/` and deduplicating. */
export function parseUsernames(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of raw.split(/[\s,;]+/)) {
    const cleaned = token
      .trim()
      .replace(/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\//i, "")
      .replace(/^(?:t\.me|telegram\.me)\//i, "")
      .replace(/^@+/, "");
    if (!/^[A-Za-z0-9_]{2,32}$/.test(cleaned)) continue;
    const lower = cleaned.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    result.push(cleaned);
  }
  return result;
}

function sanitizeGroup(raw: unknown): MentionGroup | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : "";
  const trigger = typeof obj.trigger === "string" ? obj.trigger.trim() : "";
  if (!id || !trigger) return null;

  const rawUsers = Array.isArray(obj.usernames)
    ? obj.usernames.filter((u): u is string => typeof u === "string").join(" ")
    : "";
  const usernames = parseUsernames(rawUsers);

  const cooldownSec =
    typeof obj.cooldownSec === "number" && Number.isFinite(obj.cooldownSec) && obj.cooldownSec >= 0
      ? Math.floor(obj.cooldownSec)
      : 0;
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;
  const lastUsedAt =
    typeof obj.lastUsedAt === "number" && Number.isFinite(obj.lastUsedAt) && obj.lastUsedAt >= 0
      ? obj.lastUsedAt
      : undefined;

  return {
    id,
    trigger,
    usernames,
    cooldownSec,
    enabled,
    ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
  };
}

function sanitizeConfig(raw: unknown): GroupMentionsConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_CONFIG, groups: [] };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_CONFIG.enabled;
  const groupsOnly =
    typeof obj.groupsOnly === "boolean" ? obj.groupsOnly : DEFAULT_CONFIG.groupsOnly;
  const groups: MentionGroup[] = [];
  if (Array.isArray(obj.groups)) {
    for (const item of obj.groups) {
      const clean = sanitizeGroup(item);
      if (clean) groups.push(clean);
    }
  }
  return { enabled, groupsOnly, groups };
}

/** Loads and sanitizes the saved group-mentions configuration from localStorage. */
export function loadGroupMentions(): GroupMentionsConfig {
  if (typeof localStorage === "undefined") {
    return { ...DEFAULT_CONFIG, groups: [] };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG, groups: [] };
    return sanitizeConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_CONFIG, groups: [] };
  }
}

/** Persists a sanitized copy of the group-mentions configuration to localStorage. */
export function saveGroupMentions(config: GroupMentionsConfig): void {
  if (typeof localStorage === "undefined") return;
  try {
    const clean = sanitizeConfig(config);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // Storage unavailable; ignored.
  }
}

/**
 * Expands enabled group-mention triggers in `text` using Unicode Cyrillic + Latin
 * word boundaries while skipping triggers already preceded by `@` or `/`, and
 * enforcing per-group cooldowns.
 */
export function expandGroupMentions(
  text: string,
  chatKind: string,
  config: GroupMentionsConfig,
  nowMs: number = Date.now(),
): ExpandResult {
  if (!config.enabled || !text) {
    return { text, expanded: false, triggeredIds: [], config };
  }
  if (config.groupsOnly && chatKind !== "group") {
    return { text, expanded: false, triggeredIds: [], config };
  }

  const eligible = config.groups.filter((g) => {
    if (!g.enabled || !g.trigger.trim() || g.usernames.length === 0) return false;
    if (g.cooldownSec > 0 && typeof g.lastUsedAt === "number") {
      if (nowMs - g.lastUsedAt < g.cooldownSec * 1000) return false;
    }
    return true;
  });

  if (eligible.length === 0) {
    return { text, expanded: false, triggeredIds: [], config };
  }

  // Match longer triggers first to avoid prefix shadowing.
  const sorted = [...eligible].sort((a, b) => b.trigger.trim().length - a.trigger.trim().length);
  const byTrigger = new Map<string, MentionGroup>();
  const patterns: string[] = [];

  for (const g of sorted) {
    const key = g.trigger.trim().toLowerCase();
    if (byTrigger.has(key)) continue;
    byTrigger.set(key, g);
    patterns.push(escapeRegExp(g.trigger.trim()));
  }

  const regex = new RegExp(
    `(?<![\\p{L}\\p{N}_@/])(${patterns.join("|")})(?![\\p{L}\\p{N}_])`,
    "giu",
  );

  const triggeredIds: string[] = [];
  const triggeredSet = new Set<string>();

  const nextText = text.replace(regex, (match) => {
    const group = byTrigger.get(match.toLowerCase());
    if (!group) return match;
    if (!triggeredSet.has(group.id)) {
      triggeredSet.add(group.id);
      triggeredIds.push(group.id);
    }
    return group.usernames.map((u) => `@${u.replace(/^@+/, "")}`).join(" ");
  });

  if (triggeredIds.length === 0) {
    return { text, expanded: false, triggeredIds: [], config };
  }

  const updatedConfig: GroupMentionsConfig = {
    ...config,
    groups: config.groups.map((g) =>
      triggeredSet.has(g.id) ? { ...g, lastUsedAt: nowMs } : g,
    ),
  };

  return {
    text: nextText,
    expanded: true,
    triggeredIds,
    config: updatedConfig,
  };
}
