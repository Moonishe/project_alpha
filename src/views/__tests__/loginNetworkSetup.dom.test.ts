import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import type { UiState } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { resetTauriMock, stubCommand } from "../../lib/test-setup/tauri";
import Login from "../Login.svelte";

beforeEach(() => {
  resetTauriMock();
  stubCommand("net_status", () => ({
    effectiveRoute: "tg-ws-proxy",
    mediaRoute: "same",
    vpnActive: false,
    vpnBypassed: false,
    bridgePort: 44123,
    activeProxyId: null,
    tgWsProxyEnabled: true,
    stallEvents: 0,
    wsStats: {
      activeTunnels: 0,
      wsConnections: 2,
      tcpFallbacks: 0,
      bytesUp: 0,
      bytesDown: 0,
      lastDc: 2,
      lastError: "",
    },
  }));
});

afterEach(() => {
  cleanup();
});

describe("Login network proxy & WS setup", () => {
  it("shows proxy/WS button with active status badge and opens NetworkSetupModal", async () => {
    const state: UiState = { stage: "needPhone" };
    const { findByRole } = render(Login, {
      props: { state, onstate: vi.fn() },
    });
    await settle();

    const trigger = await findByRole("button", { name: /Прокси и WS-обход/ });
    expect(trigger.textContent).toContain("WS");

    await fireEvent.click(trigger);
    await settle();

    const dialog = await findByRole("dialog", { name: "Сеть, прокси и WS-обход" });
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain("Встроенный TG WS-Proxy");
  });
});
