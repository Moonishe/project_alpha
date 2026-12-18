import { startAccountJob, type HistoryPage } from "./ipc";

export type HistoryPageFlightRequest = {
  slot: string;
  generation?: number;
  peerId: number;
  beforeId: number | null;
  limit: number;
  topicId?: number | null;
  /** Bypass in-flight deduplication (e.g. explicit resync after reconnect). */
  forceFresh?: boolean;
};

export type HistoryPrefetchFlightRequest = {
  slot: string;
  generation?: number;
  peerId: number;
  limit: number;
};

type PageEntry = {
  kind: "page";
  slot: string;
  generation: number;
  peerId: number;
  topicId: number | null;
  beforeId: number | null;
  promise: Promise<HistoryPage>;
};

type PrefetchEntry = {
  kind: "prefetch";
  slot: string;
  generation: number;
  peerId: number;
  promise: Promise<void>;
};

const pageFlights = new Map<string, PageEntry>();
const prefetchFlights = new Map<string, PrefetchEntry>();

function resolveGeneration(slot: string, generation?: number): number {
  return generation ?? startAccountJob(slot).epoch;
}

function pageKey(
  slot: string,
  generation: number,
  peerId: number,
  topicId: number | null,
  beforeId: number | null,
  limit: number,
): string {
  return `${slot}\0${generation}\0${peerId}\0${topicId ?? ""}\0${beforeId ?? "head"}\0${limit}`;
}

function headKey(slot: string, generation: number, peerId: number): string {
  return `${slot}\0${generation}\0${peerId}`;
}

function findInFlightHeadPage(slot: string, generation: number, peerId: number): PageEntry | undefined {
  for (const entry of pageFlights.values()) {
    if (
      entry.slot === slot &&
      entry.generation === generation &&
      entry.peerId === peerId &&
      entry.topicId === null &&
      entry.beforeId === null
    ) {
      return entry;
    }
  }
  return undefined;
}

/**
 * Single-flight deduplication for `api.historyPage` scoped by `(slot, generation, peerId, topicId, beforeId, limit)`.
 * Never shares a `void` prefetch result with a `HistoryPage` caller; if a head prefetch for the same
 * `(slot, generation, peerId)` is already in-flight, waits for it to settle before invoking `fetcher`.
 */
export function runHistoryPageFlight(
  req: HistoryPageFlightRequest,
  fetcher: () => Promise<HistoryPage>,
): Promise<HistoryPage> {
  const topicId = req.topicId ?? null;
  const generation = resolveGeneration(req.slot, req.generation);
  const key = pageKey(req.slot, generation, req.peerId, topicId, req.beforeId, req.limit);

  if (!req.forceFresh) {
    const existing = pageFlights.get(key);
    if (existing) return existing.promise;
  }

  const inFlightPrefetch =
    !req.forceFresh && topicId === null && req.beforeId === null
      ? prefetchFlights.get(headKey(req.slot, generation, req.peerId))
      : undefined;

  const rawPromise = inFlightPrefetch
    ? inFlightPrefetch.promise.catch(() => undefined).then(() => fetcher())
    : fetcher();
  const entry: PageEntry = {
    kind: "page",
    slot: req.slot,
    generation,
    peerId: req.peerId,
    topicId,
    beforeId: req.beforeId,
    promise: rawPromise,
  };
  const cleanup = () => {
    if (pageFlights.get(key) === entry) {
      pageFlights.delete(key);
    }
  };
  void rawPromise.then(cleanup, cleanup);

  pageFlights.set(key, entry);
  return rawPromise;
}

/**
 * Single-flight deduplication for `api.prefetchHistory` scoped by `(slot, generation, peerId)`.
 * If a head `historyPage` flight is already in-flight for the same `(slot, generation, peerId)`,
 * awaits that flight and resolves `void` without firing a duplicate IPC.
 */
export function runHistoryPrefetchFlight(
  req: HistoryPrefetchFlightRequest,
  fetcher: () => Promise<void>,
): Promise<void> {
  const generation = resolveGeneration(req.slot, req.generation);
  const key = headKey(req.slot, generation, req.peerId);

  const existingPrefetch = prefetchFlights.get(key);
  if (existingPrefetch) return existingPrefetch.promise;

  const existingHeadPage = findInFlightHeadPage(req.slot, generation, req.peerId);
  if (existingHeadPage) {
    return existingHeadPage.promise.then(() => undefined);
  }

  const rawPromise = fetcher();
  const entry: PrefetchEntry = {
    kind: "prefetch",
    slot: req.slot,
    generation,
    peerId: req.peerId,
    promise: rawPromise,
  };
  const cleanup = () => {
    if (prefetchFlights.get(key) === entry) {
      prefetchFlights.delete(key);
    }
  };
  void rawPromise.then(cleanup, cleanup);

  prefetchFlights.set(key, entry);
  return rawPromise;
}

/**
 * Clears tracked in-flight history entries for a specific account slot (e.g. on account switch/destroy),
 * or all slots when `slot` is omitted.
 */
export function clearHistoryFlights(slot?: string): void {
  if (slot === undefined) {
    pageFlights.clear();
    prefetchFlights.clear();
    return;
  }
  for (const [key, entry] of pageFlights) {
    if (entry.slot === slot) pageFlights.delete(key);
  }
  for (const [key, entry] of prefetchFlights) {
    if (entry.slot === slot) prefetchFlights.delete(key);
  }
}
