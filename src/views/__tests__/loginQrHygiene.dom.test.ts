import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import type { UiState } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { deferredInvoke } from "../../lib/test-setup/tauri";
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

describe("Login state hygiene across stages", () => {
  it("clears an error and the API-key hint when the stage changes", async () => {
    const refresh = deferredInvoke<UiState>("qr_refresh");
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state: qrState(), onstate } });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Обновить код" }));
    await settle();
    refresh.reject({ code: "API_ID_INVALID", message: "invalid api_id" });
    await settle();
    expect(screen.getByRole("alert").textContent).not.toBe("");
    expect(view.container.textContent).toContain("my.telegram.org/apps");

    // The QR scan reports the cloud password: the stale keys error must not
    // leak onto the password screen.
    const passwordState: UiState = { stage: "needPassword", hint: null };
    await view.rerender({ state: passwordState, onstate });
    await settle();

    expect(screen.queryByRole("alert")).toBeNull();
    expect(view.container.textContent).not.toContain("my.telegram.org/apps");
    expect(screen.getByRole("heading", { name: "Облачный пароль" })).toBeTruthy();
  });

  it("keeps an error raised on the same stage", async () => {
    const refresh = deferredInvoke<UiState>("qr_refresh");
    const onstate = vi.fn<(next: UiState) => void>();
    render(Login, { props: { state: qrState(), onstate } });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Обновить код" }));
    await settle();
    refresh.reject({ code: "NETWORK", message: "offline" });
    await settle();

    // No stage change follows; the effect must not wipe the run() error.
    await settle();
    expect(screen.getByRole("alert").textContent).toBe(
      "Нет связи с Telegram. Проверьте интернет и попробуйте ещё раз.",
    );
  });

  it("clears a password typed on a previous screen", async () => {
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, {
      props: { state: { stage: "needPassword", hint: null }, onstate },
    });
    await settle();

    const input = view.container.querySelector("input[type=password]") as HTMLInputElement;
    expect(input).not.toBeNull();
    await fireEvent.input(input, { target: { value: "secret" } });
    expect(input.value).toBe("secret");

    // A different screen, then the password form again: the draft is gone.
    await view.rerender({ state: { stage: "needCode", phone: "+7 900 000 00 00" }, onstate });
    await settle();
    await view.rerender({ state: { stage: "needPassword", hint: null }, onstate });
    await settle();

    const again = view.container.querySelector("input[type=password]") as HTMLInputElement;
    expect(again.value).toBe("");
  });

  it("clears a code typed on a previous screen", async () => {
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, {
      props: { state: { stage: "needCode", phone: "+7 900 000 00 00" }, onstate },
    });
    await settle();

    const input = view.container.querySelector("input[inputmode=numeric]") as HTMLInputElement;
    expect(input).not.toBeNull();
    await fireEvent.input(input, { target: { value: "12345" } });
    expect(input.value).toBe("12345");

    // A different screen, then the code form again: the draft is gone.
    await view.rerender({ state: { stage: "needPassword", hint: null }, onstate });
    await settle();
    await view.rerender({ state: { stage: "needCode", phone: "+7 900 000 00 00" }, onstate });
    await settle();

    const again = view.container.querySelector("input[inputmode=numeric]") as HTMLInputElement;
    expect(again.value).toBe("");
  });
});