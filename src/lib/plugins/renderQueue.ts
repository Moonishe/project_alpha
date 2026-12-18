import { createSubscriber, SvelteMap } from "svelte/reactivity";
import type { IncomingMessageHookCtx, RenderMessageHookCtx, RenderMessageHookResult } from "./types";

const CACHE_LIMIT = 512;
// Keep headroom for interactive hooks in the worker's serial mailbox.
const MAX_IN_FLIGHT = 6;

type Pending = {
  ctx: RenderMessageHookCtx;
  subscribe: () => void;
  notify?: () => void;
};

function hash(input: string): number {
  let value = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    value = Math.imul(value ^ input.charCodeAt(i), 0x01000193);
  }
  return value >>> 0;
}

type IncomingKey = Pick<IncomingMessageHookCtx, "chatKind" | "peerId" | "messageId" | "text" | "outgoing" | "senderName">;

export function messageKey(ctx: IncomingKey): string {
  return `${ctx.chatKind}:${ctx.peerId}:${ctx.messageId}:${ctx.outgoing}:${hash(ctx.senderName)}:${ctx.text.length}:${hash(ctx.text)}`;
}

/** A live hook runs once, even when its row is later recycled. Retain only its
 * decision and a fingerprint, never the body or a reference to the event. */
export class IncomingFilters {
  private matches = new SvelteMap<string, RenderMessageHookResult>();

  get active() { return this.matches.size > 0; }
  clear() { this.matches.clear(); }

  hide(ctx: IncomingMessageHookCtx, hideReason?: string) {
    const key = messageKey(ctx);
    if (this.matches.size >= CACHE_LIMIT && !this.matches.has(key)) {
      const oldest = this.matches.keys().next().value;
      if (oldest !== undefined) this.matches.delete(oldest);
    }
    this.matches.set(key, { hidden: true, hideReason });
  }

  apply(ctx: RenderMessageHookCtx, rendered: RenderMessageHookResult | null, fingerprint = messageKey(ctx)) {
    const match = this.matches.get(fingerprint);
    if (!match || rendered?.hidden) return rendered;
    return rendered ? { ...rendered, ...match } : match;
  }
}

/** One instance per sandbox revision. Settling a hook wakes only its own row. */
export class RenderQueue {
  private cache = new Map<string, RenderMessageHookResult>();
  private pending = new Map<string, Pending>();
  private visible = new Map<string, Pending>();
  private overscan = new Map<string, Pending>();
  private inFlight = 0;
  private scheduled = false;
  private readonly limit: number;

  constructor(
    private compute: (ctx: RenderMessageHookCtx) => Promise<RenderMessageHookResult | null>,
    workers: number,
  ) {
    // A single worker is serial, so queuing extra rows there would only delay a scroll or click.
    this.limit = Math.min(MAX_IN_FLIGHT, Math.max(1, workers));
  }

  dispose() {
    this.cache.clear();
    this.pending.clear();
    this.visible.clear();
    this.overscan.clear();
  }

  get(ctx: RenderMessageHookCtx, visible: boolean, fingerprint = messageKey(ctx)): RenderMessageHookResult | null {
    // Avoid retaining message bodies in the cache once a row has been processed.
    const key = fingerprint + ":" + ctx.kind;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const existing = this.pending.get(key);
    const queue = visible ? this.visible : this.overscan;
    if (existing) {
      if ((visible ? this.overscan : this.visible).delete(key)) queue.set(key, existing);
      existing.subscribe();
      return null;
    }
    const job: Pending = {
      ctx,
      subscribe: createSubscriber((update) => {
        job.notify = update;
        return () => {
          job.notify = undefined;
          // If a row scrolled out before its turn, skip the work and release the body.
          if (this.visible.delete(key) || this.overscan.delete(key)) this.pending.delete(key);
        };
      }),
    };
    this.pending.set(key, job);
    job.subscribe();
    queue.set(key, job);
    if (visible) this.drain(true);
    else if (!this.scheduled && this.inFlight < this.limit) {
      // The leading overscan is mounted before the viewport in a keyed Svelte each block.
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        this.drain();
      });
    }
    return null;
  }

  private drain(onlyVisible = false) {
    while (this.inFlight < this.limit) {
      const queue = this.visible.size || onlyVisible ? this.visible : this.overscan;
      const next = queue.entries().next().value;
      if (!next) return;
      queue.delete(next[0]);
      void this.start(...next);
    }
  }

  private async start(key: string, job: Pending): Promise<void> {
    this.inFlight++;
    try {
      const decoration = await this.compute(job.ctx);
      if (!decoration || this.pending.get(key) !== job) return;
      if (this.cache.size >= CACHE_LIMIT) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(key, decoration);
      job.notify?.();
    } finally {
      this.pending.delete(key);
      this.inFlight--;
      this.drain();
    }
  }
}
