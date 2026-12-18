import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import NetworkSetupModal from "../NetworkSetupModal.svelte";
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
  it("does not treat composition, modifiers or repeat Escape as a command in network setup", async () => {
    const onclose = vi.fn();
    stubCommand("get_settings", makeSettings());
    const view = render(NetworkSetupModal, { props: { onclose } });
    await settle();
    for (const extra of [{ isComposing: true }, { repeat: true }, { keyCode: 229 }]) {
      await fireEvent.keyDown(window, { key: "Escape", ...extra });
    }
    expect(onclose).not.toHaveBeenCalled();
    const direct = view.container.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')!;
    for (const extra of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { isComposing: true }]) {
      await fireEvent.keyDown(direct, { key: "ArrowRight", ...extra });
      await settle();
    }
    expect(callsOf("net_set_tg_ws_proxy")).toHaveLength(0);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("lets the user retry setup after a failed load and never implies direct mode during loading", async () => {
    stubCommand("get_settings", () => { throw new Error("offline"); });
    const view = render(NetworkSetupModal, { props: { onclose: vi.fn() } });
    await settle();
    expect(view.getByRole("alert")).toBeTruthy();
    expect(view.queryByText("Обычное подключение")).toBeNull();
    stubCommand("get_settings", makeSettings({ tgWsProxyEnabled: true }));
    await fireEvent.click(view.getByRole("button", { name: /Повторить/ }));
    await settle();
    expect(view.getByRole("radio", { name: /WS-обход/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("rolls advanced checkboxes and selects back to persisted values after failed writes", async () => {
    for (const key of ["net_set_media_route", "net_set_advanced", "set_setting"]) {
      stubCommand(key, () => { throw new Error("save failed"); });
    }
    const view = render(NetworkSettingsSection, { props: { privacy: makeSettings() } });
    await settle();
    for (const [label, next, initial] of [["Маршрут для файлов и медиа", "direct", "same"], ["Стратегия IP", "2", "0"], ["Таймаут авто-ротации", "30", "10"]]) {
      const select = view.getByLabelText(label) as HTMLSelectElement;
      await fireEvent.change(select, { target: { value: next } });
      await settle();
      expect(select.value).toBe(initial);
    }
    for (const label of ["Блокировать автозагрузку архивов", "Авто-ротация прокси"]) {
      const toggle = view.getByLabelText(label).querySelector("input")!;
      await fireEvent.click(toggle);
      await settle();
      expect(toggle.checked).toBe(false);
    }
    expect(view.container.textContent).toContain("save failed");
  });

  it("keeps edits made after an import started", async () => {
    let complete!: (next: ReturnType<typeof makeSettings>) => void;
    stubCommand("net_import_proxies", () => new Promise((resolve) => { complete = resolve; }));
    const view = render(NetworkSettingsSection, { props: { privacy: makeSettings() } });
    await fireEvent.click(view.getByText("Импорт"));
    const draft = view.container.querySelector<HTMLTextAreaElement>(".net-textarea")!;
    await fireEvent.input(draft, { target: { value: "draft 1" } });
    await fireEvent.click(view.getByText("Импортировать"));
    await fireEvent.input(draft, { target: { value: "draft 2" } });
    complete(makeSettings());
    await settle();
    expect(draft.isConnected).toBe(true);
    expect(draft.value).toBe("draft 2");
  });

  it("does not refresh another subscription when the saved entry is missing", async () => {
    const base = makeSettings();
    const existing = { id: "old", name: "Old", url: "https://existing.example.test/" };
    base.proxySubscriptions = [existing as typeof base.proxySubscriptions[number]];
    stubCommand("net_save_subscription", () => base);
    const view = render(NetworkSettingsSection, { props: { privacy: base } });
    await fireEvent.click(view.getByText("Подписка"));
    await fireEvent.input(view.getByLabelText("URL подписки"), { target: { value: "https://new.example.test/" } });
    await fireEvent.click(view.getByText("Добавить и загрузить"));
    await settle();
    expect(callsOf("net_refresh_subscription")).toHaveLength(0);
    expect(view.getByLabelText("URL подписки")).toBeTruthy();
    expect(view.container.textContent).toContain("найти добавленную подписку");
  });

  it("keeps a newer subscription draft during a save, resets per-subscription options after completion", async () => {
    const base = makeSettings();
    let complete!: () => void;
    stubCommand("net_save_subscription", (args: unknown[]) => {
      const entry = (args[0] as { subscription: object }).subscription;
      return new Promise((resolve) => { complete = () => resolve({ ...base, proxySubscriptions: [{ ...entry, id: "one" }] }); });
    });
    stubCommand("net_refresh_subscription", () => base);
    const view = render(NetworkSettingsSection, { props: { privacy: base } });
    await fireEvent.click(view.getByText("Подписка"));
    const url = view.getByLabelText("URL подписки") as HTMLInputElement;
    const checkbox = view.getByText("Передавать HWID").parentElement!.querySelector("input")!;
    await fireEvent.click(checkbox);
    await fireEvent.input(url, { target: { value: "https://one.example.test/" } });
    await fireEvent.click(view.getByText("Добавить и загрузить"));
    await fireEvent.input(url, { target: { value: "https://two.example.test/" } });
    complete();
    await settle();
    expect(url.isConnected).toBe(true);
    expect(url.value).toBe("https://two.example.test/");
    await fireEvent.click(view.getByText("Добавить и загрузить"));
    complete();
    await settle();
    await fireEvent.click(view.getByText("Подписка"));
    expect(view.getByText("Передавать HWID").parentElement!.querySelector("input")!.checked).toBe(false);
  });

  it("restores the existing media route when the proxy list has not loaded", async () => {
    const privacy = { ...makeSettings(), proxies: undefined } as unknown as ReturnType<typeof makeSettings>;
    const view = render(NetworkSettingsSection, { props: { privacy } });
    await settle();
    const route = view.getByLabelText("Маршрут для файлов и медиа") as HTMLSelectElement;
    await fireEvent.change(route, { target: { value: "proxy" } });
    await settle();
    expect(route.value).toBe("same");
    expect(view.getByText("Сначала добавьте прокси в пул выше.")).toBeTruthy();
    expect(callsOf("net_set_media_route")).toHaveLength(0);
  });

  it("keeps the inspector usable after an empty log response", async () => {
    stubCommand("net_logs_list", () => null);
    const view = render(NetworkSettingsSection, { props: { privacy: makeSettings() } });
    await fireEvent.click(view.getByText("Открыть"));
    await settle();
    expect(view.getByText("Записей пока нет.")).toBeTruthy();
    const filter = view.getByLabelText("Фильтр событий инспектора");
    await fireEvent.input(filter, { target: { value: "dns" } });
    await settle();
    expect(callsOf("net_logs_list")).toHaveLength(2);
    expect(view.getByText("Записей пока нет.")).toBeTruthy();
  });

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
    const proxyEntry = {
      id: "p1",
      kind: "socks5" as const,
      label: "Node 1",
      host: "127.0.0.1",
      port: 1080,
      username: "",
      password: "",
      secret: "",
      sni: "",
      transport: "",
      path: "",
      wsHost: "",
      security: "",
      alpn: "",
      insecure: false,
      flow: "",
      subscriptionId: null,
      enabled: true,
      lastPingMs: null,
      lastCheckedAt: null,
    };
    const base = { ...makeSettings(), proxies: [proxyEntry], activeProxyId: "p1" };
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

  it("keeps custom DoH provider+URL as local draft and saves atomically after validation (R27-1)", async () => {
    const base = makeSettings({ dohProvider: 0, customDohUrl: "" });
    stubCommand("net_set_advanced", (args: unknown[]) => {
      const p = args[0] as { dohProvider: number; customDohUrl: string };
      return { ...base, dohProvider: p.dohProvider, customDohUrl: p.customDohUrl };
    });
    const view = render(NetworkSettingsSection, { props: { privacy: base } });
    await settle();

    const dohSelect = view.getByLabelText("Провайдер DoH") as HTMLSelectElement;
    await fireEvent.change(dohSelect, { target: { value: "6" } });
    await settle();

    // Must reveal URL field without sending empty customDohUrl to Rust.
    expect(callsOf("net_set_advanced")).toHaveLength(0);
    const urlInput = view.getByLabelText("Свой DoH URL") as HTMLInputElement;
    expect(urlInput).toBeTruthy();

    // Rejects invalid non-HTTPS URL locally without IPC call.
    await fireEvent.input(urlInput, { target: { value: "http://dns.example.com/dns-query" } });
    await fireEvent.click(urlInput.parentElement!.querySelector("button")!);
    await settle();
    expect(callsOf("net_set_advanced")).toHaveLength(0);
    expect(view.getByRole("alert").textContent).toContain("HTTPS");

    // Saves provider 6 + valid URL atomically.
    await fireEvent.input(urlInput, { target: { value: "https://dns.example.com/dns-query" } });
    await fireEvent.click(urlInput.parentElement!.querySelector("button")!);
    await settle();
    expect(callsOf("net_set_advanced")).toHaveLength(1);
    expect(callsOf("net_set_advanced")[0]?.args[0]).toMatchObject({
      dohProvider: 6,
      customDohUrl: "https://dns.example.com/dns-query",
    });
  });

  it("does not disable working WS when selecting custom proxy with an empty pool, including mixed mode (R27-2)", async () => {
    for (const proxyEnabled of [false, true]) {
      resetTauriMock();
      const base = makeSettings({ tgWsProxyEnabled: true, proxyEnabled, proxies: [] });
      const view = render(NetworkSettingsSection, { props: { privacy: base } });
      await settle();

      const proxyTile = view.getByRole("radio", { name: /Свой прокси/ });
      await fireEvent.click(proxyTile);
      await settle();

      expect(callsOf("net_set_tg_ws_proxy")).toHaveLength(0);
      expect(callsOf("net_set_proxy_enabled")).toHaveLength(0);
      expect(view.getByRole("radio", { name: /WS-обход/ }).getAttribute("aria-checked")).toBe("true");
      expect(view.getByLabelText("Хост прокси")).toBeTruthy();
      expect(view.container.textContent).toContain("текущее подключение сохранено");
      cleanup();
    }
  });

  it("distinguishes configured, failed, and verified proxy health in hero styling (R27-3)", async () => {
    stubCommand("net_status", () => ({
      effectiveRoute: "proxy",
      mediaRoute: "same",
      stallEvents: 0,
      vpnActive: false,
      vpnBypassed: false,
      wsStats: null,
    }));
    const makeProxy = (lastPingMs: number | null, lastCheckedAt: number | null) => ({
      id: "p1",
      kind: "socks5" as const,
      label: "Edge Proxy",
      host: "proxy.example",
      port: 1080,
      username: "",
      password: "",
      secret: "",
      sni: "",
      transport: "",
      path: "",
      wsHost: "",
      security: "",
      alpn: "",
      insecure: false,
      flow: "",
      subscriptionId: null,
      enabled: true,
      lastPingMs,
      lastCheckedAt,
    });

    // 1. Configured, never checked -> NOT green (no is-ok), shows "не проверен".
    const view = render(NetworkSettingsSection, {
      props: {
        privacy: makeSettings({
          tgWsProxyEnabled: false,
          proxyEnabled: true,
          activeProxyId: "p1",
          proxies: [makeProxy(null, null)],
        }),
      },
    });
    await settle();
    const hero = view.container.querySelector(".net-hero")!;
    expect(hero.classList.contains("is-ok")).toBe(false);
    expect(hero.classList.contains("is-err")).toBe(false);
    expect(hero.textContent).toContain("не проверен");

    // 2. Checked and failed (lastPingMs === null, lastCheckedAt !== null) -> error styling.
    await view.rerender({
      privacy: makeSettings({
        tgWsProxyEnabled: false,
        proxyEnabled: true,
        activeProxyId: "p1",
        proxies: [makeProxy(null, 1_750_000_000)],
      }),
    });
    await settle();
    expect(hero.classList.contains("is-ok")).toBe(false);
    expect(hero.classList.contains("is-err")).toBe(true);
    expect(hero.textContent).toContain("не отвечает");

    // 3. Verified ping -> green success styling.
    await view.rerender({
      privacy: makeSettings({
        tgWsProxyEnabled: false,
        proxyEnabled: true,
        activeProxyId: "p1",
        proxies: [makeProxy(42, 1_750_000_050)],
      }),
    });
    await settle();
    expect(hero.classList.contains("is-ok")).toBe(true);
    expect(hero.classList.contains("is-err")).toBe(false);
    expect(hero.textContent).toContain("проверен · 42 мс");
  });
});
