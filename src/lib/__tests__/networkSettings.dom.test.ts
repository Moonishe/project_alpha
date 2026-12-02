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

    const { getByLabelText, getByText } = render(NetworkSettingsSection, {
      props: { privacy: base },
    });
    await settle();

    await fireEvent.click(getByText("+ Подписка"));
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
    await fireEvent.change(routeSelect, { target: { value: "tgWsProxy" } });
    await settle();
    expect(callsOf("net_set_media_route").length).toBe(1);
  });
});
