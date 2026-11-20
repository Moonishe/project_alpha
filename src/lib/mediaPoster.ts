import type { Message } from "./ipc";

/** Video-container extensions a preserved copy can carry. Telegram "GIFs" are
 * mp4 documents, and round/voice notes are media files too. */
const VIDEO_EXT = /\.(mp4|webm|mov|mkv|m4v|avi|flv|3gp|mpg|mpeg|wmv)$/i;

/** Kinds whose bubble is a playable media card rather than a still picture.
 * `sticker` is included for animated/video stickers (a `.webm` preserved copy
 * hits the same mp4-blob trap); a static `.webp` sticker does not match the
 * extension and keeps its normal poster fetch. */
const PLAYABLE_KINDS = new Set(["video", "gif", "round", "sticker"]);

/**
 * Whether a deleted message's poster must be drawn WITHOUT reading the
 * preserved copy.
 *
 * `deleted_media` holds either a small jpg/webp thumbnail (cheap to fetch and
 * a clear poster) or the full original file. For a playable kind the original
 * is a video container: fetching it only to draw a poster pulls tens of MB into
 * a blob and `createImageBitmap` rejects mp4/webm anyway, leaving an empty
 * bubble while the bytes were already spent. Such rows show the placeholder and
 * the file is loaded by the loop effect / viewer instead.
 *
 * A jpg/webp thumbnail is NOT skipped: it decodes fine and gives a real poster.
 */
export function skipsPosterFetch(
  message: Pick<Message, "deleted" | "mediaPath" | "kind">,
): boolean {
  if (!message.deleted || !message.mediaPath) return false;
  if (!PLAYABLE_KINDS.has(message.kind)) return false;
  return VIDEO_EXT.test(message.mediaPath);
}