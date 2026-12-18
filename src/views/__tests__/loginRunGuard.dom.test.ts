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
  it("discards a late poll when a newer command failed on the same QR screen", async () => {
    const check = deferredInvoke<UiState>("check_qr");
    const back = deferredInvoke<UiState>("back_to_phone");
    const onstate = vi.fn();
    render(Login, { props: { state: qrState(), onstate } });
    await settle();
    await vi.advanceTimersByTimeAsync(2000);
    await fireEvent.click(screen.getByRole("button", { name: "Войти по номеру" }));
    back.reject({ code: "OFFLINE", message: "Нет связи" });
    await settle();
    check.resolve({ stage: "needPhone" });
    await settle();
    expect(onstate).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("Нет связи");
  });

  it("keeps an older refresh from showing a success hint on a new QR visit", async () => {
    const oldRefresh = deferredInvoke<UiState>("qr_refresh");
    const view = render(Login, { props: { state: qrState(), onstate: vi.fn() } });
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Обновить код" }));
    await view.rerender({ state: { stage: "needPhone" } });
    await view.rerender({ state: qrState() });
    const currentRefresh = deferredInvoke<UiState>("qr_refresh");
    await fireEvent.click(screen.getByRole("button", { name: "Обновить код" }));
    oldRefresh.resolve(qrState());
    await settle();
    expect(screen.queryByText("Текущий код ещё действует")).toBeNull();
    currentRefresh.resolve(qrState());
    await settle();
    expect(screen.getByText("Текущий код ещё действует")).toBeTruthy();
  });

  it("prevents edits during password submission and masks the retry", async () => {
    const submit = deferredInvoke<UiState>("submit_password");
    render(Login, { props: { state: { stage: "needPassword", hint: null }, onstate: vi.fn() } });
    await settle();
    const field = document.querySelector<HTMLInputElement>(".pw-wrap input")!;
    await fireEvent.input(field, { target: { value: "test" } });
    await fireEvent.click(screen.getByRole("button", { name: "Показать пароль" }));
    await fireEvent.click(screen.getByRole("button", { name: "Войти" }));
    expect(field.readOnly).toBe(true);
    submit.reject(new Error("offline"));
    await settle();
    expect(field.readOnly).toBe(false);
    expect(field.value).toBe("");
    expect(field.type).toBe("password");
  });

  it("enforces the submit button's validation on direct form submission too", async () => {
    render(Login, { props: { state: { stage: "needPhone" }, onstate: vi.fn() } });
    await settle();
    await fireEvent.submit(screen.getByRole("button", { name: "Получить код" }).closest("form")!);
    expect(callsOf("request_code")).toHaveLength(0);
  });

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

  it.each([true, false])("resyncs a suspended command after failed cancellation (early = %s)", async (early) => {
    const back = deferredInvoke<UiState>("back_to_phone");
    const state = deferredInvoke<UiState>("get_state");
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state: qrState(), onstate } });
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Войти по номеру" }));
    await view.rerender({ suspended: true });
    if (early) back.resolve({ stage: "needPhone" });
    await settle();
    expect(onstate).not.toHaveBeenCalled();
    await view.rerender({ suspended: false });
    if (!early) back.resolve({ stage: "needPhone" });
    await settle();
    state.resolve({ stage: "needPhone" });
    await settle();
    expect(onstate).toHaveBeenCalledExactlyOnceWith({ stage: "needPhone" });
  });

  it("ignores the old form's reply if the parent moves to another stage", async () => {
    const back = deferredInvoke<UiState>("back_to_phone");
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state: qrState(), onstate } });
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Войти по номеру" }));
    expect(callsOf("back_to_phone")).toHaveLength(1);
    await view.rerender({ state: { stage: "needPassword", hint: "подсказка" } });
    await settle();
    expect(screen.getByRole("heading", { name: "Облачный пароль" })).toBeTruthy();
    back.resolve({ stage: "needPhone" });
    await settle();
    expect(onstate).not.toHaveBeenCalled();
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