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

const me = {
  id: 42,
  name: "Алёна",
  username: "alena",
  phone: "+7 900 000 00 00",
  photoId: null,
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Login command guard after leaving the screen", () => {
  it("drops a pending backToPhone answer once the QR scan signed the user in", async () => {
    const check = deferredInvoke<UiState>("check_qr");
    const back = deferredInvoke<UiState>("back_to_phone");
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state: qrState(), onstate } });
    await settle();

    // The user asks for the phone form; the backend has not answered yet.
    await fireEvent.click(screen.getByRole("button", { name: "Войти по номеру" }));
    await settle();
    expect(callsOf("back_to_phone")).toHaveLength(1);

    // Meanwhile the scan completes: App navigates to Main and unmounts Login.
    await vi.advanceTimersByTimeAsync(2000);
    expect(callsOf("check_qr")).toHaveLength(1);
    check.resolve({ stage: "ready", me });
    await settle();
    expect(onstate).toHaveBeenCalledWith({ stage: "ready", me });
    view.unmount();
    await settle();

    // The stale answer must not pull the signed-in user back to the form.
    back.resolve({ stage: "needPhone" });
    await settle();
    expect(onstate).toHaveBeenCalledTimes(1);
    expect(onstate).not.toHaveBeenCalledWith({ stage: "needPhone" });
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