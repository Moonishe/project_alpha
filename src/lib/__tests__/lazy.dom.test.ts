import type { Component } from "svelte";
import { describe, expect, it, vi } from "vitest";
import { lazyComponent } from "../lazy.svelte";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("lazyComponent", () => {
  it("keeps loading true when a retry starts right after failure before the first finalizer runs", async () => {
    const first = deferred<{ default: Component }>();
    const second = deferred<{ default: Component }>();
    let calls = 0;
    let retryPromise: Promise<Component | null> | null = null;
    const lazy = lazyComponent(() => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {
      // Runs synchronously in the `.catch()` window after `inflight = null; hasError = true;`
      // and strictly before the first promise's `.finally()` runs.
      if (lazy.error && calls === 1) {
        retryPromise = lazy.load();
      }
    });

    try {
      const firstLoad = lazy.load();
      expect(lazy.loading).toBe(true);

      first.reject(new Error("chunk failed"));
      await firstLoad;
      await Promise.resolve();

      expect(calls).toBe(2);
      expect(retryPromise).not.toBeNull();
      expect(lazy.loading).toBe(true);

      const FakeComponent = (() => ({})) as unknown as Component;
      second.resolve({ default: FakeComponent });
      await retryPromise;
      await Promise.resolve();

      expect(lazy.loading).toBe(false);
      expect(lazy.error).toBe(false);
      expect(lazy.current).toBe(FakeComponent);
    } finally {
      errSpy.mockRestore();
    }
  });
});
