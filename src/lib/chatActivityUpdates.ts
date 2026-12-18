import { hasOwnMessageIds } from "./ipc";

type Change = "messages" | "removed" | "cleared";
type Watch = { slot: string; peerId: number; refresh: (change: Change) => void };
const watches = new Set<Watch>();

/** Only mounted calendars subscribe. Never retain a message or a per-chat log. */
export function watchChatActivity(slot: string, peerId: number, refresh: Watch["refresh"]) {
  const watch = { slot, peerId, refresh };
  watches.add(watch);
  return () => { watches.delete(watch); };
}

export function chatHistoryChanged(slot: string, peerId: number | null, change: Change = "messages") {
  for (const watch of watches) {
    if (watch.slot !== slot || (peerId !== null && watch.peerId !== peerId)) continue;
    // Unscoped deletions only use the account-wide id space, never channel ids.
    if (peerId === null && change === "removed" && hasOwnMessageIds(watch.peerId)) continue;
    watch.refresh(change);
  }
}
