import type { AppSettings, Message } from "./ipc";
import { hiddenByBlockList } from "./moderation";

export type SharedPrivacy = Pick<AppSettings, "hideBlockedMessages" | "hideBlockedReplies">;
export type QuoteAuthor = Pick<Message, "senderId" | "outgoing">;

/** Only request missing reply authors from the local quote cache. Keep an
 * unavailable quote (null) distinct from a lookup that is still pending. */
export function filterSharedContent(
  messages: Message[],
  blocked: ReadonlySet<number>,
  hideReplies: boolean,
  loaded: ReadonlyMap<number, QuoteAuthor>,
  cached: ReadonlyMap<number, QuoteAuthor | null>,
) {
  const missing = new Set<number>();
  const visible = messages.filter((message) => {
    if (message.outgoing) return true;
    if (hiddenByBlockList(message, blocked, false)) return false;
    const id = message.replyToId;
    if (!hideReplies || id === null) return true;
    const author = loaded.get(id) ?? cached.get(id);
    if (author === undefined) {
      missing.add(id);
      return false;
    }
    return !hiddenByBlockList(message, blocked, true, author);
  });
  return { visible, missing: [...missing] };
}
