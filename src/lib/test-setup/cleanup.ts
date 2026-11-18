// Per-test teardown shared by the DOM setup file and the mount helper.
// Kept import-free so the setup file does not pull in Svelte/IPC modules.

const disposers: (() => void)[] = [];

/** Registers a teardown that runs after the current test (LIFO). */
export function onTestCleanup(dispose: () => void): void {
  disposers.push(dispose);
}

/** Runs every registered teardown; a failing one does not stop the rest. */
export function runTestCleanup(): void {
  while (disposers.length > 0) {
    const dispose = disposers.pop();
    try {
      dispose?.();
    } catch {
      // Teardown must never mask the test result.
    }
  }
}