import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import type { UiState } from "../../lib/ipc";
import { applyTheme, chooseTheme, savedTheme } from "../../lib/theme";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../../lib/test-setup/tauri";
import App from "../../App.svelte";
import Login from "../Login.svelte";

const XML_QR_SVG = '<?xml version="1.0" standalone="yes"?><svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"></svg>';

function qrState(token = XML_QR_SVG): Extract<UiState, { stage: "needQr" }> {
  return {
    stage: "needQr",
    token,
    expires: Math.floor(Date.now() / 1000) + 60,
  };
}

beforeEach(() => {
  resetTauriMock();
  localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("QR rendering, default dark theme, and cancel-add isolation", () => {
  it("renders QR <img> even when backend SVG includes an <?xml ...?> declaration and falls back on invalid token", async () => {
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state: qrState(XML_QR_SVG), onstate } });
    await settle();

    const img = view.container.querySelector<HTMLImageElement>(".qr-svg img.qr-img");
    expect(img).not.toBeNull();
    const src = img!.getAttribute("src") ?? "";
    expect(src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    expect(decodeURIComponent(src)).not.toContain("<?xml");
    expect(decodeURIComponent(src)).toContain("<svg");

    // Broken image load triggers the visible fallback instead of leaving an empty box.
    await fireEvent.error(img!);
    await settle();
    expect(view.container.querySelector(".qr-svg img.qr-img")).toBeNull();
    expect(view.container.querySelector(".qr-fallback")?.textContent).toContain("Не удалось отобразить QR-код");

    await view.rerender({ state: qrState("not-an-svg"), onstate });
    await settle();
    expect(view.container.querySelector(".qr-svg img.qr-img")).toBeNull();
    expect(view.container.querySelector(".qr-fallback")?.textContent).toContain("Не удалось отобразить QR-код");
  });

  it("defaults to dark theme, ignores stale implicit legacy light key, and persists only explicit choices", () => {
    expect(savedTheme()).toBe("dark");
    // Applying startup default must NOT stamp an explicit choice into localStorage.
    applyTheme("dark");
    expect(localStorage.getItem("project_alpha.theme.explicit.v2")).toBeNull();

    // Legacy `project_alpha.theme = "light"` written by old startup code migrates to dark.
    localStorage.clear();
    localStorage.setItem("project_alpha.theme", "light");
    expect(savedTheme()).toBe("dark");

    // Malformed v2 values safely fall back to dark.
    localStorage.setItem("project_alpha.theme.explicit.v2", "1");
    localStorage.setItem("project_alpha.theme.choice.v2", "sepia");
    expect(savedTheme()).toBe("dark");

    // Explicit user choice persists and is respected on subsequent boots.
    chooseTheme("light");
    expect(savedTheme()).toBe("light");
    chooseTheme("dark");
    expect(savedTheme()).toBe("dark");
  });

  it("clears a cancelled account's draft when the previous login has the same stage", async () => {
    let adding = true;
    stubCommand("get_state", { stage: "needPhone" });
    stubCommand("accounts_adding", () => adding);
    stubCommand("accounts_cancel_add", () => {
      adding = false;
      return { stage: "needPhone" };
    });
    localStorage.setItem("project_alpha.welcome.seen.v1", "1");
    render(App);
    await settle();
    const phone = () => document.querySelector<HTMLInputElement>("input[type=tel]")!;
    await fireEvent.input(phone(), { target: { value: "+1 202 555 0100" } });
    await fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    await settle();
    expect(screen.queryByText("Добавление аккаунта")).toBeNull();
    expect(phone().value).toBe("");
  });

  it("keeps add status and cancel errors in the same scroll region as the login form", async () => {
    stubCommand("get_state", { stage: "needPhone" });
    stubCommand("accounts_adding", true);
    render(App);
    await settle();
    const region = document.querySelector(".login-shell .wrap");
    expect(region?.contains(screen.getByRole("button", { name: "Отменить" }))).toBe(true);
    expect(region?.querySelector("input[type=tel]")).toBeTruthy();
  });

  it("ignores composing or held Escape inside the PIN prompt and returns focus on deliberate dismissal", async () => {
    stubCommand("security_status", { hasPin: true, revealed: false });
    render(Login, { props: { state: { stage: "needPhone" }, onstate: vi.fn() } });
    await settle();
    const trigger = screen.getByRole("button", { name: "Разблокировать скрытые" });
    trigger.focus();
    await fireEvent.click(trigger);
    await settle();
    const pin = screen.getByRole("dialog").querySelector("input")!;
    expect(document.activeElement).toBe(pin);
    await fireEvent.keyDown(pin, { key: "Escape", isComposing: true });
    await fireEvent.keyDown(pin, { key: "Escape", repeat: true });
    expect(screen.getByRole("dialog")).toBeTruthy();
    await fireEvent.keyDown(pin, { key: "Escape" });
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("hides the add-account cancel banner when accounts_adding is false even if accounts exist", async () => {
    stubCommand("get_state", () => qrState());
    stubCommand("accounts_adding", () => false);
    stubCommand("accounts_list", () => [{ slot: "0", id: 0, name: "Pending", username: null, active: true, online: false, unread: 0, hidden: false }]);

    render(App);
    await settle();

    expect(screen.queryByText("Добавление аккаунта")).toBeNull();
    expect(screen.queryByRole("button", { name: "Отменить" })).toBeNull();
  });

  it("suspends Login QR polling during cancelAdd and drops late check_qr replies", async () => {
    stubCommand("get_state", () => qrState());
    stubCommand("accounts_adding", () => true);
    stubCommand("cached_dialogs", () => []);
    stubCommand("load_dialogs", () => []);
    stubCommand("folders", () => []);
    stubCommand("accounts_list", () => []);

    render(App);
    await settle();

    const cancelBtn = screen.getByRole("button", { name: "Отменить" });
    expect(cancelBtn).toBeTruthy();

    // Start a QR poll right before clicking Cancel so it is in flight across cancellation.
    const lateCheck = deferredInvoke<UiState>("check_qr");
    await vi.advanceTimersByTimeAsync(2000);
    expect(callsOf("check_qr")).toHaveLength(1);

    const cancelCall = deferredInvoke<UiState>("accounts_cancel_add");
    await fireEvent.click(cancelBtn);
    await settle();

    expect(callsOf("accounts_cancel_add")).toHaveLength(1);

    // Late check_qr resolves while cancel is still in flight — must be dropped!
    lateCheck.resolve(qrState('<svg id="stale"></svg>'));
    await settle();
    const imgAfterStale = document.querySelector<HTMLImageElement>(".qr-svg img.qr-img");
    expect(imgAfterStale?.getAttribute("src") ?? "").not.toContain("stale");

    // No new check_qr ticks may fire while cancel is suspended.
    await vi.advanceTimersByTimeAsync(4000);
    expect(callsOf("check_qr")).toHaveLength(1);

    cancelCall.resolve({
      stage: "ready",
      me: { id: 42, name: "Alice", username: "alice", phone: null, photoId: null },
    });
    await settle();

    expect(screen.queryByText("Добавление аккаунта")).toBeNull();
  });

  it("keeps the cancel banner retryable after a transient accounts_cancel_add failure", async () => {
    stubCommand("get_state", () => qrState());
    stubCommand("accounts_adding", () => true);
    stubCommand("cached_dialogs", () => []);
    stubCommand("load_dialogs", () => []);
    stubCommand("folders", () => []);
    stubCommand("accounts_list", () => []);

    render(App);
    await settle();

    const firstCancel = deferredInvoke<UiState>("accounts_cancel_add");
    await fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    await settle();
    firstCancel.reject({ code: "ERASE_FAILED", message: "файл занят" });
    await settle();

    expect(screen.getByRole("alert").textContent).toContain("Не удалось завершить очистку аккаунта");
    const retryBtn = screen.getByRole("button", { name: "Отменить" });
    expect(retryBtn.hasAttribute("disabled")).toBe(false);

    const secondCancel = deferredInvoke<UiState>("accounts_cancel_add");
    await fireEvent.click(retryBtn);
    await settle();
    secondCancel.resolve({
      stage: "ready",
      me: { id: 42, name: "Alice", username: "alice", phone: null, photoId: null },
    });
    await settle();

    expect(screen.queryByText("Добавление аккаунта")).toBeNull();
  });

  it("resumes account discovery after five consecutive failures", async () => {
    stubCommand("get_state", () => ({ stage: "needPhone" }));
    let attempts = 0;
    stubCommand("accounts_adding", () => {
      if (++attempts <= 5) throw new Error("offline");
      return true;
    });
    render(App);
    await settle();
    await vi.advanceTimersByTimeAsync(15500);
    await settle();
    expect(attempts).toBe(6);
    expect(screen.getByRole("button", { name: "Отменить" })).toBeTruthy();
  });

  it("retries accounts_adding after a transient failure on the phone screen without any UI state change", async () => {
    stubCommand("get_state", () => ({ stage: "needPhone" }));
    let calls = 0;
    stubCommand("accounts_adding", () => {
      calls += 1;
      if (calls === 1) throw { code: "INTERNAL", message: "transient ipc error" };
      return true;
    });

    render(App);
    await settle();

    expect(callsOf("accounts_adding")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Отменить" })).toBeNull();

    await vi.advanceTimersByTimeAsync(500);
    await settle();

    expect(callsOf("accounts_adding")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Отменить" })).toBeTruthy();
  });
});
