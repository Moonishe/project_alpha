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

describe("Login QR screen error reporting", () => {
  it("shows a qrRefresh error on the QR screen", async () => {
    const refresh = deferredInvoke<UiState>("qr_refresh");
    const onstate = vi.fn<(next: UiState) => void>();
    render(Login, { props: { state: qrState(), onstate } });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Обновить код" }));
    await settle();
    expect(callsOf("qr_refresh")).toHaveLength(1);

    refresh.reject({ code: "NETWORK", message: "offline" });
    await settle();

    // The error is visible even though the QR (not the form) is on screen.
    expect(screen.getByRole("alert").textContent).toBe(
      "Нет связи с Telegram. Проверьте интернет и попробуйте ещё раз.",
    );
    expect(screen.getByRole("img", { name: "QR-код для входа в Telegram" })).toBeTruthy();
    expect(onstate).not.toHaveBeenCalled();
  });

  it("offers the API-key fix on the QR screen when the keys are rejected", async () => {
    const refresh = deferredInvoke<UiState>("qr_refresh");
    const onstate = vi.fn<(next: UiState) => void>();
    render(Login, { props: { state: qrState(), onstate } });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Обновить код" }));
    await settle();
    refresh.reject({ code: "API_ID_INVALID", message: "invalid api_id" });
    await settle();

    expect(screen.getByRole("alert").textContent).toBe(
      "Telegram не принял эти api_id / api_hash. Проверьте их и введите заново.",
    );
    expect(screen.getByRole("button", { name: "Сменить ключи API" })).toBeTruthy();
    expect(document.body.textContent).toContain("my.telegram.org/apps");
  });

  it("reports a dead QR connection after three failed polls", async () => {
    const checks = [
      deferredInvoke<UiState>("check_qr"),
      deferredInvoke<UiState>("check_qr"),
      deferredInvoke<UiState>("check_qr"),
    ];
    const onstate = vi.fn<(next: UiState) => void>();
    render(Login, { props: { state: qrState(), onstate } });
    await settle();

    for (let round = 0; round < checks.length; round += 1) {
      await vi.advanceTimersByTimeAsync(2000);
      expect(callsOf("check_qr")).toHaveLength(round + 1);
      checks[round].reject({ code: "NETWORK", message: "offline" });
      await settle();
    }

    expect(screen.getByRole("alert").textContent).toBe(
      "Нет связи с Telegram — код не обновляется. Проверьте сеть или прокси.",
    );
    // The QR itself stays on screen: a poll failure must not blank it.
    expect(screen.getByRole("img", { name: "QR-код для входа в Telegram" })).toBeTruthy();
  });

  it("clears the dead-connection hint once a poll succeeds on the same stage", async () => {
    const failing = [
      deferredInvoke<UiState>("check_qr"),
      deferredInvoke<UiState>("check_qr"),
      deferredInvoke<UiState>("check_qr"),
    ];
    const onstate = vi.fn<(next: UiState) => void>();
    render(Login, { props: { state: qrState(), onstate } });
    await settle();

    for (let round = 0; round < failing.length; round += 1) {
      await vi.advanceTimersByTimeAsync(2000);
      failing[round].reject({ code: "NETWORK", message: "offline" });
      await settle();
    }
    expect(screen.getByRole("alert").textContent).toBe(
      "Нет связи с Telegram — код не обновляется. Проверьте сеть или прокси.",
    );

    // The connection comes back while the stage stays needQr: the hint has to
    // expire on its own, without waiting for a stage change.
    const recovered = deferredInvoke<UiState>("check_qr");
    await vi.advanceTimersByTimeAsync(2000);
    recovered.resolve(qrState());
    await settle();

    expect(screen.queryByRole("alert")).toBeNull();
    expect(onstate).toHaveBeenCalledTimes(1);
  });

  it("restores the failure counter after a successful poll", async () => {
    const checks = [
      deferredInvoke<UiState>("check_qr"),
      deferredInvoke<UiState>("check_qr"),
      deferredInvoke<UiState>("check_qr"),
      deferredInvoke<UiState>("check_qr"),
      deferredInvoke<UiState>("check_qr"),
    ];
    const onstate = vi.fn<(next: UiState) => void>();
    render(Login, { props: { state: qrState(), onstate } });
    await settle();

    // Two failures in a row: below the threshold, nothing is shown yet.
    for (let round = 0; round < 2; round += 1) {
      await vi.advanceTimersByTimeAsync(2000);
      checks[round].reject({ code: "NETWORK", message: "offline" });
      await settle();
    }
    expect(screen.queryByRole("alert")).toBeNull();

    // A success breaks the streak, so the next two failures stay quiet.
    await vi.advanceTimersByTimeAsync(2000);
    checks[2].resolve(qrState());
    await settle();
    expect(onstate).toHaveBeenCalledTimes(1);

    for (let round = 3; round < 5; round += 1) {
      await vi.advanceTimersByTimeAsync(2000);
      checks[round].reject({ code: "NETWORK", message: "offline" });
      await settle();
    }
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("hides the countdown when the expiry is unknown", async () => {
    const onstate = vi.fn<(next: UiState) => void>();
    render(Login, {
      props: { state: { stage: "needQr", token: "<svg></svg>", expires: 0 }, onstate },
    });
    await settle();

    expect(document.body.textContent).not.toContain("Код обновится");
    expect(document.body.textContent).not.toContain("Обновляем код");
  });
});