import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LockScreen from "../LockScreen.svelte";
import { setPasscode } from "../passcode";

describe("LockScreen focus trap and keyboard isolation", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("traps Tab focus inside overlay, blocks Escape/shortcuts, and unlocks on valid PIN or panic code", async () => {
    await setPasscode("2468", "9110", 0);
    const underlyingSpy = vi.fn();
    window.addEventListener("keydown", underlyingSpy);

    const onunlock = vi.fn();
    const onpanic = vi.fn();
    render(LockScreen, { props: { onunlock, onpanic } });

    const input = screen.getByPlaceholderText("Код-пароль") as HTMLInputElement;
    const submitBtn = screen.getByRole("button", { name: "Разблокировать" }) as HTMLButtonElement;

    await fireEvent.keyDown(input, { key: "Escape" });
    expect(underlyingSpy).not.toHaveBeenCalled();

    await fireEvent.keyDown(input, { key: "k", ctrlKey: true });
    expect(underlyingSpy).not.toHaveBeenCalled();

    submitBtn.focus();
    expect(document.activeElement).toBe(submitBtn);
    await fireEvent.keyDown(submitBtn, { key: "Tab" });
    expect(document.activeElement).toBe(input);

    await fireEvent.input(input, { target: { value: "2468" } });
    await fireEvent.click(submitBtn);
    await waitFor(() => expect(onunlock).toHaveBeenCalledTimes(1));

    await fireEvent.input(input, { target: { value: "9110" } });
    await fireEvent.click(submitBtn);
    await waitFor(() => expect(onpanic).toHaveBeenCalledTimes(1));

    window.removeEventListener("keydown", underlyingSpy);
  });

  it("shows dedicated Russian recovery guidance without jargon when passcode store is corrupt (R26-2)", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const { _resetPasscodeBackendCacheForTest } = await import("../passcode");
    const { api } = await import("../ipc");
    _resetPasscodeBackendCacheForTest();
    const lockSpy = vi.spyOn(api, "appPasscodeLock").mockResolvedValue(undefined);
    const statusSpy = vi.spyOn(api, "appPasscodeStatus").mockResolvedValue({
      enabled: true,
      hasPanicCode: false,
      autoLockMinutes: 0,
      failedAttempts: 0,
      cooldownRemainingSec: 0,
      corrupt: true,
    });
    const onunlock = vi.fn();
    try {
      render(LockScreen, { props: { onunlock, onpanic: vi.fn() } });
      await waitFor(() => expect(screen.getByRole("region", { name: "Восстановление доступа" })).toBeTruthy());
      expect(screen.getByRole("alert").textContent).toContain("повреждён");
      expect(document.body.textContent).not.toContain("fail-closed");
      expect(screen.queryByPlaceholderText("Код-пароль")).toBeNull();
      expect(screen.queryByRole("button", { name: "Разблокировать" })).toBeNull();
      const retryBtn = screen.getByRole("button", { name: "Повторить проверку" });
      await fireEvent.click(retryBtn);
      await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));
      expect(onunlock).not.toHaveBeenCalled();
    } finally {
      statusSpy.mockRestore();
      lockSpy.mockRestore();
      _resetPasscodeBackendCacheForTest();
      vi.unstubAllGlobals();
    }
  });
});
