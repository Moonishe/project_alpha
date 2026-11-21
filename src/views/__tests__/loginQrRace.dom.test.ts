import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import type { UiState } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke } from "../../lib/test-setup/tauri";
import Login from "../Login.svelte";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Login QR polling after leaving the QR screen", () => {
  it("drops a check_qr answer that arrives after the user switched to the phone flow", async () => {
    const qrState: UiState = {
      stage: "needQr",
      token: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      expires: Math.floor(Date.now() / 1000) + 60,
    };
    const check = deferredInvoke<UiState>("check_qr");
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state: qrState, onstate } });
    await settle();

    await vi.advanceTimersByTimeAsync(2000);
    expect(callsOf("check_qr")).toHaveLength(1);

    // The user gives up on the QR and asks for a code by phone instead.
    await view.rerender({ state: { stage: "needPhone" } });
    await settle();
    expect(view.container.querySelector("input[type=tel]")).not.toBeNull();

    check.resolve(qrState);
    await settle();

    // The late answer must not drag the screen back to needQr.
    expect(onstate).not.toHaveBeenCalled();
    expect(view.container.querySelector("input[type=tel]")).not.toBeNull();
    expect(view.container.textContent).not.toContain("Код обновится");
  });

  it("drops a check_qr answer that arrives after the component is destroyed", async () => {
    const state: UiState = {
      stage: "needQr",
      token: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      expires: Math.floor(Date.now() / 1000) + 60,
    };
    const check = deferredInvoke<UiState>("check_qr");
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state, onstate } });
    await settle();

    await vi.advanceTimersByTimeAsync(2000);
    expect(callsOf("check_qr")).toHaveLength(1);

    view.unmount();
    await settle();

    check.resolve(state);
    await settle();
    expect(onstate).not.toHaveBeenCalled();
  });
});