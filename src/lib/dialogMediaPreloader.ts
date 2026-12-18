import type { Message } from "./ipc";

export type MediaPreloadTarget = { slot: string; peerId: number; messageId: number };
const keyOf = (target: MediaPreloadTarget) => `${target.slot}:${target.peerId}:${target.messageId}`;

export function mediaPreloadEligible(row: Pick<Message, "kind" | "deleted" | "ephemeral" | "mediaSpoiler">) {
  return !row.deleted && !row.ephemeral && !row.mediaSpoiler && ["photo", "video", "round"].includes(row.kind);
}

/** Reconcile speculative work without exceeding two unsettled IPC requests. */
export class DialogMediaPreloader {
  private active = new Map<string, AbortController>();
  private attempted = new Set<string>();
  private desired = new Map<string, MediaPreloadTarget>();
  private disposed = false;

  constructor(private load: (target: MediaPreloadTarget, signal: AbortSignal) => Promise<unknown>) {}

  update(targets: readonly MediaPreloadTarget[], enabled: boolean) {
    if (this.disposed) return;
    this.desired = new Map(enabled ? targets.slice(0, 18).map(target => [keyOf(target), target]) : []);
    for (const [key, controller] of this.active) {
      if (!this.desired.has(key)) controller.abort();
    }
    // Attempts only live as long as this nearby window; failed downloads do
    // not spin on unrelated reactive updates, and a later visit may retry.
    for (const key of this.attempted) if (!this.desired.has(key)) this.attempted.delete(key);
    this.drain();
  }

  private drain() {
    for (const [key, target] of this.desired) {
      if (this.active.size >= 2 || this.disposed) break;
      if (this.active.has(key) || this.attempted.has(key)) continue;
      const controller = new AbortController();
      this.active.set(key, controller);
      this.attempted.add(key);
      Promise.resolve().then(() => {
        if (!controller.signal.aborted) return this.load(target, controller.signal);
      }).catch(() => {}).finally(() => {
        this.active.delete(key);
        if (controller.signal.aborted) this.attempted.delete(key);
        this.drain();
      });
    }
  }

  dispose() {
    this.disposed = true;
    this.desired.clear();
    this.attempted.clear();
    for (const controller of this.active.values()) controller.abort();
  }
}
