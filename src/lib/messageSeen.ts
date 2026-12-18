import { api, type ReadParticipant } from "./ipc";
import { createReadParticipantsCache } from "./readParticipantsCache";

// Conservative preview limit. Telegram can still reject a receipt request
// because of message age or server-side visibility rules.
const MAX_SEEN_PREVIEW_MEMBERS = 100;

/** One Chat instance owns these bounded caches; every key includes its slot. */
export function createMessageSeenQueries() {
  const participants = createReadParticipantsCache<ReadParticipant[]>();
  const smallGroups = createReadParticipantsCache<boolean>();

  function read(slot: string, peerId: number, messageId: number): Promise<ReadParticipant[]> {
    return participants.getOrLoad(slot, peerId, messageId, () =>
      api.messageReadParticipants(peerId, messageId, slot),
    );
  }

  async function preview(slot: string, peerId: number, messageId: number, signal: AbortSignal) {
    const eligible = await smallGroups.getOrLoad(slot, peerId, "members", async () => {
      const info = await api.peerInfo(peerId, slot);
      return info.kind === "group" && info.members !== null &&
        Number.isInteger(info.members) && info.members > 0 && info.members <= MAX_SEEN_PREVIEW_MEMBERS;
    });
    // A closed/replaced menu must not begin another RPC after the metadata resolves.
    if (!eligible || signal.aborted) return null;
    return read(slot, peerId, messageId);
  }

  return { read, preview };
}
