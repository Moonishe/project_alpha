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
 *
 * `margin` is counted in ARRAY POSITIONS, not Telegram id deltas: personal-chat
 * ids are sparse (gaps of thousands between neighbours), so subtracting ids
 * pushed rows that sit right next to the window outside the margin and dropped
 * their previews early. The window is located by index instead.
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
  // Index of the window's edges within the loaded array. -1 when an edge id is
  // not loaded — the caller always passes ids from this array, so this is a
  // prod-unreachable fallback. With -1 the computed keep-range is not a valid
  // window: margin 0 releases every row, while margin > 0 shifts the range to
  // [-1 - margin, -1 + margin] and keeps only the first `margin` rows.
  const firstIndex = messages.findIndex((message) => message.id === firstId);
  const lastIndex = messages.findIndex((message) => message.id === lastId);
  const ids: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!message.stripped) continue;
    // For a deleted photo whose media was not preserved, the embedded stripped
    // JPEG is the last-resort visual: MessageImage cannot refetch it, so keep it.
    if (message.deleted && !message.mediaPath) continue;
    if (index < firstIndex - margin || index > lastIndex + margin) ids.push(message.id);
  }
  return ids;
}