export type ReadParticipantsCacheOptions = {
  maxEntries?: number;
  now?: () => number;
};

type Pending<T> = { state: "pending"; promise: Promise<T> };
type Ready<T> = { state: "ready"; value: T; expiresAt: number };
type Entry<T> = Pending<T> | Ready<T>;

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 256;

/**
 * Short-lived, per-message cache for read-participant requests. Keys are JSON
 * tuples so delimiters inside IDs cannot make two different requests collide.
 */
export class ReadParticipantsCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: ReadParticipantsCacheOptions = {}) {
    const requestedLimit = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxEntries = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.floor(requestedLimit))
      : DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  getOrLoad(
    slotId: string,
    peerId: string | number,
    messageId: string | number,
    load: () => Promise<T> | T,
  ): Promise<T> {
    const key = JSON.stringify([slotId, peerId, messageId]);
    this.pruneExpired();

    const current = this.entries.get(key);
    if (current?.state === "pending") return current.promise;
    if (current?.state === "ready") {
      this.entries.delete(key);
      this.entries.set(key, current);
      return Promise.resolve(current.value);
    }

    const pending: Pending<T> = {
      state: "pending",
      promise: Promise.resolve().then(load),
    };
    this.entries.set(key, pending);
    this.trimToLimit();

    void pending.promise.then(
      (value) => {
        if (this.entries.get(key) !== pending) return;
        this.entries.delete(key);
        this.entries.set(key, { state: "ready", value, expiresAt: this.now() + DEFAULT_TTL_MS });
        this.trimToLimit();
      },
      () => {
        if (this.entries.get(key) === pending) this.entries.delete(key);
      },
    );
    return pending.promise;
  }

  clear(): void {
    this.entries.clear();
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.state === "ready" && entry.expiresAt <= now) this.entries.delete(key);
    }
  }

  private trimToLimit(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      this.entries.delete(oldest);
    }
  }
}

export function createReadParticipantsCache<T>(options?: ReadParticipantsCacheOptions): ReadParticipantsCache<T> {
  return new ReadParticipantsCache<T>(options);
}
