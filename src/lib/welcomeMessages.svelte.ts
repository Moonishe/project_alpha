import { getCurrentAccountSlot } from "./ipc";
import { applyEphemeralEvent, visibleEphemeral, type EphemeralEntry, type EphemeralEvent } from "./welcomeMessages";

let entries = $state.raw(new Map<string, readonly EphemeralEntry[]>());
const expiry = new Map<string, ReturnType<typeof setTimeout>>();

function setEntries(slot: string, rows: readonly EphemeralEntry[]): void {
  const timer = expiry.get(slot);
  if (timer !== undefined) clearTimeout(timer);
  expiry.delete(slot);
  const next = new Map(entries);
  if (rows.length === 0) {
    next.delete(slot);
  } else {
    next.set(slot, rows);
    const elapsed = Math.max(0, Math.min(...rows.map((entry) => entry.expiresAt)) - performance.now());
    expiry.set(slot, setTimeout(() => {
      const now = performance.now();
      setEntries(slot, (entries.get(slot) ?? []).filter((entry) => entry.expiresAt > now));
    }, elapsed));
  }
  entries = next;
}

export function acceptEphemeralEvent(slot: string, event: EphemeralEvent): void {
  if (slot !== getCurrentAccountSlot()) return;
  setEntries(slot, applyEphemeralEvent(entries.get(slot) ?? [], event, performance.now()));
}

export function ephemeralFor(slot: string, peerId: number, topicId: number | null) {
  return visibleEphemeral(entries.get(slot) ?? [], peerId, topicId, performance.now());
}

/** Remove account-local ephemeral message text and its expiry timer on logout/wipe. */
export function clearEphemeralSlot(slot: string): void {
  if (!slot) return;
  const timer = expiry.get(slot);
  if (timer !== undefined) clearTimeout(timer);
  expiry.delete(slot);
  if (!entries.has(slot)) return;
  const next = new Map(entries);
  next.delete(slot);
  entries = next;
}
