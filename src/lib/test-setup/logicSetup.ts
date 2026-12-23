import { afterEach, vi } from "vitest";

// Reset spies, global stubs, and fake timers after every pure-logic test so
// no file can leak mocks/globals/timers into subsequent tests under shuffling.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
