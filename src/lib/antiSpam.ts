/**
 * Consecutive identical-message collapsing ("anti-spam") for the chat timeline.
 *
 * Preserves every collapsed message inside `parts` so quote jumps (`revealMessage`),
 * unread dividers, selection, deletion, and forwarding continue to operate on all
 * underlying message IDs seamlessly.
 */

import type { Message } from "./ipc";

export type CollapsibleTimelineItem = {
  key: number;
  first: Message;
  parts: Message[];
  text: string;
  out: boolean;
  joined: boolean;
  tail: boolean;
  spamCount?: number;
  floodCollapsed?: boolean;
};

export type SpamCollapsedItem<T extends CollapsibleTimelineItem = CollapsibleTimelineItem> = T & {
  spamCount: number;
  floodCollapsed?: boolean;
};

export type CollapseSpamOptions = {
  smartFlood?: boolean;
  isGroup?: boolean;
  /** Previous exact-only output in ID order, with no expanded runs. Chat
   * replaces text rows on edit. Never use this for mutable input rows. */
  previousExact?: readonly CollapsibleTimelineItem[];
};

const IGNORED_KINDS = new Set(["service", "poll"]);

function isIgnoredMessage(m: Message): boolean {
  if (m.deleted || m.ephemeral || m.groupedId) return true;
  if (IGNORED_KINDS.has(m.kind)) return true;
  return false;
}

