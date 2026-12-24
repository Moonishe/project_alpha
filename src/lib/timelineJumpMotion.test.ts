import { describe, expect, it, vi } from "vitest";
import { startTimelineJump, type TimelineJumpPort } from "./timelineJumpMotion";

function harness(destination = 2000, initial = 1000, height = 700) {
  let top = initial;
  let target = destination;
  let current = true;
  let restricted = false;
  let now = 0;
  let id = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const writes: number[] = [];
  const cover = vi.fn();
  const finish = vi.fn();
  const port: TimelineJumpPort = {
    top: () => top, target: () => target, viewport: () => height,
    move: next => { writes.push(next); top = next; },
    current: () => current, restricted: () => restricted, veil: cover, finish,
  };
  const clock = {
    request: (cb: FrameRequestCallback) => { frames.set(++id, cb); return id; },
    cancel: (token: number) => { frames.delete(token); },
  };
  const tick = (ms = 16) => {
    now += ms;
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach(cb => cb(now));
  };
  return {
    port, clock, tick, frames, writes, cover, finish,
    setTarget: (value: number) => target = value,
    setTop: (value: number) => top = value,
    getTop: () => top,
    retire: () => current = false,
    restrict: () => restricted = true,
    run: () => { for (let i = 0; i < 50 && frames.size; i++) tick(); },
  };
}
describe("bounded scroll to timeline marker", () => {
  it.each([2000, 100])("animates a nearby target %s in monotonic frames and finishes once", destination => {
    const h = harness(destination);
    startTimelineJump(h.port, h.clock);
    h.run();
    expect(h.writes.length).toBeGreaterThan(5);
    expect(h.writes.length).toBeLessThan(30);
    expect(h.writes.every((n, i) => i === 0 || (n - h.writes[i - 1]) * Math.sign(destination - 1000) >= 0)).toBe(true);
    expect(Math.abs(h.getTop() - destination)).toBeLessThan(15);
    expect(h.finish.mock.calls).toEqual([[true]]);
    expect(h.frames.size).toBe(0);
    expect(h.cover.mock.calls).toEqual([[false]]);
  });
  it("skirts the enormous virtual interval behind a veil, then scrolls only nearby rows", () => {
    const h = harness(60000);
    startTimelineJump(h.port, h.clock);
    expect(h.cover.mock.calls).toEqual([[true]]);
    h.tick(16);
    h.tick(60);
    expect(h.writes).toEqual([]);
    h.tick(31);
    expect(h.writes).toEqual([60000 - 700 * 0.75]);
    expect(h.cover.mock.calls).toEqual([[true], [false]]);
    h.run();
    expect(h.writes.slice(1).every(top => top >= 59475 && top <= 60000)).toBe(true);
    expect(h.finish.mock.calls).toEqual([[true]]);
    expect(h.frames.size).toBe(0);
  });
  it("cancels without any delayed write on manual scroll or a newer request", () => {
    const h = harness(60000);
    const old = startTimelineJump(h.port, h.clock);
    h.tick();
    const before = h.writes.length;
    old.cancel();
    h.setTarget(1500);
    startTimelineJump(h.port, h.clock);
    h.run();
    expect(h.writes.slice(before).every(top => top <= 1500)).toBe(true);
    expect(h.finish.mock.calls).toEqual([[false], [true]]);
    const later = harness();
    startTimelineJump(later.port, later.clock);
    later.tick();
    later.setTop(850);
    later.tick();
    expect(later.finish.mock.calls).toEqual([[false]]);
    expect(later.frames.size).toBe(0);
  });
  it("honors policy instantly at start and when it changes in flight", () => {
    const h = harness();
    h.restrict();
    startTimelineJump(h.port, h.clock);
    expect(h.finish.mock.calls).toEqual([[true]]);
    expect(h.writes).toEqual([]);
    expect(h.frames.size).toBe(0);
    const mid = harness();
    startTimelineJump(mid.port, mid.clock);
    mid.tick();
    mid.restrict();
    mid.tick();
    expect(mid.finish.mock.calls).toEqual([[true]]);
    expect(mid.frames.size).toBe(0);
  });
  it("keeps legitimate anchor compensation alive and fences a retired pane", () => {
    const h = harness();
    const motion = startTimelineJump(h.port, h.clock);
    h.tick();
    h.setTop(1030);
    motion.shift(30);
    h.setTarget(2030);
    h.tick();
    expect(h.finish).not.toHaveBeenCalled();
    h.retire();
    h.tick();
    expect(h.finish.mock.calls).toEqual([[false]]);
    expect(h.frames.size).toBe(0);
  });
});
