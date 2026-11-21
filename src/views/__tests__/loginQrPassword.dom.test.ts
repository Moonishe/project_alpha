import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, render, screen } from "@testing-library/svelte";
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

describe("Login QR scan with a cloud password", () => {
  it("moves from the QR to the cloud-password form and stops polling", async () => {
    const check = deferredInvoke<UiState>("check_qr");
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state: qrState(), onstate } });
    await settle();

    await vi.advanceTimersByTimeAsync(2000);
    expect(callsOf("check_qr")).toHaveLength(1);

    const passwordState: UiState = { stage: "needPassword", hint: "подсказка" };
    check.resolve(passwordState);
    await settle();
    expect(onstate).toHaveBeenCalledWith(passwordState);

    // App passes the new stage back down as the component's state prop.
    await view.rerender({ state: passwordState, onstate });
    await settle();

    expect(screen.getByRole("heading", { name: "Облачный пароль" })).toBeTruthy();
    expect(view.container.querySelector("input[type=password]")).not.toBeNull();
    // The hint is rendered next to the password label.
    expect(view.container.textContent).toContain("подсказка: подсказка");
    // The QR countdown belongs to the QR screen only.
    expect(view.container.textContent).not.toContain("Код обновится");
    expect(view.container.textContent).not.toContain("Код истёк");

    // The QR interval is gone: no further checks are made.
    const checks = callsOf("check_qr").length;
    await vi.advanceTimersByTimeAsync(6000);
    expect(callsOf("check_qr")).toHaveLength(checks);
  });

  it("replaces the stale countdown with the refresh notice once it hits zero", async () => {
    const onstate = vi.fn<(next: UiState) => void>();
    // The tick fires a poll: answer it honestly so the component never sees
    // an undefined state while the countdown is being asserted.
    const check = deferredInvoke<UiState>("check_qr");
    render(Login, {
      props: {
        state: {
          stage: "needQr",
          token: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
          expires: Math.floor(Date.now() / 1000) + 1,
        },
        onstate,
      },
    });
    await settle();

    await vi.advanceTimersByTimeAsync(2000);
    expect(callsOf("check_qr")).toHaveLength(1);
    check.resolve(qrState());
    await settle();

    expect(document.body.textContent).toContain("Код истёк — обновится автоматически…");
    expect(document.body.textContent).not.toContain("Код обновится через 0 с");
  });
});