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

describe("App adding-account status refetch during QR polling", () => {
  it("does not refetch accounts_adding on every poll tick", async () => {
    stubCommand("get_state", () => qrState());
    stubCommand("accounts_adding", () => false);
    render(App);
    await settle();

    expect(screen.getByRole("img", { name: "QR-код для входа в Telegram" })).toBeTruthy();
    expect(callsOf("accounts_adding")).toHaveLength(1);

    for (let round = 0; round < 3; round += 1) {
      const check = deferredInvoke<UiState>("check_qr");
      await vi.advanceTimersByTimeAsync(2000);
      check.resolve(qrState());
      await settle();
    }

    // The stage never changed: the polling answers must not reset the
    // "is an account add in progress?" check every couple of seconds.
    expect(callsOf("check_qr")).toHaveLength(3);
    expect(callsOf("accounts_adding")).toHaveLength(1);
  });

  it("counts down across repeated replies for the same QR and resets for a new token", async () => {
    const initial = { ...qrState(), expires: Math.floor(Date.now() / 1000) + 20 };
    stubCommand("get_state", () => initial);
    stubCommand("accounts_adding", () => false);
    stubCommand("check_qr", () => ({ ...initial }));
    const { container } = render(App);
    await settle();
    const timer = () => container.querySelector<HTMLElement>(".qr-timer")?.textContent?.trim();
    expect(timer()).toBe("Код обновится через 20 с");

    await vi.advanceTimersByTimeAsync(2000);
    expect(timer()).toBe("Код обновится через 18 с");

    await vi.advanceTimersByTimeAsync(2000);
    expect(timer()).toBe("Код обновится через 16 с");

    stubCommand("check_qr", () => ({
      stage: "needQr",
      token: "<svg id='fresh'></svg>",
      expires: Math.floor(Date.now() / 1000) + 30,
    }));
    await vi.advanceTimersByTimeAsync(2000);
    const qrImg = container.querySelector<HTMLImageElement>(".qr-svg img.qr-img");
    expect(qrImg?.getAttribute("src")).toContain(encodeURIComponent("<svg id='fresh'></svg>"));
    expect(container.querySelector(".qr-svg svg")).toBeNull();
    expect(timer()).toBe("Код обновится через 30 с");
  });
});
