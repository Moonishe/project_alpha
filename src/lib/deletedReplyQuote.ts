import { maskMessageSpoilers, type SpoilerEntityLike } from "./spoilerPreview";

export type DeletedReplyTarget = {
  id: number;
  deleted?: boolean;
  senderName?: string;
  text?: string;
  kind?: string;
  entities?: readonly SpoilerEntityLike[];
};

const MEDIA_LABELS: Record<string, string> = {
  photo: "[Фото]",
  video: "[Видео]",
  round: "[Видеосообщение]",
  voice: "[Голосовое сообщение]",
  audio: "[Аудио]",
  sticker: "[Стикер]",
  file: "[Файл]",
  poll: "[Опрос]",
};

function compactSnippet(msg: DeletedReplyTarget, maxLen = 100): string {
  const clean = maskMessageSpoilers({ text: msg.text ?? "", entities: msg.entities }).replace(/\s+/g, " ").trim();
  if (clean.length > 0) {
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
  }
  return MEDIA_LABELS[msg.kind ?? ""] ?? "[Удалённое сообщение]";
}

/**
 * When replying to a locally preserved deleted message (anti-delete / keepLocally),
 * Telegram rejects the server `reply_to_msg_id`. Prepends a native `>` blockquote
 * carrying optional group author and up to 100 chars, clearing `replyToId`.
 */
export function applyDeletedReplyQuote(
  outgoingText: string,
  reply: DeletedReplyTarget | null,
  isGroup: boolean,
): { text: string; replyToId: number | null; quotedDeleted: boolean } {
  if (!reply) {
    return { text: outgoingText, replyToId: null, quotedDeleted: false };
  }
  if (!reply.deleted) {
    return { text: outgoingText, replyToId: reply.id, quotedDeleted: false };
  }
  const snippet = compactSnippet(reply, 100);
  const cleanAuthor = (reply.senderName ?? "")
    .replace(/[*`_\[\]~|+\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const quoteLines =
    isGroup && cleanAuthor
      ? `> **${cleanAuthor}**\n> ${snippet}`
      : `> ${snippet}`;
  return {
    text: `${quoteLines}\n\n${outgoingText}`,
    replyToId: null,
    quotedDeleted: true,
  };
}
