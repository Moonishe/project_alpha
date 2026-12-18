import { describe, expect, it, vi } from "vitest";
import { dispatchProxyHealth, observeProxyHealth } from "./proxyHealth";
import type { UiEventEnvelope } from "./ipc";

describe("proxy health event observers", () => {
  it("uses the existing envelope stream and releases observers on unmount", () => {
    const listener = vi.fn();
    const stop = observeProxyHealth(listener);
    const health = { proxyId: "active", latencyMs: 12, status: "online" as const, checkedAt: 100 };
    const events: UiEventEnvelope[] = [
      { account: "a", event: { type: "connection", online: true } },
      { account: "a", event: { type: "proxyHealth", ...health } },
    ];
    dispatchProxyHealth(events);
    expect(listener).toHaveBeenCalledExactlyOnceWith(health);
    stop();
    dispatchProxyHealth(events);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
