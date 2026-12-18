/**
 * App-level reactive store for outgoing messages/attachments that failed BEFORE
 * being accepted into the durable Rust SQLite outbox.
 *
 * Scoped strictly by `(slot, peerId, topicId)` so:
 * - Leaving a chat (unmounting `Chat.svelte`) within the same account preserves
 *   the failed payload and shows the Retry banner when returning to that chat.
 * - Switching to another chat, topic, or account NEVER leaks another chat's
 *   failed payloads into the active composer.
 * - Logging out or wiping a slot clears every failed entry (and drops File/Blob
 *   references) for that slot via `slotWipe.ts`.
 */

export type OutgoingScope = {
  slot: string;
  peerId: number;
  topicId: number | null;
};

export type FailedOutgoingRecord<TPayload = unknown> = {
  id: number;
  error: string;
  payload: TPayload;
  scope: OutgoingScope;
  retrying?: boolean;
};

const MAX_FAILED_OUTGOING = 64;

let nextFailedOutgoingId = 0;
let entries = $state.raw<FailedOutgoingRecord[]>([]);

export function sameOutgoingScope(a: OutgoingScope, b: OutgoingScope): boolean {
  return (
    a.slot === b.slot &&
    a.peerId === b.peerId &&
    (a.topicId ?? null) === (b.topicId ?? null)
  );
}

export function failedOutgoingForScope<TPayload>(
  scope: OutgoingScope,
): FailedOutgoingRecord<TPayload>[] {
  return entries.filter((item) => sameOutgoingScope(item.scope, scope)) as FailedOutgoingRecord<TPayload>[];
}

export function findFailedOutgoing<TPayload>(
  id: number,
): FailedOutgoingRecord<TPayload> | undefined {
  return entries.find((item) => item.id === id) as FailedOutgoingRecord<TPayload> | undefined;
}

export function recordFailedOutgoing<TPayload>(
  payload: TPayload,
  error: string,
  scope: OutgoingScope,
  id?: number,
): FailedOutgoingRecord<TPayload> {
  const normalizedScope: OutgoingScope = {
    slot: scope.slot,
    peerId: scope.peerId,
    topicId: scope.topicId ?? null,
  };
  const record: FailedOutgoingRecord<TPayload> = {
    id: id ?? ++nextFailedOutgoingId,
    error,
    payload,
    scope: normalizedScope,
  };
  const next = [...entries.filter((item) => item.id !== record.id), record];
  entries = next.length > MAX_FAILED_OUTGOING ? next.slice(next.length - MAX_FAILED_OUTGOING) : next;
  return record;
}

/** The same failure may be displayed by a new Chat while IPC is still pending. */
export function beginOutgoingRetry(id: number, scope: OutgoingScope): boolean {
  const current = findFailedOutgoing(id);
  if (!current || current.retrying || !sameOutgoingScope(current.scope, scope)) return false;
  entries = entries.map((item) => item.id === id ? { ...item, retrying: true } : item);
  return true;
}

export function endOutgoingRetry(id: number): void {
  if (findFailedOutgoing(id)?.retrying) {
    entries = entries.map((item) => item.id === id ? { ...item, retrying: false } : item);
  }
}

export function removeFailedOutgoing(id: number): void {
  if (!entries.some((item) => item.id === id)) return;
  entries = entries.filter((item) => item.id !== id);
}

export function clearFailedOutgoing(slot?: string): void {
  if (!slot) {
    if (entries.length > 0) entries = [];
    return;
  }
  const next = entries.filter((item) => item.scope.slot !== slot);
  if (next.length !== entries.length) entries = next;
}
