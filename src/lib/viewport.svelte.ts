/**
 * Shared viewport plumbing for lazy media.
 *
 * The chat can hold thousands of bubbles, and each used to build its own
 * IntersectionObservers (near/far margins) and register its own
 * `visibilitychange` listener. This module keeps exactly one listener for the
 * page and one observer per `rootMargin`, fanning entries out to the element
 * callbacks that asked for them.
 *
 * Test compatibility: the suites swap `globalThis.IntersectionObserver` for a
 * controllable stub whose `unobserve()` is a no-op but whose `disconnect()` is
 * observable. Buckets are therefore keyed by the constructor instance that
 * created them plus the margin, and an empty bucket is `disconnect()`ed and
 * dropped instead of being reused.
 */

/** One subscriber for an element inside a rootMargin bucket. */
type EntryCallback = (entry: IntersectionObserverEntry) => void;

interface Bucket {
  io: IntersectionObserver;
  subscribers: Map<Element, Set<EntryCallback>>;
}

/** Buckets keyed first by the observer constructor, then by rootMargin. */
const pools = new Map<typeof IntersectionObserver, Map<string, Bucket>>();

let visibleState = $state(true);

if (typeof document !== "undefined") {
  const update = () => {
    visibleState = document.visibilityState === "visible";
  };
  update();
  document.addEventListener("visibilitychange", update);
}

/**
 * Whether the window is currently visible. A single shared
 * `visibilitychange` listener feeds every component that reads this.
 */
export function pageVisible(): boolean {
  return visibleState;
}

/**
 * Drops subscribers whose element left the document without unsubscribing.
 * Svelte effects normally clean up on unmount, but a wiped DOM (tests, or a
 * container removed abruptly) strands entries; reaping them here keeps their
 * dead observer from being reused when a new element subscribes.
 */
function reapDetached(bucket: Bucket): void {
  for (const el of [...bucket.subscribers.keys()]) {
    if (!el.isConnected) {
      bucket.io.unobserve(el);
      bucket.subscribers.delete(el);
    }
  }
}

/**
 * Observes `el` with a shared observer for `rootMargin` and calls `cb` with
 * each entry for that element. Returns an unsubscribe function; the observer
 * is disconnected and its bucket dropped once the last subscriber leaves.
 */
export function observeInViewport(
  el: Element,
  rootMargin: string,
  cb: EntryCallback,
): () => void {
  const ctor = globalThis.IntersectionObserver;
  // No observer API (SSR): the caller's initial state stands.
  if (!ctor) return () => {};

  let byMargin = pools.get(ctor);
  if (!byMargin) {
    byMargin = new Map();
    pools.set(ctor, byMargin);
  }

  let bucket = byMargin.get(rootMargin);
  if (bucket) {
    reapDetached(bucket);
    // Everyone left without cleaning up: this observer only targets detached
    // nodes now. Disconnect it and start a fresh bucket (TestIO observes
    // disconnect(), not unobserve()).
    if (bucket.subscribers.size === 0) {
      bucket.io.disconnect();
      byMargin.delete(rootMargin);
      bucket = undefined;
    }
  }

  if (!bucket) {
    const subscribers = new Map<Element, Set<EntryCallback>>();
    const io = new ctor((entries) => {
      for (const entry of entries) {
        const callbacks = subscribers.get(entry.target);
        if (!callbacks) continue;
        for (const callback of callbacks) callback(entry);
      }
    }, { rootMargin });
    bucket = { io, subscribers };
    byMargin.set(rootMargin, bucket);
  }

  const active = bucket;
  let callbacks = active.subscribers.get(el);
  if (!callbacks) {
    callbacks = new Set();
    active.subscribers.set(el, callbacks);
    active.io.observe(el);
  }
  callbacks.add(cb);

  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    const current = active.subscribers.get(el);
    if (!current) return;
    current.delete(cb);
    if (current.size > 0) return;
    active.subscribers.delete(el);
    active.io.unobserve(el);
    if (active.subscribers.size > 0) return;
    active.io.disconnect();
    const bucketMap = pools.get(ctor);
    if (bucketMap?.get(rootMargin) === active) bucketMap.delete(rootMargin);
    if (bucketMap && bucketMap.size === 0) pools.delete(ctor);
  };
}