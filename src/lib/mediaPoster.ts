import type { Message } from "./ipc";

/** Video-container extensions a preserved copy can carry. Telegram "GIFs" are
 * mp4 documents, and round/voice notes are media files too. */
const VIDEO_EXT = /\.(mp4|webm|mov|mkv|m4v|avi|flv|3gp|3g2|ogv|mpg|mpeg|wmv)$/i;

export function isVideoContainer(path: string): boolean {
  return VIDEO_EXT.test(path);
}

/** Kinds whose bubble is a playable media card rather than a still picture.
 * Stickers are deliberately excluded: their branch has no viewer, so skipping
 * the poster would leave a blank bubble when autoplay is off. */
const PLAYABLE_KINDS = new Set(["video", "gif", "round"]);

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
  return isVideoContainer(message.mediaPath);
}