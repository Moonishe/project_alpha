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

const STORAGE_KEY = "project_alpha.groupMentions";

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

// The editor must distinguish an absent configuration from one that cannot
// be read. The message composer can still use the empty fallback below.
export function readGroupMentions(): GroupMentionsConfig | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return { ...DEFAULT_CONFIG, groups: [] };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if ("groups" in parsed && !Array.isArray(parsed.groups)) return null;
    const clean = sanitizeConfig(parsed);
    return clean.groups.length === (parsed.groups?.length ?? 0) ? clean : null;
  } catch {
    return null;
  }
}

export function loadGroupMentions(): GroupMentionsConfig {
  return readGroupMentions() ?? { ...DEFAULT_CONFIG, groups: [] };
}

function sameGroup(a: MentionGroup, b: MentionGroup): boolean {
  return a.trigger === b.trigger && a.enabled === b.enabled && a.cooldownSec === b.cooldownSec &&
    a.usernames.length === b.usernames.length && a.usernames.every((name, i) => b.usernames[i] === name);
}

/** Apply only edited rows to the current settings. Chat updates lastUsedAt
 * independently, including while this editor is open in another window. */
export function mergeGroupMentionChanges(
  original: GroupMentionsConfig,
  edited: GroupMentionsConfig,
  current: GroupMentionsConfig,
): GroupMentionsConfig | null {
  const old = new Map(original.groups.map(g => [g.id, g]));
  const next = new Map(edited.groups.map(g => [g.id, g]));
  const latest = new Map(current.groups.map(g => [g.id, g]));
  for (const [id, before] of old) {
    const update = next.get(id);
    if (update && sameGroup(before, update)) continue;
    const saved = latest.get(id);
    if (!saved || !sameGroup(before, saved)) return null;
    if (!update) latest.delete(id);
    else latest.set(id, { ...update, lastUsedAt: saved.lastUsedAt });
  }
  for (const [id, group] of next) {
    if (old.has(id)) continue;
    if (latest.has(id)) return null;
    latest.set(id, group);
  }
  const groups = [...latest.values()];
  for (const group of groups) {
    const before = old.get(group.id);
    if (!next.has(group.id) || (before && before.trigger === next.get(group.id)?.trigger)) continue;
    if (groups.some(g => g.id !== group.id && g.trigger.toLowerCase() === group.trigger.toLowerCase())) return null;
  }
  return {
    enabled: original.enabled === edited.enabled ? current.enabled : edited.enabled,
    groupsOnly: original.groupsOnly === edited.groupsOnly ? current.groupsOnly : edited.groupsOnly,
    groups,
  };
}

/** Return the persisted value so a failed write can leave the editor untouched. */
export function saveGroupMentions(config: GroupMentionsConfig): GroupMentionsConfig | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const clean = sanitizeConfig(config);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
    return clean;
  } catch {
    return null;
  }
}

type TextRange = [number, number];

function mergeTextRanges(ranges: TextRange[]): TextRange[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: TextRange[] = [ranges[0]];
  for (let i = 1; i < ranges.length; i += 1) {
    const [start, end] = ranges[i];
    const last = out[out.length - 1];
    if (start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      out.push([start, end]);
    }
  }
  return out;
}

/**
 * Returns sorted UTF-16 ranges inside `text` that must never be rewritten by
 * group-mention keyword expansion: URLs, fenced/inline code, Markdown links,
 * and paired Markdown formatting spans.
 */
