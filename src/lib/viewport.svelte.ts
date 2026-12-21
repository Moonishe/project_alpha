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
 * created them plus the margin — in a WeakMap, so a replaced constructor's
 * bucket map does not outlive it — and an empty bucket is `disconnect()`ed and
 * dropped instead of being reused.
 */

/** One subscriber for an element inside a rootMargin bucket. */
type EntryCallback = (entry: IntersectionObserverEntry) => void;

interface Bucket {
  io: IntersectionObserver;
  subscribers: Map<Element, Set<EntryCallback>>;
  /** Set while a sweep is pending in the current microtask (throttle). */
  reapPending: boolean;
}

/** Buckets keyed first by the observer constructor, then by rootMargin. */
const pools = new WeakMap<typeof IntersectionObserver, Map<string, Bucket>>();

let visibleState = $state(true);

if (typeof document !== "undefined") {
  const update = () => {
    visibleState = document.visibilityState === "visible";
  };
  const wakeIfHidden = () => {
    if (!visibleState && (document.visibilityState === "visible" || document.hasFocus?.())) {
      visibleState = true;
    }
  };
  const wakeOnInput = () => {
    if (!visibleState) visibleState = true;
  };
  update();
  document.addEventListener("visibilitychange", update);
  if (typeof window !== "undefined") {
    window.addEventListener("focus", wakeIfHidden, { passive: true });
    window.addEventListener("pageshow", update, { passive: true });
    window.addEventListener("pointerdown", wakeOnInput, { passive: true, capture: true });
    window.addEventListener("keydown", wakeOnInput, { passive: true, capture: true });
    window.addEventListener("wheel", wakeOnInput, { passive: true, capture: true });
    window.addEventListener("pointermove", wakeOnInput, { passive: true, capture: true });
  }
}

/**
 * Whether the window is currently visible. A single shared
 * `visibilitychange` listener feeds every component that reads this.
 */
export function pageVisible(): boolean {
  return visibleState;
}

/** Explicitly marks the page visible (e.g. when Tauri reports a visible unminimized window). */
export function markPageVisible(): void {
  if (!visibleState) visibleState = true;
}

/** Svelte attachment for looping CSS effects that can keep the compositor busy off screen. */
export function pauseOutsideViewport(node: HTMLElement): () => void {
  const stop = observeInViewport(node, "0px", (entry) => {
    node.style.animationPlayState = entry.isIntersecting ? "" : "paused";
  });
  return () => {
    stop();
    node.style.animationPlayState = "";
  };
}

/**
 * Drops subscribers whose element left the document without unsubscribing.
 * Svelte effects normally clean up on unmount, but a wiped DOM (tests, or a
 * container removed abruptly) strands entries; reaping them here keeps their
 * dead observer from being reused when a new element subscribes.
 *
 * A subscription sweep is throttled to one per microtask per bucket: a flush
 * that mounts hundreds of rows used to rescan every earlier subscriber on each
 * `observeInViewport` call (O(n²)). The flag resets in a microtask, so the next
 * task re-checks; production cleanup always runs via Svelte, and reap is only
 * the safety net for a DOM wiped without it.
 */
function reapDetached(bucket: Bucket): void {
  if (bucket.reapPending) return;
  bucket.reapPending = true;
  queueMicrotask(() => {
    bucket.reapPending = false;
  });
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
      // Per-entry fan-out preserves batch order. A subscriber runs once per
      // entry whose target it registered; for the one-entry-per-target batches
      // browsers deliver this is equivalent to the old `entries.some(target)`
      // gate. If the same target ever appeared twice in one batch, the
      // subscriber would run twice (each run sees only its own entry, i.e.
      // last-wins) instead of once with an ORed result — harmless for the
      // near/far set-state callbacks here.
      for (const entry of entries) {
        const callbacks = subscribers.get(entry.target);
        if (!callbacks) continue;
        for (const callback of callbacks) callback(entry);
      }
    }, { rootMargin });
    bucket = { io, subscribers, reapPending: false };
    byMargin.set(rootMargin, bucket);
  }

  const active = bucket;
  let callbacks = active.subscribers.get(el);
  const firstForElement = callbacks === undefined;
  if (!callbacks) {
    callbacks = new Set();
    active.subscribers.set(el, callbacks);
  }
  // Register before observing: a synchronous test observer may deliver an
  // entry from observe() itself, and the callback must already be reachable.
  callbacks.add(cb);
  if (firstForElement) active.io.observe(el);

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
  };
}
