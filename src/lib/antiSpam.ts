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
};

export type SpamCollapsedItem<T extends CollapsibleTimelineItem = CollapsibleTimelineItem> = T & {
  spamCount: number;
  floodCollapsed?: boolean;
};

export type CollapseSpamOptions = {
  smartFlood?: boolean;
  isGroup?: boolean;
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

/**
 * Produces a stable deduplication key for messages eligible for consecutive
 * spam collapsing, or `null` when the message must never be collapsed.
 */
export function spamSignature(m: Message): string | null {
  if (isIgnoredMessage(m)) return null;

  if (m.replyToId != null || Boolean(m.fwdName) || (m.fwdDate ?? 0) > 0) return null;
  if (m.inlineKeyboard && m.inlineKeyboard.length > 0) return null;

  const senderKey = m.outgoing ? "out" : `in:${m.senderId ?? "unknown"}`;
  const normalizedText = m.text.trim().replace(/\s+/g, " ").toLowerCase();

  if (m.kind === "text") {
    if (!normalizedText) return null;
    if (hasProtectedLinkOrMention(m)) return null;
    return `${senderKey}|text|${normalizedText}`;
  }

  if (m.kind === "sticker") {
    if (!m.stripped && !normalizedText && m.fileSize <= 0 && m.imageW <= 0 && m.imageH <= 0) {
      return null;
    }
    // Require exact thumbnail payload when present so distinct stickers of the
    // same pixel size do not collide.
    const thumbKey = m.stripped ? `|thumb:${m.stripped}` : "";
    return `${senderKey}|sticker|${normalizedText}|${m.fileName}|${m.fileSize}|${m.imageW}x${m.imageH}${thumbKey}`;
  }

  // Generic media/documents do not carry a server document ID on MessageRow;
  // collapsing by filename + byte size would merge distinct files (e.g. report.pdf).
  return null;
}

const FLOOD_MEDIA_KINDS = new Set(["sticker", "round", "gif"]);
const FLOOD_WINDOW_SECS = 300;
const FLOOD_MIN_COUNT = 4;

function senderSignature(m: Message): string {
  return m.outgoing ? "out" : `in:${m.senderId ?? "unknown"}`;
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
  if (hasProtectedLinkOrMention(m)) return false;
  const trimmed = m.text.trim();
  if (FLOOD_MEDIA_KINDS.has(m.kind)) {
    // Do not collapse GIFs/rounds carrying meaningful captions.
    return trimmed.length <= 20;
  }
  if (m.kind === "text") {
    if (!trimmed || trimmed.length > 20) return false;
    return trimmed.split(/\s+/).length <= 2;
  }
  return false;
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
  if (!enabled && !smartFlood) {
    return items.map((item) => ({ ...item, spamCount: 1 }));
  }

  const effectiveExpanded = new Set<number>(expandedKeys);
  if (enabled && smartFlood && effectiveExpanded.size > 0) {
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
        for (let k = p; k < q; k++) effectiveExpanded.add(items[k].key);
      }
      p = q;
    }
  }

  let working: SpamCollapsedItem<T>[];
  const floodExpandedKeys = new Set<number>();
  if (!smartFlood) {
    working = items.map((item) => ({ ...item, spamCount: 1 }));
  } else {
    working = [];
    let i = 0;
    while (i < items.length) {
      const head = items[i];
      if (head.parts.length !== 1 || !isFloodEligible(head.first)) {
        working.push({ ...head, spamCount: 1 });
        i += 1;
        continue;
      }

      const headSender = senderSignature(head.first);
      const headDay = localDayKey(head.first.date);
      const headSig = enabled ? spamSignature(head.first) : null;
      let allSameSig = headSig !== null;
      let j = i + 1;
      let runExpanded = effectiveExpanded.has(head.key);
      while (j < items.length) {
        const next = items[j];
        if (next.parts.length !== 1 || !isFloodEligible(next.first)) break;
        if (senderSignature(next.first) !== headSender) break;
        if (localDayKey(next.first.date) !== headDay) break;
        if (Math.abs(next.first.date - head.first.date) > FLOOD_WINDOW_SECS) break;
        if (effectiveExpanded.has(next.key)) runExpanded = true;
        if (allSameSig && spamSignature(next.first) !== headSig) {
          allSameSig = false;
        }
        j += 1;
      }

      const count = j - i;
      if (count < FLOOD_MIN_COUNT) {
        // Advance by 1 so a sliding flood burst starting at i+1 is not skipped.
        working.push({ ...head, spamCount: 1 });
        i += 1;
      } else if (runExpanded || (enabled && allSameSig)) {
        // Pure identical-signature runs defer to exact duplicate collapse (×N badge)
        // when anti-spam is enabled; expanded flood runs remain completely uncollapsed.
        const preserveExpanded = runExpanded && !(enabled && allSameSig);
        for (let k = i; k < j; k++) {
          if (preserveExpanded) floodExpandedKeys.add(items[k].key);
          working.push({ ...items[k], spamCount: 1 });
        }
        i = j;
      } else {
        const mergedParts: Message[] = [];
        for (let k = i; k < j; k++) {
          mergedParts.push(...items[k].parts);
        }
        const tailItem = items[j - 1];
        working.push({
          ...head,
          parts: mergedParts,
          tail: tailItem.tail,
          spamCount: count,
          floodCollapsed: true,
        });
        i = j;
      }
    }
  }

  if (!enabled) {
    return working;
  }

  const out: SpamCollapsedItem<T>[] = [];
  let i = 0;
  while (i < working.length) {
    const head = working[i];
    // Never re-collapse flood-collapsed items, user-expanded flood members, albums, or ignored messages.
    const headSig =
      !head.floodCollapsed && !floodExpandedKeys.has(head.key) && head.parts.length === 1
        ? spamSignature(head.first)
        : null;

    if (!headSig) {
      out.push(head);
      i += 1;
      continue;
    }

    const headDay = localDayKey(head.first.date);
    let j = i + 1;
    let runExpanded = effectiveExpanded.has(head.key);
    while (j < working.length) {
      const next = working[j];
      if (next.floodCollapsed || floodExpandedKeys.has(next.key) || next.parts.length !== 1) break;
      const nextSig = spamSignature(next.first);
      if (nextSig !== headSig) break;
      if (localDayKey(next.first.date) !== headDay) break;
      if (effectiveExpanded.has(next.key)) runExpanded = true;
      j += 1;
    }

    const count = j - i;
    if (count === 1 || runExpanded) {
      for (let k = i; k < j; k++) {
        out.push(working[k]);
      }
    } else {
      const mergedParts: Message[] = [];
      for (let k = i; k < j; k++) {
        mergedParts.push(...working[k].parts);
      }
      const tailItem = working[j - 1];
      out.push({
        ...head,
        parts: mergedParts,
        tail: tailItem.tail,
        spamCount: count,
      });
    }
    i = j;
  }

  return out;
}
