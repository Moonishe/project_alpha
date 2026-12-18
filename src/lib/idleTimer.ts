/** Move the deadline on each event without allocating and cancelling a
 * timeout on every frame. Use monotonic time so clock changes cannot defer the callback. */
export function createIdleTimer(defaultDelay: number, onIdle: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  function check() {
    const remaining = due - performance.now();
    if (remaining > 0) {
      timer = setTimeout(check, Math.ceil(remaining));
      return;
    }
    timer = undefined;
    onIdle();
  }
  return {
    get pending() { return timer !== undefined; },
    schedule(delay = defaultDelay) {
      const next = performance.now() + delay;
      if (timer !== undefined && next < due) {
        clearTimeout(timer);
        timer = undefined;
      }
      due = next;
      timer ??= setTimeout(check, delay);
    },
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
