import type { Message } from "./ipc";

/** Telegram permits replacing media only on an editable outgoing media message. */
export function canReplaceMessageMedia(message: Message | null | undefined): boolean {
  return !!message && message.id > 0 && message.outgoing && !message.deleted &&
    !message.ephemeral && ["photo", "video", "document", "animation", "gif"].includes(message.kind);
}
