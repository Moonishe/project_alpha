export type BlockedPeersSnapshot = { peers: number[]; revision: number; ready: boolean };

type BlockableMessage = {
  peerId: number;
  senderId: number | null;
  outgoing: boolean;
  replyToId: number | null;
};
type QuotedSender = Pick<BlockableMessage, "senderId" | "outgoing">;

export function hiddenByBlockList(
  message: BlockableMessage,
  blocked: ReadonlySet<number>,
  hideReplies: boolean,
  quote?: QuotedSender | null,
): boolean {
  if (message.outgoing || blocked.size === 0) return false;
  const sender = message.senderId ?? (message.peerId > 0 ? message.peerId : null);
  if (sender !== null && blocked.has(sender)) return true;
  return hideReplies && message.replyToId !== null && Boolean(
    quote && !quote.outgoing && quote.senderId !== null && blocked.has(quote.senderId),
  );
}

export function latestBlockedPeers(
  current: BlockedPeersSnapshot | undefined,
  incoming: BlockedPeersSnapshot,
): BlockedPeersSnapshot {
  return current && current.revision >= incoming.revision ? current : incoming;
}

export type ModerationIdentity = { id: number; name: string | null; username: string | null };
export type RestrictionRow = {
  target: ModerationIdentity;
  actor: ModerationIdentity | null;
  appliedAt: number;
  untilDate: number | null;
  removed: boolean;
  rights: string[];
};
export type RestrictionsPage = { permitted: boolean; rows: RestrictionRow[]; nextOffset: number | null };

export const RESTRICTION_LABELS: Record<string, string> = {
  viewMessages: "просмотр сообщений",
  sendMessages: "отправка сообщений",
  sendPlain: "отправка текста",
  sendMedia: "отправка медиа",
  sendPhotos: "фотографии",
  sendVideos: "видео",
  sendRoundvideos: "видеосообщения",
  sendAudios: "аудио",
  sendVoices: "голосовые сообщения",
  sendDocs: "файлы",
  sendStickers: "стикеры",
  sendGifs: "GIF",
  sendGames: "игры",
  sendInline: "встроенные боты",
  embedLinks: "предпросмотр ссылок",
  sendPolls: "опросы",
  sendReactions: "реакции",
  changeInfo: "изменение информации о чате",
  inviteUsers: "приглашение участников",
  pinMessages: "закрепление сообщений",
  manageTopics: "управление темами",
  editRank: "изменение званий",
  manageLinkedPeers: "управление связанными чатами",
};