function localDayKey(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

// The main pass already compares kind and sender. Normalize only the payload
// there and inspect links/entities only for otherwise matching text.
function spamPayload(m: Message): string | null {
  if (m.kind !== "text" && m.kind !== "sticker") return null;
  if (isIgnoredMessage(m)) return null;

  if (m.replyToId != null || Boolean(m.fwdName) || (m.fwdDate ?? 0) > 0) return null;
  if (m.inlineKeyboard && m.inlineKeyboard.length > 0) return null;

  const text = m.text.trim();
  const normalized = (/[^\S ]| {2}/.test(text) ? text.replace(/\s+/g, " ") : text).toLowerCase();
  if (m.kind === "text") return normalized || null;

  // Require the exact thumbnail so distinct stickers of the same size cannot collide.
  if (!m.stripped && !normalized && m.fileSize <= 0 && m.imageW <= 0 && m.imageH <= 0) {
    return null;
  }
  const thumbKey = m.stripped ? `|thumb:${m.stripped}` : "";
  return `${normalized}|${m.fileName}|${m.fileSize}|${m.imageW}x${m.imageH}${thumbKey}`;
}

/** Stable key for eligible messages across senders and kinds. */
export function spamSignature(m: Message): string | null {
  const payload = spamPayload(m);
  if (payload === null || (m.kind === "text" && hasProtectedLinkOrMention(m))) return null;
  const senderKey = m.outgoing ? "out" : `in:${m.senderId ?? "unknown"}`;
  return `${senderKey}|${m.kind}|${payload}`;
}

const FLOOD_MEDIA_KINDS = new Set(["sticker", "round", "gif"]);
const FLOOD_WINDOW_SECS = 300;
const FLOOD_MIN_COUNT = 4;

function sameSender(a: Message, b: Message): boolean {
  return a.outgoing === b.outgoing && (a.outgoing || (a.senderId ?? null) === (b.senderId ?? null));
}

function withCount<T extends CollapsibleTimelineItem>(item: T): SpamCollapsedItem<T> {
  return item.spamCount !== undefined ? (item as SpamCollapsedItem<T>) : { ...item, spamCount: 1 };
}

const URL_RE = /(?:https?:\/\/|t\.me\/|www\.)\S+/i;
const MENTION_RE = /(?:^|[\s(])@[a-zA-Z0-9_]{3,}/;

function hasProtectedLinkOrMention(m: Message): boolean {
  const entities = m.entities ?? [];
  if (
    entities.some(
      (e) =>
        e.kind === "mention" ||
        e.kind === "mentionName" ||
        e.kind === "url" ||
        e.kind === "textUrl",
    )
  ) {
    return true;
  }
  const trimmed = m.text.trim();
  return URL_RE.test(trimmed) || MENTION_RE.test(trimmed);
}

function isFloodEligible(m: Message): boolean {
  if (isIgnoredMessage(m)) return false;
  if (
    m.replyToId != null ||
    Boolean(m.fwdName) ||
    (m.fwdDate ?? 0) > 0 ||
    (m.inlineKeyboard?.length ?? 0) > 0
  ) {
    return false;
  }
  const trimmed = m.text.trim();
  if (trimmed.length > 20) return false;
  if (FLOOD_MEDIA_KINDS.has(m.kind)) {
    // Do not collapse GIFs/rounds carrying meaningful captions.
    return !hasProtectedLinkOrMention(m);
  }
  return m.kind === "text" && !!trimmed && !/\s+\S+\s/.test(trimmed) && !hasProtectedLinkOrMention(m);
}

// The flood scan already checked senders, links and other exclusions. Only
// compare payloads for runs large enough to need a choice of badge.
function identicalFlood(items: readonly CollapsibleTimelineItem[], start: number, end: number): boolean {
  const first = items[start].first;
  const payload = spamPayload(first);
  if (payload === null) return false;
  for (let k = start + 1; k < end; k++) {
    const next = items[k].first;
    if (next.kind !== first.kind || spamPayload(next) !== payload) return false;
  }
  return true;
}

/**
 * Collapses consecutive short/media flood bursts (>=4 msgs from same sender within
 * 5 min in groups, when `smartFlood`) into a single `+N` item, and collapses
 * remaining consecutive identical-signature messages on the same calendar day
 * (when `enabled`) into a `×N` item with all messages preserved in `parts`.
 */
export function collapseSpamItems<T extends CollapsibleTimelineItem>(
  items: readonly T[],
  enabled: boolean,
  expandedKeys: ReadonlySet<number>,
  options?: CollapseSpamOptions,
): SpamCollapsedItem<T>[] {
  const smartFlood = Boolean(options?.smartFlood && options?.isGroup);
  if (!enabled && !smartFlood) return items.map(withCount);

  let effectiveExpanded = expandedKeys;
  if (enabled && smartFlood && expandedKeys.size > 0) {
    const expanded = new Set(expandedKeys);
    effectiveExpanded = expanded;
    let p = 0;
    while (p < items.length) {
      const head = items[p];
      const headSig = head.parts.length === 1 ? spamSignature(head.first) : null;
      if (!headSig) {
        p += 1;
        continue;
      }
      const headDay = localDayKey(head.first.date);
      let q = p + 1;
      let anyExp = effectiveExpanded.has(head.key);
      while (q < items.length) {
        const next = items[q];
        if (next.parts.length !== 1) break;
        if (spamSignature(next.first) !== headSig) break;
        if (localDayKey(next.first.date) !== headDay) break;
        if (effectiveExpanded.has(next.key)) anyExp = true;
        q += 1;
      }
      if (anyExp && q - p > 1) {
        for (let k = p; k < q; k++) expanded.add(items[k].key);
      }
      p = q;
    }
  }

  let working: readonly T[] = items;
  const floodExpandedKeys = new Set<number>();
  if (smartFlood) {
    const flood: SpamCollapsedItem<T>[] = [];
    working = flood;
    let i = 0;
    while (i < items.length) {
      const head = items[i];
      if (i + FLOOD_MIN_COUNT > items.length || head.parts.length !== 1 ||
          !sameSender(head.first, items[i + 1].first) || !isFloodEligible(head.first)) {
        flood.push(withCount(head));
        i += 1;
        continue;
      }

      const headDay = localDayKey(head.first.date);
      let j = i + 1;
      let runExpanded = effectiveExpanded.has(head.key);
      while (j < items.length) {
        const next = items[j];
        if (next.parts.length !== 1 || !sameSender(head.first, next.first)) break;
        if (Math.abs(next.first.date - head.first.date) > FLOOD_WINDOW_SECS) break;
        if (!isFloodEligible(next.first) || localDayKey(next.first.date) !== headDay) break;
        if (effectiveExpanded.has(next.key)) runExpanded = true;
        j += 1;
      }

      const count = j - i;
      if (count < FLOOD_MIN_COUNT) {
        // Advance by 1 so a sliding flood burst starting at i+1 is not skipped.
        flood.push(withCount(head));
        i += 1;
        continue;
      }
      const allSameSig = enabled && identicalFlood(items, i, j);
      if (runExpanded || allSameSig) {
        // Pure identical-signature runs defer to exact duplicate collapse (×N badge)
        // when anti-spam is enabled; expanded flood runs remain completely uncollapsed.
        const preserveExpanded = runExpanded && !allSameSig;
        for (let k = i; k < j; k++) {
          if (preserveExpanded) floodExpandedKeys.add(items[k].key);
          flood.push(withCount(items[k]));
        }
        i = j;
      } else {
        const mergedParts: Message[] = [];
        for (let k = i; k < j; k++) {
          mergedParts.push(...items[k].parts);
        }
        const tailItem = items[j - 1];
        flood.push({
          ...head,
          parts: mergedParts,
          tail: tailItem.tail,
          spamCount: count,
          floodCollapsed: true,
        });
        i = j;
      }
    }
    if (!enabled) return flood;
  }

  // Most rows are neither spam nor members of a flood. Keep them by reference,
  // compare dates only for equal signatures, and carry the first mismatch into
  // the next run. Signatures never outlive this pass (sticker previews can be freed).
  const out: SpamCollapsedItem<T>[] = [];
  const previous = smartFlood ? undefined : options?.previousExact;
  let cursor = 0;
  let signature: string | null | undefined;
  for (let i = 0; i < working.length;) {
    const head = working[i];
    let j = i + 1;
    let runExpanded = effectiveExpanded.has(head.key);
    if (!head.floodCollapsed && !floodExpandedKeys.has(head.key) && head.parts.length === 1) {
      let headSig = signature;
      let headDay: string | undefined;
      signature = undefined;
      while (j < working.length) {
        const next = working[j];
        if (next.floodCollapsed || floodExpandedKeys.has(next.key) || next.parts.length !== 1 ||
            next.first.kind !== head.first.kind || !sameSender(head.first, next.first)) break;
        // Two unchanged, separate text rows already failed this comparison.
        // Match by identity on both sides, including after a prepend or trim.
        // Stickers are excluded because offscreen thumbnails can be released in place.
        if (previous && j === i + 1 && head.first.kind === "text") {
          while (cursor < previous.length && previous[cursor].key < head.key) cursor++;
          if (previous[cursor] === head && previous[cursor + 1] === next) break;
        }
        if (headSig === undefined) headSig = spamPayload(head.first);
        if (headSig === null) break;
        signature = spamPayload(next.first);
        if (signature !== headSig) break;
        if (head.first.kind === "text" &&
            ((j === i + 1 && hasProtectedLinkOrMention(head.first)) || hasProtectedLinkOrMention(next.first))) break;
        headDay ??= localDayKey(head.first.date);
        if (localDayKey(next.first.date) !== headDay) break;
        if (effectiveExpanded.has(next.key)) runExpanded = true;
        signature = undefined;
        j++;
      }
    }
    if (j === i + 1 || runExpanded) {
      for (let k = i; k < j; k++) out.push(withCount(working[k]));
    } else {
      const parts: Message[] = [];
      for (let k = i; k < j; k++) parts.push(working[k].first);
      out.push({ ...head, parts, tail: working[j - 1].tail, spamCount: j - i });
    }
    i = j;
  }
  return out;
}
