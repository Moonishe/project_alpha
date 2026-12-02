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
});
