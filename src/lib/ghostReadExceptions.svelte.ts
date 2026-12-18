/** The dialog list owns the only load. Mounted chats share confirmed peers only.
 * Keep this in memory for a single visit to a slot, including A → B → A. */
let snapshot = $state.raw<{ slot: string; peers: ReadonlySet<number> } | null>(null);
let generation = 0;

export function canReadUnderGhost(slot: string, peerId: number): boolean {
  return snapshot?.slot === slot && snapshot.peers.has(peerId);
}

export function beginGhostReadExceptions(slot: string | undefined) {
  const visit = ++generation;
  snapshot = null;
  let confirmed = new Set<number>();

  function publish(next: Set<number>) {
    if (visit !== generation || !slot) return;
    confirmed = next;
    snapshot = { slot, peers: next };
  }

  return {
    loaded(ids: number[], touched: ReadonlySet<number>) {
      // The menu may already show an optimistic value or a queued revocation.
      // Never re-enable a touched peer from a stale list response.
      const next = new Set(ids);
      for (const id of touched) {
        if (confirmed.has(id)) next.add(id);
        else next.delete(id);
      }
      publish(next);
    },
    set(peerId: number, allowed: boolean) {
      if (confirmed.has(peerId) === allowed) return;
      const next = new Set(confirmed);
      if (allowed) next.add(peerId);
      else next.delete(peerId);
      publish(next);
    },
    dispose() {
      if (visit !== generation) return;
      generation += 1;
      snapshot = null;
    },
  };
}
