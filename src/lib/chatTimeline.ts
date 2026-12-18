import { dayKey, type Message } from "./ipc";
import type { CollapsibleTimelineItem } from "./antiSpam";

/** One bubble, including all its album parts. */
export type ChatItem = CollapsibleTimelineItem & { head: boolean; spamCount: number };

function bubbled(m: Message): boolean {
  return m.kind !== "service" && !(m.kind === "sticker" && m.imageW > 0 && m.imageH > 0);
}

/** Both lists are in message ID order. Walk them together to keep unchanged
 * bubbles stable across edits, prepend, and live history trimming. Compare
 * the actual message objects (including all album parts), never just IDs. */
export function groupChatMessages(
  messages: readonly Message[],
  previous: readonly ChatItem[],
  saved: boolean,
  showSenders: boolean,
): ChatItem[] {
  const result: ChatItem[] = [];
  let cursor = 0;
  let joined = false;
  for (let i = 0; i < messages.length;) {
    const first = messages[i];
    let end = i + 1;
    if (first.groupedId) {
      while (end < messages.length && messages[end].groupedId === first.groupedId) end++;
    }
    const last = messages[end - 1];
    const next = messages[end];
    const out = saved || first.outgoing;
    const tail = !next || !bubbled(last) || !bubbled(next) || out !== (saved || next.outgoing) ||
      (showSenders && !out && (last.senderId !== next.senderId || next.date - last.date > 300)) ||
      dayKey(last.date) !== dayKey(next.date);

    while (cursor < previous.length && previous[cursor].key < first.id) cursor++;
    const old = previous[cursor];
    let reusable = old?.first === first && old.parts.length === end - i &&
      old.joined === joined && old.tail === tail && old.out === out;
    for (let j = i + 1; reusable && j < end; j++) reusable = old.parts[j - i] === messages[j];
    if (reusable) {
      result.push(old);
    } else {
      const parts = end === i + 1 ? [first] : messages.slice(i, end);
      const text = parts.length === 1 ? first.text : parts.map((m) => m.text).filter(Boolean).join("\n");
      result.push({ key: first.id, first, parts, text, out, head: !joined && !tail, joined, tail, spamCount: 1 });
    }
    joined = !tail;
    i = end;
  }
  return result;
}
