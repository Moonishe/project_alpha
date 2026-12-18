import { afterEach, describe, expect, it, vi } from "vitest";
import { createSelectedTargetWarmup } from "./selectedTargetWarmup";

afterEach(() => vi.useRealTimers());

describe("selected target local warmup", () => {
  it("debounces keyboard focus and pointer hover once and cancels short visits", async () => {
    vi.useFakeTimers();
    const node = document.createElement("button");
    const warm = vi.fn().mockResolvedValue(undefined);
    const action = createSelectedTargetWarmup(node, { slot: "111", peerId: 7 }, warm);
    node.dispatchEvent(new Event("pointerenter"));
    await vi.advanceTimersByTimeAsync(79);
    expect(warm).not.toHaveBeenCalled();
    node.dispatchEvent(new Event("pointerleave"));
    await vi.advanceTimersByTimeAsync(1);
    expect(warm).not.toHaveBeenCalled();
    node.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(80);
    expect(warm).toHaveBeenCalledExactlyOnceWith("111", 7);
    node.dispatchEvent(new Event("pointerenter"));
    await vi.advanceTimersByTimeAsync(100);
    expect(warm).toHaveBeenCalledTimes(1);
    action.destroy();
  });

  it("retargets recycled rows and never keeps a timer after destruction", async () => {
    vi.useFakeTimers();
    const node = document.createElement("button");
    const warm = vi.fn().mockResolvedValue(undefined);
    const action = createSelectedTargetWarmup(node, { slot: "111", peerId: 7 }, warm);
    node.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60);
    action.update({ slot: "222", peerId: 8 });
    await vi.advanceTimersByTimeAsync(80);
    expect(warm).toHaveBeenCalledExactlyOnceWith("222", 8);
    action.update({ slot: "222", peerId: 9, enabled: false });
    await vi.advanceTimersByTimeAsync(80);
    expect(warm).toHaveBeenCalledTimes(1);
    action.update({ slot: "222", peerId: 9 });
    action.destroy();
    await vi.advanceTimersByTimeAsync(80);
    expect(warm).toHaveBeenCalledTimes(1);
  });
});
