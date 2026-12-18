import { describe, expect, it } from "vitest";
import { ReadParticipantsCache } from "./readParticipantsCache";

describe("ReadParticipantsCache", () => {
  it("reuses a value until the 30-second TTL expires, then reloads it", async () => {
    let now = 1_000;
    let loads = 0;
    const cache = new ReadParticipantsCache<number>({ now: () => now });
    const load = () => ++loads;

    await expect(cache.getOrLoad("slot-a", 10, 20, load)).resolves.toBe(1);
    now += 29_999;
    await expect(cache.getOrLoad("slot-a", 10, 20, load)).resolves.toBe(1);
    expect(loads).toBe(1);

    now += 1;
    expect(cache.size).toBe(0);
    await expect(cache.getOrLoad("slot-a", 10, 20, load)).resolves.toBe(2);
    expect(loads).toBe(2);
  });

  it("includes slot, peer ID and message ID in the key without delimiter collisions", async () => {
    let loads = 0;
    const cache = new ReadParticipantsCache<number>();
    const load = () => ++loads;

    await expect(cache.getOrLoad("slot:a", "peer", "message", load)).resolves.toBe(1);
    await expect(cache.getOrLoad("slot", "a:peer", "message", load)).resolves.toBe(2);
    await expect(cache.getOrLoad("slot:a", "peer", "message:other", load)).resolves.toBe(3);
    await expect(cache.getOrLoad("slot:b", "peer", "message", load)).resolves.toBe(4);
    expect(loads).toBe(4);
  });

  it("coalesces concurrent calls for the same slot, peer and message", async () => {
    let finish!: (participants: string[]) => void;
    const result = new Promise<string[]>((resolve) => { finish = resolve; });
    let loads = 0;
    const cache = new ReadParticipantsCache<string[]>();
    const first = cache.getOrLoad("slot", 42, 99, () => { loads++; return result; });
    const second = cache.getOrLoad("slot", 42, 99, () => { loads++; return ["duplicate"]; });

    expect(second).toBe(first);
    expect(loads).toBe(0); // loader starts in a microtask, after duplicate lookup
    finish(["alice", "bob"]);
    await expect(Promise.all([first, second])).resolves.toEqual([["alice", "bob"], ["alice", "bob"]]);
    expect(loads).toBe(1);
  });

  it("keeps the cache bounded and evicts the least recently used result", async () => {
    const cache = new ReadParticipantsCache<number>({ maxEntries: 2 });
    const calls = new Map<number, number>();
    const load = (id: number) => () => {
      const count = (calls.get(id) ?? 0) + 1;
      calls.set(id, count);
      return count;
    };

    await cache.getOrLoad("s", 1, 1, load(1));
    await cache.getOrLoad("s", 1, 2, load(2));
    await cache.getOrLoad("s", 1, 1, load(1)); // make message 1 most recent
    await cache.getOrLoad("s", 1, 3, load(3)); // evicts message 2
    expect(cache.size).toBe(2);
    await expect(cache.getOrLoad("s", 1, 1, load(1))).resolves.toBe(1);
    await expect(cache.getOrLoad("s", 1, 2, load(2))).resolves.toBe(2);
    expect(calls.get(1)).toBe(1);
    expect(calls.get(2)).toBe(2);
    expect(cache.size).toBeLessThanOrEqual(2);
  });

  it("defaults to a maximum of 256 entries", async () => {
    const cache = new ReadParticipantsCache<number>();
    for (let messageId = 0; messageId <= 256; messageId++) {
      await cache.getOrLoad("slot", 1, messageId, () => messageId);
    }
    expect(cache.size).toBe(256);
  });

  it("does not cache rejected requests and supports explicit clearing", async () => {
    const cache = new ReadParticipantsCache<string>();
    await expect(cache.getOrLoad("s", 1, 1, () => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
    await expect(cache.getOrLoad("s", 1, 1, () => "retry")).resolves.toBe("retry");
    expect(cache.size).toBe(1);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});
