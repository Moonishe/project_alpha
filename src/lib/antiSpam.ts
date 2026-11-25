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

  const senderKey = m.outgoing ? "out" : `in:${m.senderId ?? "unknown"}`;
  const normalizedText = m.text.trim().replace(/\s+/g, " ").toLowerCase();

  if (m.kind === "text") {
    if (!normalizedText) return null;
    return `${senderKey}|text|${normalizedText}`;
  }

  if (m.kind === "sticker") {
    if (!normalizedText && m.fileSize <= 0 && m.imageW <= 0 && m.imageH <= 0) return null;
    return `${senderKey}|sticker|${normalizedText}|${m.fileName}|${m.fileSize}|${m.imageW}x${m.imageH}`;
  }

  if (!normalizedText && !m.fileName && m.fileSize <= 0) return null;
  return `${senderKey}|${m.kind}|${normalizedText}|${m.fileName}|${m.fileSize}`;
}

/**
 * Collapses consecutive timeline items sharing an identical `spamSignature` on
 * the same calendar day into a single item with `spamCount > 1` and all
 * collapsed messages preserved in `parts`.
 */
export function collapseSpamItems<T extends CollapsibleTimelineItem>(
  items: readonly T[],
  enabled: boolean,
  expandedKeys: ReadonlySet<number>,
): SpamCollapsedItem<T>[] {
  if (!enabled) {
    return items.map((item) => ({ ...item, spamCount: 1 }));
  }

  const out: SpamCollapsedItem<T>[] = [];
  let i = 0;

  while (i < items.length) {
    const head = items[i];
    // Never collapse albums (parts.length > 1) or ignored message types.
    const headSig = head.parts.length === 1 ? spamSignature(head.first) : null;

    if (!headSig) {
      out.push({ ...head, spamCount: 1 });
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
        out.push({ ...items[k], spamCount: 1 });
      }
    } else {
      const mergedParts: Message[] = [];
      for (let k = i; k < j; k++) {
        mergedParts.push(...items[k].parts);
      }
      const tailItem = items[j - 1];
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
