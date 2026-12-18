vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("./test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, tick } from "svelte";
import NetworkSettingsSection from "./NetworkSettingsSection.svelte";
import { dispatchProxyHealth } from "./proxyHealth";
import { makeSettings } from "./test-setup/fixtures";
import { callsOf, resetTauriMock, stubCommand } from "./test-setup/tauri";
import type { NetStatus, ProxyEntry, ProxyHealth } from "./ipc";

const entry: ProxyEntry = {
  id: "active", label: "Local", kind: "socks5", host: "127.0.0.1", port: 1080,
  username: "", password: "", secret: "", sni: "", transport: "tcp", path: "/", wsHost: "",
  security: "tls", alpn: "", insecure: false, flow: "", enabled: true,
  subscriptionId: null, lastPingMs: null, lastCheckedAt: null,
};
const status: NetStatus = {
  effectiveRoute: "proxy", mediaRoute: "same", vpnActive: false, vpnBypassed: false,
  bridgePort: null, activeProxyId: "active", tgWsProxyEnabled: false, stallEvents: 0,
  wsStats: { activeTunnels: 0, wsConnections: 0, tcpFallbacks: 0, bytesUp: 0, bytesDown: 0, lastDc: 0, lastError: "" },
};
const health: ProxyHealth = { proxyId: "active", latencyMs: 15, status: "online", checkedAt: 1700000000 };

async function settle() {
  for (let n = 0; n < 5; n += 1) { await Promise.resolve(); await tick(); flushSync(); }
}
beforeEach(() => { resetTauriMock(); stubCommand("net_status", status); stubCommand("net_proxy_health", null); });
afterEach(cleanup);

describe("foreground proxy health UI", () => {
  it("shows live active-profile results and ignores a different profile", async () => {
    const view = render(NetworkSettingsSection, { props: { privacy: makeSettings({ proxyEnabled: true, activeProxyId: "active", proxies: [entry] }) } });
    await settle();
    expect(view.container.textContent).toContain("не проверен");
    dispatchProxyHealth([{ account: "slot", event: { type: "proxyHealth", ...health } }]);
    await settle();
    expect(view.container.textContent).toContain("проверен · 15 мс");
    expect(view.getByRole("status").textContent).toContain("автопроверка, пока окно активно");
    dispatchProxyHealth([{ account: "slot", event: { type: "proxyHealth", ...health, proxyId: "other" } }]);
    await settle();
    expect(view.queryByRole("status")).toBeNull();
  });

  it("checks only the active route manually and renders a failed handshake", async () => {
    stubCommand("net_check_active_proxy", { ...health, latencyMs: null, status: "offline" });
    const view = render(NetworkSettingsSection, { props: { privacy: makeSettings({ proxyEnabled: true, activeProxyId: "active", proxies: [entry] }) } });
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Проверить сейчас" }));
    await settle();
    expect(callsOf("net_check_active_proxy")).toHaveLength(1);
    expect(callsOf("net_check_all_proxies")).toHaveLength(0);
    expect(view.container.textContent).toContain("не отвечает");
  });

  it("does not let an older initial snapshot replace a live health event", async () => {
    let resolve!: (value: ProxyHealth) => void;
    stubCommand("net_proxy_health", () => new Promise<ProxyHealth>((done) => { resolve = done; }));
    const view = render(NetworkSettingsSection, { props: { privacy: makeSettings({ proxyEnabled: true, activeProxyId: "active", proxies: [entry] }) } });
    await settle();
    dispatchProxyHealth([{ account: "slot", event: { type: "proxyHealth", ...health } }]);
    resolve({ ...health, latencyMs: null, status: "offline", checkedAt: 1 });
    await settle();
    expect(view.container.textContent).toContain("проверен · 15 мс");
  });
});
