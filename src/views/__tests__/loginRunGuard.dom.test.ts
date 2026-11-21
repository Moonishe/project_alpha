import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import type { UiState } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke } from "../../lib/test-setup/tauri";
import Login from "../Login.svelte";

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

describe("Login command guard after leaving the screen", () => {
  it("does not let an in-flight poll override the command the user waits for", async () => {
    const check = deferredInvoke<UiState>("check_qr");
    const back = deferredInvoke<UiState>("back_to_phone");
    const onstate = vi.fn<(next: UiState) => void>();
    render(Login, { props: { state: qrState(), onstate } });
    await settle();

    // A poll is already in flight when the user asks for the phone form.
    await vi.advanceTimersByTimeAsync(2000);
    expect(callsOf("check_qr")).toHaveLength(1);
    await fireEvent.click(screen.getByRole("button", { name: "Войти по номеру" }));
    await settle();
    expect(callsOf("back_to_phone")).toHaveLength(1);

    // The poll answers first. Applying it would bump the generation and make
    // run() drop the command's own (valid) answer, so it must be ignored.
    check.resolve(qrState());
    await settle();
    expect(onstate).not.toHaveBeenCalled();
    expect(screen.getByRole("img", { name: "QR-код для входа в Telegram" })).toBeTruthy();

    // The command's answer is still applied normally.
    back.resolve({ stage: "needPhone" });
    await settle();
    expect(onstate).toHaveBeenCalledTimes(1);
    expect(onstate).toHaveBeenCalledWith({ stage: "needPhone" });
  });

  it("drops a pending backToPhone answer after the component is destroyed", async () => {
    const back = deferredInvoke<UiState>("back_to_phone");
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state: qrState(), onstate } });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Войти по номеру" }));
    await settle();
    expect(callsOf("back_to_phone")).toHaveLength(1);

    view.unmount();
    await settle();

    back.resolve({ stage: "needPhone" });
    await settle();
    expect(onstate).not.toHaveBeenCalled();
  });
});