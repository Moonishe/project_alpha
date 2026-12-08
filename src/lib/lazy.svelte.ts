import type { Component } from "svelte";

export interface LazyLoader<C extends Component<any, any, any>> {
  readonly current: C | null;
  readonly loading: boolean;
  readonly error: boolean;
  load: () => Promise<C | null>;
}

const pendingLoads = new Set<Promise<unknown>>();

export async function flushLazyComponents(): Promise<void> {
  while (pendingLoads.size > 0) {
    await Promise.allSettled([...pendingLoads]);
  }
}

/** Lazily loads a Svelte component module once on first demand and keeps it synchronous thereafter. */
export function lazyComponent<C extends Component<any, any, any>>(
  importer: () => Promise<{ default: C }>,
): LazyLoader<C> {
  let loaded = $state.raw<C | null>(null);
  let isLoading = $state(false);
  let hasError = $state(false);
  let inflight: Promise<C | null> | null = null;

  return {
    get current() {
      return loaded;
    },
    get loading() {
      return isLoading;
    },
    get error() {
      return hasError;
    },
    load() {
      if (loaded) return Promise.resolve(loaded);
      if (!inflight) {
        isLoading = true;
        hasError = false;
        const promise = importer()
          .then((mod) => {
            loaded = mod.default;
            hasError = false;
            return mod.default;
          })
          .catch((err) => {
            inflight = null;
            hasError = true;
            console.error("[lazy]", err);
            return null;
          })
          .finally(() => {
            if (inflight === promise) inflight = null;
            isLoading = inflight !== null;
            pendingLoads.delete(promise);
          });
        inflight = promise;
        pendingLoads.add(promise);
      }
      return inflight;
    },
  };
}
