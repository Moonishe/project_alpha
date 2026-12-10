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
  if (FLOOD_MEDIA_KINDS.has(m.kind)) return true;
  if (m.kind === "text") {
    const trimmed = m.text.trim();
    if (!trimmed || trimmed.length > 20) return false;
    return trimmed.split(/\s+/).length <= 2;
  }
  return false;
}

/**
 * Collapses consecutive timeline items sharing an identical `spamSignature` on
 * the same calendar day (when `enabled`), and optionally collapses consecutive
 * short/media flood bursts (>=4 msgs from same sender within 5 min in groups)
 * into a single collapsible `+N` item with all messages preserved in `parts`.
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

  let working: SpamCollapsedItem<T>[];
  if (!enabled) {
    working = items.map((item) => ({ ...item, spamCount: 1 }));
  } else {
    working = [];
    let i = 0;
    while (i < items.length) {
      const head = items[i];
      // Never collapse albums (parts.length > 1) or ignored message types.
      const headSig = head.parts.length === 1 ? spamSignature(head.first) : null;

      if (!headSig) {
        working.push({ ...head, spamCount: 1 });
        i += 1;
        continue;
      }

      const headDay = localDayKey(head.first.date);
      let j = i + 1;
      let runExpanded = expandedKeys.has(head.key);
      while (j < items.length) {
        const next = items[j];
        if (next.parts.length !== 1) break;
        const nextSig = spamSignature(next.first);
        if (nextSig !== headSig) break;
        if (localDayKey(next.first.date) !== headDay) break;
        if (expandedKeys.has(next.key)) runExpanded = true;
        j += 1;
      }

      const count = j - i;
      if (count === 1 || runExpanded) {
        for (let k = i; k < j; k++) {
          working.push({ ...items[k], spamCount: 1 });
        }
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
        });
      }
      i = j;
    }
  }

  if (!smartFlood) {
    return working;
  }

  const out: SpamCollapsedItem<T>[] = [];
  let i = 0;
  while (i < working.length) {
    const head = working[i];
    if (
      head.spamCount > 1 ||
      head.parts.length !== 1 ||
      !isFloodEligible(head.first)
    ) {
      out.push(head);
      i += 1;
      continue;
    }

    const headSender = senderSignature(head.first);
    const headDay = localDayKey(head.first.date);
    let j = i + 1;
    let runExpanded = expandedKeys.has(head.key);
    while (j < working.length) {
      const next = working[j];
      if (next.spamCount > 1 || next.parts.length !== 1) break;
      if (!isFloodEligible(next.first)) break;
      if (senderSignature(next.first) !== headSender) break;
      if (localDayKey(next.first.date) !== headDay) break;
      if (Math.abs(next.first.date - head.first.date) > FLOOD_WINDOW_SECS) break;
      if (expandedKeys.has(next.key)) runExpanded = true;
      j += 1;
    }

    const count = j - i;
    if (count < FLOOD_MIN_COUNT || runExpanded) {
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
        floodCollapsed: true,
      });
    }
    i = j;
  }

  return out;
}