export function protectedMentionRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  const len = text.length;
  let i = 0;
  let nextCloseBracketCache = -1;
  let noMoreCloseBrackets = false;
  // Match formatting delimiters during the same scan as opaque code/link
  // spans. A literal ** or || inside inline code cannot close an outer span.
  const openFormats: { marker: string; start: number }[] = [];

  // Formatting can cross quote boundaries; protect quote lines without
  // skipping their delimiters in the scan below.
  for (const match of text.matchAll(/^>[^\n]*/gm)) {
    ranges.push([match.index, match.index + match[0].length]);
  }

  while (i < len) {
    // Fenced code blocks ```...``` or ~~~...~~~ (unclosed fence protects through EOF).
    if (text.startsWith("```", i) || text.startsWith("~~~", i)) {
      const fence = text.slice(i, i + 3);
      const close = text.indexOf(fence, i + 3);
      const end = close >= 0 ? close + 3 : len;
      ranges.push([i, end]);
      i = end;
      continue;
    }
    // Inline code with matching exact backtick-run length (CommonMark rule).
    if (text[i] === "`") {
      let ticks = 1;
      while (i + ticks < len && text[i + ticks] === "`") ticks += 1;
      let j = i + ticks;
      let closeEnd = -1;
      while (j < len) {
        if (text[j] === "`") {
          let run = 1;
          while (j + run < len && text[j + run] === "`") run += 1;
          if (run === ticks) {
            closeEnd = j + run;
            break;
          }
          j += run;
          continue;
        }
        j += 1;
      }
      if (closeEnd >= 0) {
        ranges.push([i, closeEnd]);
        i = closeEnd;
        continue;
      }
      i += ticks;
      continue;
    }
    // Markdown links / images: [label](destination) with balanced parentheses.
    // Cache next `]` position so long runs of `[` never scan quadratically.
    if (text[i] === "[") {
      if (!noMoreCloseBrackets && nextCloseBracketCache <= i) {
        // Generated link labels escape brackets and backslashes.
        let j = i + 1;
        while (j < len && text[j] !== "]") {
          if (text[j] === "\\" && j + 1 < len && /[\[\]\\]/.test(text[j + 1])) j += 2;
          else j += 1;
        }
        nextCloseBracketCache = j < len ? j : -1;
        if (nextCloseBracketCache === -1) noMoreCloseBrackets = true;
      }
      const closeBracket = noMoreCloseBrackets ? -1 : nextCloseBracketCache;
      if (closeBracket > i + 1 && text[closeBracket + 1] === "(") {
        let depth = 1;
        let j = closeBracket + 2;
        while (j < len && depth > 0) {
          if (text[j] === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (text[j] === "(") depth += 1;
          else if (text[j] === ")") depth -= 1;
          j += 1;
        }
        if (depth === 0) {
          ranges.push([i, j]);
          i = j;
          continue;
        }
      }
    }
    // Paired two-character formatting delimiters (**bold**, __italic__, ++underline++, ~~strike~~, ||spoiler||).
    const two = text.slice(i, i + 2);
    if (two === "**" || two === "__" || two === "++" || two === "~~" || two === "||") {
      const opening = openFormats.findIndex(span => span.marker === two);
      if (opening >= 0) {
        const start = openFormats[opening].start;
        // Like Rust markup::parse, close the matching span and discard any
        // still-open inner markers; completed inner spans stay protected.
        openFormats.length = opening;
        if (i > start + 2) ranges.push([start, i + 2]);
      } else {
        openFormats.push({ marker: two, start: i });
      }
      i += 2;
      continue;
    }
    i += 1;
  }

  // Raw URLs (http/https/ftp/tg/project-alpha/mailto/tel/www./t.me/telegram.me; legacy kyus:// accepted).
  const urlRe = /(?:(?:https?|ftp|tg|project-alpha|kyus):\/\/|(?:mailto|tel):|(?:www\.|t\.me\/|telegram\.me\/))[^\s<>"']+/gi;
  for (const m of text.matchAll(urlRe)) {
    const start = m.index ?? 0;
    ranges.push([start, start + m[0].length]);
  }

  return mergeTextRanges(ranges);
}

function overlapsProtected(start: number, end: number, ranges: TextRange[]): boolean {
  for (const [rs, re] of ranges) {
    if (rs >= end) break;
    if (re > start) return true;
  }
  return false;
}

const MENTION_BOUNDARY_BEFORE = "(?<![\\p{L}\\p{M}\\p{N}_@/])";
const MENTION_BOUNDARY_AFTER = "(?![\\p{L}\\p{M}\\p{N}_])";
const ALL_MENTION_RE = new RegExp(
  `${MENTION_BOUNDARY_BEFORE}@all${MENTION_BOUNDARY_AFTER}`,
  "giu",
);

/** Returns true when `text` contains a standalone `@all` outside code, links, URLs, and formatted spans. */
export function hasUnprotectedAllMention(text: string): boolean {
  if (!text || !/@all/i.test(text)) return false;
  const protectedRanges = protectedMentionRanges(text);
  ALL_MENTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ALL_MENTION_RE.exec(text)) !== null) {
    if (!overlapsProtected(m.index, m.index + m[0].length, protectedRanges)) {
      return true;
    }
  }
  return false;
}

