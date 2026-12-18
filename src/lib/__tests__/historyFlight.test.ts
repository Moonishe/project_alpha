import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryPage } from "../ipc";
import {
  clearHistoryFlights,
  runHistoryPageFlight,
  runHistoryPrefetchFlight,
} from "../historyFlight";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePage(id: number): HistoryPage {
  return {
    messages: [{ id } as HistoryPage["messages"][number]],
    serverHeadId: id,
    nextBeforeId: id > 1 ? id - 1 : null,
  };
}

describe("historyFlight", () => {
  beforeEach(() => {
    clearHistoryFlights();
  });

  it("deduplicates concurrent historyPage calls with the same slot, generation, peer, cursor, and limit", async () => {
    const d = deferred<HistoryPage>();
    const fetcher = vi.fn(() => d.promise);

    const p1 = runHistoryPageFlight(
      { slot: "acc-1", generation: 1, peerId: 42, beforeId: null, limit: 50, topicId: null },
      fetcher,
    );
    const p2 = runHistoryPageFlight(
      { slot: "acc-1", generation: 1, peerId: 42, beforeId: null, limit: 50, topicId: null },
      fetcher,
    );

    expect(p1).toBe(p2);
    expect(fetcher).toHaveBeenCalledTimes(1);

    const page = makePage(100);
    d.resolve(page);
    expect(await p1).toBe(page);
    expect(await p2).toBe(page);

    // Cleans up on settle so a subsequent request invokes fetcher again.
    const nextPage = makePage(101);
    const p3 = await runHistoryPageFlight(
      { slot: "acc-1", generation: 1, peerId: 42, beforeId: null, limit: 50, topicId: null },
      async () => nextPage,
    );
    expect(p3).toBe(nextPage);
  });

  it("isolates flights by slot, generation, beforeId, and topicId", async () => {
    const f1 = vi.fn(async () => makePage(1));
    const f2 = vi.fn(async () => makePage(2));
    const f3 = vi.fn(async () => makePage(3));
    const f4 = vi.fn(async () => makePage(4));
    const f5 = vi.fn(async () => makePage(5));

    const results = await Promise.all([
      runHistoryPageFlight({ slot: "acc-1", generation: 1, peerId: 42, beforeId: null, limit: 50 }, f1),
      runHistoryPageFlight({ slot: "acc-2", generation: 1, peerId: 42, beforeId: null, limit: 50 }, f2),
      runHistoryPageFlight({ slot: "acc-1", generation: 2, peerId: 42, beforeId: null, limit: 50 }, f3),
      runHistoryPageFlight({ slot: "acc-1", generation: 1, peerId: 42, beforeId: 40, limit: 50 }, f4),
      runHistoryPageFlight({ slot: "acc-1", generation: 1, peerId: 42, beforeId: null, limit: 50, topicId: 7 }, f5),
    ]);

    expect(results.map((r) => r.serverHeadId)).toEqual([1, 2, 3, 4, 5]);
    expect(f1).toHaveBeenCalledTimes(1);
    expect(f2).toHaveBeenCalledTimes(1);
    expect(f3).toHaveBeenCalledTimes(1);
    expect(f4).toHaveBeenCalledTimes(1);
    expect(f5).toHaveBeenCalledTimes(1);
  });

  it("deduplicates prefetch against another prefetch and against an in-flight head historyPage", async () => {
    const pageDef = deferred<HistoryPage>();
    const pageFetcher = vi.fn(() => pageDef.promise);
    const prefetchFetcher = vi.fn(async () => {});

    const pagePromise = runHistoryPageFlight(
      { slot: "acc-1", generation: 3, peerId: 99, beforeId: null, limit: 50 },
      pageFetcher,
    );
    const prefetchPromise = runHistoryPrefetchFlight(
      { slot: "acc-1", generation: 3, peerId: 99, limit: 50 },
      prefetchFetcher,
    );

    expect(prefetchFetcher).not.toHaveBeenCalled();
    pageDef.resolve(makePage(500));
    expect(await prefetchPromise).toBeUndefined();
    expect((await pagePromise).serverHeadId).toBe(500);

    // Independent prefetch deduplication
    const prefDef = deferred<void>();
    const prefFetcher2 = vi.fn(() => prefDef.promise);
    const pr1 = runHistoryPrefetchFlight({ slot: "acc-1", generation: 3, peerId: 99, limit: 50 }, prefFetcher2);
    const pr2 = runHistoryPrefetchFlight({ slot: "acc-1", generation: 3, peerId: 99, limit: 50 }, prefFetcher2);
    expect(pr1).toBe(pr2);
    expect(prefFetcher2).toHaveBeenCalledTimes(1);
    prefDef.resolve();
    await Promise.all([pr1, pr2]);
  });

  it("never hands void from an in-flight prefetch to a historyPage caller", async () => {
    const prefDef = deferred<void>();
    const pageDef = deferred<HistoryPage>();
    const prefFetcher = vi.fn(() => prefDef.promise);
    const pageFetcher = vi.fn(() => pageDef.promise);

    const prefetchPromise = runHistoryPrefetchFlight(
      { slot: "acc-1", generation: 4, peerId: 77, limit: 50 },
      prefFetcher,
    );
    const pagePromise = runHistoryPageFlight(
      { slot: "acc-1", generation: 4, peerId: 77, beforeId: null, limit: 50 },
      pageFetcher,
    );

    // Page waits for prefetch to settle before calling its own fetcher.
    await Promise.resolve();
    expect(pageFetcher).not.toHaveBeenCalled();

    // Even if prefetch fails, historyPage still invokes its own fetcher and resolves HistoryPage.
    prefDef.reject(new Error("FLOOD_WAIT"));
    await expect(prefetchPromise).rejects.toThrow("FLOOD_WAIT");

    const expected = makePage(777);
    pageDef.resolve(expected);
    const resolved = await pagePromise;
    expect(pageFetcher).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(expected);
  });

  it("clearHistoryFlights(slot) clears only that slot and prevents stale settle from clobbering newer flights", async () => {
    const oldDef = deferred<HistoryPage>();
    const otherDef = deferred<HistoryPage>();
    const newDef = deferred<HistoryPage>();

    const oldP = runHistoryPageFlight(
      { slot: "acc-1", generation: 1, peerId: 10, beforeId: null, limit: 50 },
      () => oldDef.promise,
    );
    const otherP = runHistoryPageFlight(
      { slot: "acc-2", generation: 1, peerId: 10, beforeId: null, limit: 50 },
      () => otherDef.promise,
    );

    clearHistoryFlights("acc-1");

    const newFetcher = vi.fn(() => newDef.promise);
    const newP1 = runHistoryPageFlight(
      { slot: "acc-1", generation: 1, peerId: 10, beforeId: null, limit: 50 },
      newFetcher,
    );
    expect(newP1).not.toBe(oldP);
    expect(newFetcher).toHaveBeenCalledTimes(1);

    // Old flight settles first; must NOT remove newP1 from the active map.
    oldDef.resolve(makePage(1));
    await oldP;

    const newP2 = runHistoryPageFlight(
      { slot: "acc-1", generation: 1, peerId: 10, beforeId: null, limit: 50 },
      newFetcher,
    );
    expect(newP2).toBe(newP1);

    newDef.resolve(makePage(2));
    otherDef.resolve(makePage(3));
    expect((await newP1).serverHeadId).toBe(2);
    expect((await otherP).serverHeadId).toBe(3);
  });
});
