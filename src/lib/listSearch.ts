import { dialogTitle, type Dialog, type FoundMessage } from "./ipc";
import { hiddenByBlockList } from "./moderation";

/** Fold display names and local filter text without rewriting the query sent to Telegram. */
export function normalizeListQuery(value: string): string {
  const lower = value.trim().toLowerCase();
  if (!/ё|[^\S ]| {2}/.test(lower)) return lower;
  return lower.replaceAll("ё", "е").replace(/\s+/g, " ");
}

// Both pickers receive immutable dialog snapshots. Share the same weak
// index without preventing old rows from being collected on account change.
const titleIndex = new WeakMap<Dialog, string>();
export function normalizedDialogTitle(dialog: Dialog): string {
  let folded = titleIndex.get(dialog);
  if (folded === undefined) {
    folded = normalizeListQuery(dialogTitle(dialog));
    titleIndex.set(dialog, folded);
  }
  return folded;
}

/** Mirror the server's Unicode scalar count without copying a pasted query. */
export function canSearchMessages(trimmed: string): boolean {
  return trimmed.length >= 2 && (trimmed.length > 2 || trimmed.codePointAt(0)! <= 0xffff);
}

/** null disables moderation. A pending snapshot withholds incoming previews. */
export type SearchModeration = { blocked: ReadonlySet<number> | undefined; replies: boolean } | null;

export function cachedSearchRow(row: Dialog, moderation: SearchModeration): Dialog {
  if (!moderation || row.lastOutgoing) return row;
  const { blocked, replies } = moderation;
  const sender = row.lastSenderId ?? (row.kind === "user" ? row.id : null);
  if (!blocked || (sender !== null && blocked.has(sender)) ||
      (replies && row.lastReplySenderId != null && blocked.has(row.lastReplySenderId))) {
    return { ...row, lastText: "Сообщение скрыто" };
  }
  return row;
}

/** The global response lacks archive flags. Do not admit unknown peers or
 * let older cache rows override a chat which has since left the archive. */
export function archivedSearchPeers(live: Dialog[], cached: Dialog[]): Set<number> {
  const ids = new Set<number>();
  for (const row of cached) if (row.archived) ids.add(row.id);
  for (const row of live) {
    if (row.archived) ids.add(row.id);
    else ids.delete(row.id);
  }
  return ids;
}

export function visibleSearchMessages(
  hits: FoundMessage[],
  archive: ReadonlySet<number> | null,
  moderation: SearchModeration,
): { hit: FoundMessage; redact: boolean }[] {
  const blocked = moderation?.blocked;
  const checkReplies = moderation?.replies && blocked?.size;
  const byId = checkReplies
    ? new Map(hits.map(({ message: m }) => [m.peerId + ":" + m.id, m]))
    : null;
  const visible = [];
  for (const hit of hits) {
    const m = hit.message;
    if (archive && !archive.has(m.peerId)) continue;
    const quote = m.replyToId != null ? byId?.get(m.peerId + ":" + m.replyToId) : undefined;
    if (blocked && hiddenByBlockList(m, blocked, !!checkReplies, quote)) continue;
    // Unknown quote authors cannot be checked outside the full thread. Keep
    // navigation available but do not expose an unverified incoming preview.
    const redact = !!moderation && !m.outgoing && (!blocked || (!!checkReplies && m.replyToId != null && !quote));
    visible.push({ hit, redact });
  }
  return visible;
}

/** Merge global search pages while preserving order and deduplicating by peerId + messageId. */
export function mergeGlobalSearchHits(current: FoundMessage[], incoming: FoundMessage[]): FoundMessage[] {
  const seen = new Set(current.map(({ message }) => `${message.peerId}:${message.id}`));
  const appended: FoundMessage[] = [];
  for (const hit of incoming) {
    const key = `${hit.message.peerId}:${hit.message.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    appended.push(hit);
  }
  return appended.length > 0 ? [...current, ...appended] : current;
}
