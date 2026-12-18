import type { ProxyHealth, UiEventEnvelope } from "./ipc";

// Reuse the single account event channel. Opening network settings must never
// replace Main's subscription or start a second backend polling loop.
const listeners = new Set<(health: ProxyHealth) => void>();

export function observeProxyHealth(listener: (health: ProxyHealth) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function dispatchProxyHealth(envelopes: UiEventEnvelope[]): void {
  for (const { event } of envelopes) {
    if (event.type !== "proxyHealth") continue;
    const { proxyId, latencyMs, status, checkedAt } = event;
    const health: ProxyHealth = { proxyId, latencyMs, status, checkedAt };
    for (const listener of listeners) listener(health);
  }
}