/** Replaces the first unprotected `@all` with `replacement` and strips any remaining unprotected `@all` tokens. */
export function replaceUnprotectedAllMentions(text: string, replacement: string): string {
  if (!text) return text;
  const protectedRanges = protectedMentionRanges(text);
  let replacedFirst = false;
  return text.replace(ALL_MENTION_RE, (match, offset: number) => {
    if (overlapsProtected(offset, offset + match.length, protectedRanges)) {
      return match;
    }
    if (!replacedFirst) {
      replacedFirst = true;
      return replacement;
    }
    return "";
  });
}

/**
 * Returns the maximum remaining cooldown (in whole seconds) for any eligible
 * unprotected mention trigger found in `text`, or `0` if none are cooling down.
 */
export function findCooldownTriggerWait(
  text: string,
  chatKind: string,
  config: GroupMentionsConfig,
  nowMs: number = Date.now(),
): number {
  if (!config.enabled || !text) return 0;
  if (config.groupsOnly && chatKind !== "group") return 0;
  const protectedRanges = protectedMentionRanges(text);
  let maxWait = 0;
  for (const g of config.groups) {
    if (!g.enabled || !g.trigger.trim() || g.usernames.length === 0) continue;
    if (g.cooldownSec <= 0 || typeof g.lastUsedAt !== "number") continue;
    const remainingMs = g.cooldownSec * 1000 - (nowMs - g.lastUsedAt);
    if (remainingMs <= 0) continue;
    const re = new RegExp(
      `${MENTION_BOUNDARY_BEFORE}(${escapeRegExp(g.trigger.trim())})${MENTION_BOUNDARY_AFTER}`,
      "giu",
    );
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (!overlapsProtected(m.index, m.index + m[0].length, protectedRanges)) {
        maxWait = Math.max(maxWait, Math.ceil(remainingMs / 1000));
        break;
      }
    }
  }
  return maxWait;
}

// A reservation lasts only through the pending send or Undo countdown.
// Never persist it as a cooldown or reuse it across account generations.
const pendingMentions = new Map<string, Set<() => boolean>>();
export function groupMentionPending(id: string): boolean {
  const leases = pendingMentions.get(id);
  if (!leases) return false;
  for (const live of leases) if (!live()) leases.delete(live);
  if (!leases.size) pendingMentions.delete(id);
  return leases.size > 0;
}
export function reserveGroupMentionIds(ids: readonly string[], isCurrent: () => boolean): () => void {
  const live = () => isCurrent();
  for (const id of ids) {
    const leases = pendingMentions.get(id) ?? new Set();
    leases.add(live);
    pendingMentions.set(id, leases);
  }
  return () => {
    for (const id of ids) {
      const leases = pendingMentions.get(id);
      leases?.delete(live);
      if (leases?.size === 0) pendingMentions.delete(id);
    }
  };
}

/**
 * Stamps `lastUsedAt` for `triggeredIds` onto the latest persisted config.
 * Call ONLY after a message send has been accepted so failed sends never lock
 * retries behind cooldown.
 */
export function commitGroupMentionCooldown(
  triggeredIds: readonly string[],
  nowMs: number = Date.now(),
): GroupMentionsConfig | null {
  if (triggeredIds.length === 0) return null;
  const current = loadGroupMentions();
  const ids = new Set(triggeredIds);
  let changed = false;
  const next: GroupMentionsConfig = {
    ...current,
    groups: current.groups.map((g) => {
      if (!ids.has(g.id)) return g;
      const stamped = typeof g.lastUsedAt === "number" ? Math.max(g.lastUsedAt, nowMs) : nowMs;
      if (stamped === g.lastUsedAt) return g;
      changed = true;
      return { ...g, lastUsedAt: stamped };
    }),
  };
  return changed ? saveGroupMentions(next) : current;
}

/**
 * Expands enabled group-mention triggers in `text` using Unicode Cyrillic + Latin
 * word boundaries (including combining marks `\p{M}`) while skipping URLs,
 * formatted/code spans, triggers already preceded by `@` or `/`, and enforcing
 * per-group cooldowns.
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

  const protectedRanges = protectedMentionRanges(text);
  const regex = new RegExp(
    `${MENTION_BOUNDARY_BEFORE}(${patterns.join("|")})${MENTION_BOUNDARY_AFTER}`,
    "giu",
  );

  const triggeredIds: string[] = [];
  const triggeredSet = new Set<string>();

  const nextText = text.replace(regex, (match, _capture, offset: number) => {
    if (overlapsProtected(offset, offset + match.length, protectedRanges)) {
      return match;
    }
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
