/** The visible window's message-id bounds, inclusive. */
export type WindowBounds = { firstId: number; lastId: number };

/**
 * Ids of loaded messages whose `stripped` placeholder should be released.
 *
 * `stripped` is a base64 JPEG — the fattest per-row payload in a long history.
 * A row outside the rendered window by more than `margin` is not drawn, so the
 * placeholder is pure heap weight; releasing it keeps the id, text and deleted
 * flags intact (quotes, selection and anti-delete still work) and MessageImage
 * fetches the real picture when the row scrolls back in.
 */
export function offWindowStrippedIds<
  T extends {
    id: number;
    stripped?: string | null;
    deleted?: boolean;
    mediaPath?: string | null;
  },
>(messages: readonly T[], bounds: WindowBounds, margin: number): number[] {
  const { firstId, lastId } = bounds;
  const ids: number[] = [];
  for (const message of messages) {
    if (!message.stripped) continue;
    // For a deleted photo whose media was not preserved, the embedded stripped
    // JPEG is the last-resort visual: MessageImage cannot refetch it, so keep it.
    if (message.deleted && !message.mediaPath) continue;
    if (message.id < firstId - margin || message.id > lastId + margin) ids.push(message.id);
  }
  return ids;
}