/** A message id is only meaningful within the requesting account, peer and topic.
 * Each request is a new object so a late completion cannot consume a second click. */
export type MessageJump = Readonly<{
  slot: string;
  peerId: number;
  topicId: number | null;
  messageId: number;
}>;

export function messageJump(slot: string, peerId: number, messageId?: number | null, topicId: number | null = null): MessageJump | null {
  if (messageId == null || !Number.isSafeInteger(messageId) || messageId <= 0) return null;
  return { slot, peerId, topicId, messageId };
}

export function jumpForPane(request: MessageJump | null, slot: string, peerId: number, topicId: number | null): MessageJump | null {
  return request?.slot === slot && request.peerId === peerId && request.topicId === topicId ? request : null;
}
