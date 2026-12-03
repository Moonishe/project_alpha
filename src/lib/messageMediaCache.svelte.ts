import { SvelteSet } from "svelte/reactivity";

const MAX_EVICTED_MEDIA = 2048;
const pending = new SvelteSet<string>();
const evicted = new SvelteSet<string>();

function key(slot: string, peerId: number, messageId: number) {
  return `${slot}:${peerId}:${messageId}`;
}

export function messageCacheState(slot: string, peerId: number, messageId: number) {
  const id = key(slot, peerId, messageId);
  return pending.has(id) ? "pending" : evicted.has(id) ? "evicted" : null;
}

/** A deliberate play/open may download again. */
export function allowMessageCacheLoad(slot: string, peerId: number, messageId: number) {
  const id = key(slot, peerId, messageId);
  if (pending.has(id)) return false;
  evicted.delete(id);
  return true;
}

export function beginMessageCacheEviction(slot: string, peerId: number, expectedIds: number[]) {
  const keys = expectedIds.map((id) => key(slot, peerId, id));
  if (keys.some((id) => pending.has(id))) return null;
  for (const id of keys) pending.add(id);

  return (affectedIds: readonly number[] = []) => {
    for (const id of affectedIds) {
      const evictedKey = key(slot, peerId, id);
      if (!evicted.has(evictedKey)) {
        while (evicted.size >= MAX_EVICTED_MEDIA) {
          const oldest = evicted.values().next().value;
          if (oldest === undefined) break;
          evicted.delete(oldest);
        }
        evicted.add(evictedKey);
      }
    }
    for (const id of keys) pending.delete(id);
  };
}

export function clearEvictedMediaCache(slot?: string) {
  if (slot === undefined) {
    evicted.clear();
    return;
  }
  const prefix = `${slot}:`;
  for (const id of [...evicted]) {
    if (id.startsWith(prefix)) evicted.delete(id);
  }
}
