import { afterEach, expect, it, vi } from "vitest";
import { smoothWheel, notifySmoothScrollShift, stopSmoothScroll } from "../smoothScroll";

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const node = document.createElement("div");
  Object.defineProperties(node, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } });
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++id, fn);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  const action = smoothWheel(node, { enabled: true });
  const wheel = (cancelable = true) =>
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, cancelable }));
  return { action, frames, node, wheel };
}

it("settles at the compensated target and releases all frames on manual interruption", () => {
  const { action, frames, node, wheel } = setup();
  const advance = (time: number) => {
    const [key, fn] = Array.from(frames)[0];
    frames.delete(key);
    fn(time);
  };
  try {
    wheel();
    const start = performance.now();
    advance(start + 16);
    expect(node.scrollTop).toBeGreaterThan(0);
    expect(node.scrollTop).toBeLessThan(120);
    node.scrollTop += 30;
    notifySmoothScrollShift(node, 30);
    for (let i = 2; i < 80 && frames.size; i++) advance(start + 16 * i);
    expect(node.scrollTop).toBe(150);
    expect(frames.size).toBe(0);
    wheel();
    node.dispatchEvent(new KeyboardEvent("keydown", { key: "Home" }));
    expect(frames.size).toBe(0);
    wheel();
    node.dispatchEvent(new Event("pointerdown"));
    expect(frames.size).toBe(0);
    wheel();
    action.update({ enabled: false });
    expect(frames.size).toBe(0);
    expect(wheel()).toBe(true);
  } finally {
    action.destroy();
  }
});

it("yields to native scrolling when wheel cannot be cancelled", () => {
  const { action, frames, wheel } = setup();
  try {
    expect(wheel()).toBe(false);
    expect(frames.size).toBe(1);
    expect(wheel(false)).toBe(true);
    expect(frames.size).toBe(0);
  } finally {
    action.destroy();
  }
});

it("preserves anchor compensation but yields to a jump and cancels on destroy", () => {
  const { action, frames, node, wheel } = setup();
  wheel();
  node.scrollTop = 30;
  notifySmoothScrollShift(node, 30);
  expect(frames.size).toBe(1);
  node.scrollTop = 500;
  notifySmoothScrollShift(node, 30);
  expect(frames.size).toBe(0);
  wheel();
  expect(frames.size).toBe(1);
  action.destroy();
  expect(wheel()).toBe(true);
  expect(frames.size).toBe(0);
});

it("stopSmoothScroll halts active wheel momentum before explicit navigation", () => {
  const { action, frames, node, wheel } = setup();
  try {
    expect(wheel()).toBe(false);
    expect(frames.size).toBe(1);
    stopSmoothScroll(node);
    expect(frames.size).toBe(0);
    expect(node.scrollTop).toBe(0);
    // Re-engaging wheel after stop works, and destroy removes the stop handler cleanly.
    expect(wheel()).toBe(false);
    expect(frames.size).toBe(1);
    action.destroy();
    expect(frames.size).toBe(0);
    expect(() => stopSmoothScroll(node)).not.toThrow();
  } finally {
    action.destroy();
  }
});
