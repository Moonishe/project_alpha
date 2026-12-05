import { invoke } from "@tauri-apps/api/core";
import { accountJobIsCurrent, startAccountJob } from "./ipc";
import { latestBlockedPeers, type BlockedPeersSnapshot, type RestrictionsPage } from "./moderation";

const NO_PEERS: ReadonlySet<number> = new Set();
let bySlot = $state.raw(new Map<string, { snapshot: BlockedPeersSnapshot; peers: ReadonlySet<number> }>());
const pending = new Map<string, Promise<boolean>>();

export function blockedPeersFor(slot: string): ReadonlySet<number> {
  return bySlot.get(slot)?.peers ?? NO_PEERS;
}

export function blockedPeersReady(slot: string): boolean {
  return bySlot.get(slot)?.snapshot.ready ?? false;
}

export function acceptBlockedPeers(slot: string, snapshot: BlockedPeersSnapshot): void {
  const previous = bySlot.get(slot);
  if (latestBlockedPeers(previous?.snapshot, snapshot) !== snapshot) return;
  bySlot = new Map(bySlot).set(slot, { snapshot, peers: new Set(snapshot.peers) });
}

export function refreshBlockedPeers(slot: string): Promise<boolean> {
  const job = startAccountJob(slot);
  const key = `${slot}:${job.epoch}`;
  const existing = pending.get(key);
  if (existing) return existing;
  const request = invoke<BlockedPeersSnapshot>("moderation_blocked_peers", { slot })
    .then((snapshot) => {
      if (!snapshot || !accountJobIsCurrent(job)) return false;
      acceptBlockedPeers(slot, snapshot);
      return snapshot.ready;
    }, () => false)
    .finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

export async function setPeerBlocked(slot: string, peerId: number, blocked: boolean): Promise<void> {
  const job = startAccountJob(slot);
  const snapshot = await invoke<BlockedPeersSnapshot>("moderation_set_peer_blocked", { slot, peerId, blocked });
  if (accountJobIsCurrent(job)) acceptBlockedPeers(slot, snapshot);
}

export type BlockedPeerDetail = {
  id: number;
  name: string;
  username: string | null;
  isBot: boolean;
  blockedDate: number;
  canUnblock?: boolean;
};

export function loadBlockedPeerDetails(slot: string): Promise<BlockedPeerDetail[]> {
  return invoke<BlockedPeerDetail[]>("moderation_blocked_details", { slot });
}

export function loadRestrictions(slot: string, peerId: number, offset: number): Promise<RestrictionsPage> {
  return invoke("moderation_restrictions", { slot, peerId, offset });
}
