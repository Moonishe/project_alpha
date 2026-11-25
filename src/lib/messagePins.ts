export type PinSource = {
  messageId: number;
  local: boolean;
  server: true | false | "unknown";
};

/**
 * Merges locally pinned message IDs with server-pinned message IDs.
 * Local IDs keep their input order first, followed by remaining server IDs.
 */
export function mergeMessagePins(
  localIds: readonly number[],
  serverIds: readonly number[],
  serverComplete: boolean,
): PinSource[] {
  const local = new Set(localIds);
  const server = new Set(serverIds);
  const ids = new Set([...local, ...server]);
  return Array.from(ids, (messageId) => ({
    messageId,
    local: local.has(messageId),
    server: server.has(messageId) ? true : serverComplete ? false : "unknown",
  }));
}
