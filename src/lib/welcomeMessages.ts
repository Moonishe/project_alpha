export type EphemeralChatMessage = {
  id: number;
  peerId: number;
  senderId: number;
  topicId: number | null;
  anchorMessageId: number | null;
  sentAt: number;
  text: string;
  hasMedia: boolean;
  hasRichContent: boolean;
};

export type EphemeralEvent =
  | { type: "ephemeralMessage"; message: EphemeralChatMessage; edited: boolean }
  | { type: "ephemeralMessagesDeleted"; peerId: number; ids: number[] };

export type EphemeralEntry = { message: EphemeralChatMessage; expiresAt: number };

export type WelcomeTemplate = { id: number; text: string; editable: boolean; hasExtraContent: boolean };

const MAX_OVERLAYS_PER_ACCOUNT = 40;
const DISPLAY_TIME_MS = 120_000;

export function applyEphemeralEvent(
  previous: readonly EphemeralEntry[],
  event: EphemeralEvent,
  now: number,
): EphemeralEntry[] {
  const live = previous.filter((entry) => entry.expiresAt > now);
  if (event.type === "ephemeralMessagesDeleted") {
    const ids = new Set(event.ids);
    return live.filter(({ message }) => message.peerId !== event.peerId || !ids.has(message.id));
  }

  const { message } = event;
  const at = live.findIndex((entry) => entry.message.peerId === message.peerId && entry.message.id === message.id);
  if (at >= 0) {
    if (event.edited) live[at] = { ...live[at], message };
  } else if (!event.edited) {
    live.push({ message, expiresAt: now + DISPLAY_TIME_MS });
    if (live.length > MAX_OVERLAYS_PER_ACCOUNT) live.shift();
  }
  return live;
}

export function visibleEphemeral(
  entries: readonly EphemeralEntry[],
  peerId: number,
  topicId: number | null,
  now: number,
): EphemeralChatMessage[] {
  return entries.filter(({ message, expiresAt }) => (
    expiresAt > now && message.peerId === peerId && (
      message.topicId === topicId || (message.topicId === null && topicId === 1)
    )
  )).map((entry) => entry.message);
}
