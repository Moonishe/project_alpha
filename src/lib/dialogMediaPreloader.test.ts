import { describe, expect, it } from "vitest";
import { DialogMediaPreloader, mediaPreloadEligible } from "./dialogMediaPreloader";

const target = (messageId: number, slot = "111") => ({ slot, peerId: 7, messageId });
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe("bounded speculative media preloader", () => {
  it("keeps at most two unsettled loads and aborts a former account before replacing it", async () => {
    const loads: Array<{ id: number; signal: AbortSignal; finish: () => void }> = [];
    const loader = new DialogMediaPreloader((row, signal) => new Promise<void>(finish => loads.push({ id: row.messageId, signal, finish })));
    loader.update([target(1), target(2), target(3)], true);
    await flush();
    expect(loads.map(row => row.id)).toEqual([1, 2]);
    loader.update([target(4, "222"), target(5, "222")], true);
    expect(loads.every(row => row.signal.aborted)).toBe(true);
    await flush();
    expect(loads).toHaveLength(2);
    loads[0].finish();
    await flush();
    expect(loads.map(row => row.id)).toEqual([1, 2, 4]);
    loads[1].finish();
    await flush();
    expect(loads.map(row => row.id)).toEqual([1, 2, 4, 5]);
    loader.update([], false);
    expect(loads[2].signal.aborted).toBe(true);
    expect(loads[3].signal.aborted).toBe(true);
    loads[2].finish(); loads[3].finish();
    loader.dispose();
  });

  it("does not retry failures on every render or begin work after dispose", async () => {
    let calls = 0;
    const loader = new DialogMediaPreloader(async () => { calls++; throw Error("offline"); });
    loader.update([target(1)], true);
    await flush();
    loader.update([target(1)], true);
    await flush();
    expect(calls).toBe(1);
    loader.update([], false);
    loader.update([target(1)], true);
    await flush();
    expect(calls).toBe(2);
    loader.dispose();
    loader.update([target(2)], true);
    await flush();
    expect(calls).toBe(2);
  });

  it("skips retained, ephemeral and spoiler media", () => {
    const photo = { kind: "photo", deleted: false, ephemeral: false, mediaSpoiler: false };
    expect(mediaPreloadEligible(photo)).toBe(true);
    for (const patch of [{ kind: "document" }, { deleted: true }, { ephemeral: true }, { mediaSpoiler: true }]) {
      expect(mediaPreloadEligible({ ...photo, ...patch })).toBe(false);
    }
  });
});
