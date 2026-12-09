import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import NetworkSettingsSection from "../NetworkSettingsSection.svelte";
import { makeSettings } from "../test-setup/fixtures";
import { callsOf, resetTauriMock, stubCommand } from "../test-setup/tauri";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

beforeEach(() => {
  resetTauriMock();
});

afterEach(() => {
  cleanup();
});

describe("NetworkSettingsSection", () => {
  it("toggles TG WS-Proxy, updates auto-download guard, and opens Network Inspector", async () => {
    const base = makeSettings();
    stubCommand("net_set_tg_ws_proxy", (args: unknown[]) => {
      const p = args[0] as { enabled: boolean; dcMap: string };
      return { ...base, tgWsProxyEnabled: p.enabled, tgWsProxyDcMap: p.dcMap };
    });
    stubCommand("set_setting", () => ({ ...base, blockArchiveAutoDownload: true }));
    stubCommand("net_logs_list", () => [
      {
        id: 1,
        tsMs: 1700000000,
        kind: "ws",
        method: "WSS",
        target: "wss://kws2.web.telegram.org/apiws",
        status: 101,
        durationMs: 42,
        ok: true,
        detail: "DC2",
      },
    ]);

    const { getByLabelText, getByText } = render(NetworkSettingsSection, {
      props: { privacy: base },
    });
    await settle();

    const wsToggle = getByLabelText("Встроенный TG WS-Proxy").querySelector("input")!;
    await fireEvent.click(wsToggle);
    await settle();
    expect(callsOf("net_set_tg_ws_proxy").length).toBe(1);

    const archiveToggle = getByLabelText("Блокировать автозагрузку архивов").querySelector("input")!;
    await fireEvent.click(archiveToggle);
    await settle();
    expect(callsOf("set_setting").length).toBe(1);

    await fireEvent.click(getByText("Открыть"));
    await settle();
    expect(getByText("wss://kws2.web.telegram.org/apiws")).toBeTruthy();
  });

  it("adds and refreshes URL subscriptions with traffic/expiry info and sets split media route", async () => {
    const base = makeSettings();
    const savedSub = {
      id: "sub-1",
      name: "Work VPN",
      url: "https://sub.example.test/vless",
      userAgent: "v2rayNG/1.8.23",
      sendHwid: true,
      autoUpdateHours: 12,
      lastUpdatedAt: 1_750_000_000,
      lastError: "",
      uploadBytes: 1024 ** 3,
      downloadBytes: 2 * 1024 ** 3,
      totalBytes: 100 * 1024 ** 3,
      expireAt: 1_893_456_000,
      nodeCount: 3,
    };
    stubCommand("net_save_subscription", () => ({
      ...base,
      proxySubscriptions: [savedSub],
    }));
    stubCommand("net_refresh_subscription", () => ({
      ...base,
      proxySubscriptions: [savedSub],
    }));
    stubCommand("net_set_media_route", (args: unknown[]) => {
      const p = args[0] as { mode: string; proxyId: string | null };
      return { ...base, proxySubscriptions: [savedSub], mediaRouteMode: p.mode, mediaProxyId: p.proxyId };
    });

    const { getByLabelText, getByRole, getByText, queryByText } = render(NetworkSettingsSection, {
      props: { privacy: base },
    });
    await settle();

    expect(queryByText("+ Подписка")).toBeNull();
    await fireEvent.click(getByRole("button", { name: "Подписка" }));
    await settle();

    await fireEvent.input(getByLabelText("URL подписки"), {
      target: { value: "https://sub.example.test/vless" },
    });
    await fireEvent.input(getByLabelText("User-Agent подписки"), {
      target: { value: "v2rayNG/1.8.23" },
    });
    await fireEvent.click(getByText("Добавить и загрузить"));
    await settle();

    expect(callsOf("net_save_subscription").length).toBe(1);
    expect(callsOf("net_refresh_subscription").length).toBe(1);
    expect(getByText("Work VPN")).toBeTruthy();
    expect(getByText("3 узл.")).toBeTruthy();
    expect(getByText(/3\.0 ГБ \/ 100\.0 ГБ/)).toBeTruthy();

    const routeSelect = getByLabelText("Маршрут для файлов и медиа") as HTMLSelectElement;
    await fireEvent.change(routeSelect, { target: { value: "ws" } });
    await settle();
    expect(callsOf("net_set_media_route").length).toBe(1);
  });

  it("keeps WS lastError visible even after previous successful WS connections", async () => {
    const base = { ...makeSettings(), tgWsProxyEnabled: true };
    stubCommand("net_status", () => ({
      effectiveRoute: "tg-ws-proxy",
      mediaRoute: "same",
      stallEvents: 0,
      wsStats: {
        activeTunnels: 0,
        wsConnections: 3,
        tcpFallbacks: 1,
        bytesUp: 512,
        bytesDown: 0,
        lastDc: 2,
        lastError: "DC2: WS closed before MTProto response (WsRead(\"EOF\"))",
      },
    }));

    const { getByText } = render(NetworkSettingsSection, {
      props: { privacy: base },
    });
    await settle();

    expect(getByText(/WS closed before MTProto response/)).toBeTruthy();
  });

  it("matches canonical subscription URL and closes add form even if initial refresh fails (#065)", async () => {
    const base = makeSettings();
    const savedSub = {
      id: "sub-canonical",
      name: "sub.example.test",
      url: "https://sub.example.test/list",
      userAgent: "",
      sendHwid: false,
      autoUpdateHours: 12,
      lastUpdatedAt: null,
      lastError: "",
      uploadBytes: null,
      downloadBytes: null,
      totalBytes: null,
      expireAt: null,
      nodeCount: 0,
    };
    stubCommand("net_save_subscription", () => ({
      ...base,
      proxySubscriptions: [savedSub],
    }));
    stubCommand("net_refresh_subscription", () => {
      throw new Error("timeout");
    });

    const { getByLabelText, getByRole, getByText, queryByLabelText } = render(NetworkSettingsSection, {
      props: { privacy: base },
    });
    await settle();

    await fireEvent.click(getByRole("button", { name: "Подписка" }));
    await settle();

    await fireEvent.input(getByLabelText("URL подписки"), {
      target: { value: "HTTPS://SUB.EXAMPLE.TEST/list" },
    });
    await fireEvent.click(getByText("Добавить и загрузить"));
    await settle();

    expect(callsOf("net_refresh_subscription")[0]?.args).toEqual([{ id: "sub-canonical" }]);
    expect(queryByLabelText("URL подписки")).toBeNull();
  });

  it("does not highlight pool proxy as active while TG WS-Proxy overrides it and shows insecure badge (#093)", async () => {
    const base = {
      ...makeSettings(),
      tgWsProxyEnabled: true,
      proxyEnabled: true,
      activeProxyId: "p1",
      proxies: [
        {
          id: "p1",
          kind: "vless" as const,
          label: "Node A",
          host: "node.example",
          port: 443,
          username: "00000000-0000-0000-0000-000000000001",
          password: "",
          secret: "",
          sni: "node.example",
          transport: "tcp",
          path: "",
          wsHost: "",
          security: "tls",
          alpn: "",
          insecure: true,
          flow: "",
          subscriptionId: null,
          enabled: true,
          lastPingMs: 44,
          lastCheckedAt: 1_750_000_000,
        },
      ],
    };

    const { container, getByText } = render(NetworkSettingsSection, {
      props: { privacy: base },
    });
    await settle();

    expect(container.querySelector(".net-proxy-item.active")).toBeNull();
    expect(getByText("перекрыт WS")).toBeTruthy();
    expect(getByText("без проверки TLS")).toBeTruthy();
  });

  it("renders a collapsed advanced disclosure by default and switches connection modes via the 3-tile chooser", async () => {
    const base = makeSettings();
    stubCommand("net_set_tg_ws_proxy", (args: unknown[]) => {
      const p = args[0] as { enabled: boolean; dcMap: string };
      return { ...base, tgWsProxyEnabled: p.enabled, tgWsProxyDcMap: p.dcMap };
    });
    stubCommand("net_set_proxy_enabled", (args: unknown[]) => {
      const p = args[0] as { enabled: boolean };
      return { ...base, tgWsProxyEnabled: false, proxyEnabled: p.enabled };
    });

    const { container, getByRole } = render(NetworkSettingsSection, {
      props: { privacy: base },
    });
    await settle();

    const advanced = container.querySelector<HTMLDetailsElement>("details.net-advanced");
    expect(advanced).not.toBeNull();
    expect(advanced!.open).toBe(false);

    const wsTile = getByRole("radio", { name: /WS-обход/ });
    await fireEvent.click(wsTile);
    await settle();
    expect(callsOf("net_set_tg_ws_proxy")).toHaveLength(1);
    expect(wsTile.getAttribute("aria-checked")).toBe("true");

    const proxyTile = getByRole("radio", { name: /Свой прокси/ });
    await fireEvent.click(proxyTile);
    await settle();
    expect(callsOf("net_set_proxy_enabled")).toHaveLength(1);
    expect(proxyTile.getAttribute("aria-checked")).toBe("true");
    expect(proxyTile.getAttribute("tabindex")).toBe("0");
    expect(wsTile.getAttribute("tabindex")).toBe("-1");

    // ArrowLeft navigates back to WS-обход and does NOT commit unsaved DC:IP draft text.
    const dcInput = container.querySelector<HTMLInputElement>('input[aria-label="Свои DC:IP для TG WS-Proxy"]')!;
    await fireEvent.input(dcInput, { target: { value: "2:1.2.3.4" } });
    await fireEvent.keyDown(proxyTile, { key: "ArrowLeft" });
    await settle();
    const wsCalls = callsOf("net_set_tg_ws_proxy");
    expect((wsCalls[wsCalls.length - 1]?.args[0] as { dcMap: string }).dcMap).toBe("");
  });
});
