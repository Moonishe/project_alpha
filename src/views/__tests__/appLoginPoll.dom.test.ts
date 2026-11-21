import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, render, screen } from "@testing-library/svelte";
import type { UiState } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import App from "../../App.svelte";

type QrState = Extract<UiState, { stage: "needQr" }>;

function qrState(): QrState {
  return {
    stage: "needQr",
    token: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    expires: Math.floor(Date.now() / 1000) + 60,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("App account list refetch during QR polling", () => {
  it("does not refetch accounts_list on every poll tick", async () => {
    stubCommand("get_state", () => qrState());
    stubCommand("accounts_list", () => []);
    render(App);
    await settle();

    expect(screen.getByRole("img", { name: "QR-код для входа в Telegram" })).toBeTruthy();
    expect(callsOf("accounts_list")).toHaveLength(1);

    for (let round = 0; round < 3; round += 1) {
      const check = deferredInvoke<UiState>("check_qr");
      await vi.advanceTimersByTimeAsync(2000);
      check.resolve(qrState());
      await settle();
    }

    // The stage never changed: the polling answers must not reset the
    // "are there other accounts?" check every couple of seconds.
    expect(callsOf("check_qr")).toHaveLength(3);
    expect(callsOf("accounts_list")).toHaveLength(1);
  });
});