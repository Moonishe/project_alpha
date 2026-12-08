import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPanicCode,
  clearPasscode,
  getPasscodeState,
  setPasscode,
  setPasscodeAutoLock,
  verifyPasscode,
} from "../passcode";

describe("local PBKDF2 passcode and panic code", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("stores salted PBKDF2 hashes rather than plaintext and verifies PIN vs panic PIN", async () => {
    expect(getPasscodeState()).toEqual({
      enabled: false,
      hasPanicCode: false,
      autoLockMinutes: 0,
    });

    const state = await setPasscode("2468", "9110", 5);
    expect(state).toEqual({
      enabled: true,
      hasPanicCode: true,
      autoLockMinutes: 5,
    });

    const raw = localStorage.getItem("project_alpha.passcode.v1") ?? "";
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.values(parsed)).not.toContain("2468");
    expect(Object.values(parsed)).not.toContain("9110");
    expect(parsed.pinHashHex).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.panicHashHex).toMatch(/^[0-9a-f]{64}$/);

    expect(await verifyPasscode("2468")).toBe("ok");
    expect(await verifyPasscode("9110")).toBe("panic");
    expect(await verifyPasscode("0000")).toBe("wrong");

    expect(setPasscodeAutoLock(15).autoLockMinutes).toBe(15);

    const updated = await setPasscode("1357", "", 15, { keepExistingPanic: true });
    expect(updated.hasPanicCode).toBe(true);
    expect(await verifyPasscode("1357")).toBe("ok");
    expect(await verifyPasscode("9110")).toBe("panic");

    await expect(setPasscode("9110", "", 15, { keepExistingPanic: true })).rejects.toThrow();

    const withoutPanic = clearPanicCode();
    expect(withoutPanic).toEqual({
      enabled: true,
      hasPanicCode: false,
      autoLockMinutes: 15,
    });
    expect(await verifyPasscode("1357")).toBe("ok");
    expect(await verifyPasscode("9110")).toBe("wrong");

    clearPasscode();
    expect(getPasscodeState().enabled).toBe(false);
  });

  it("rejects short PINs and identical panic codes", async () => {
    await expect(setPasscode("12")).rejects.toThrow();
    await expect(setPasscode("1234", "1234")).rejects.toThrow();
  });

  it("does not resurrect a panic code cleared while setPasscode is awaiting derivation", async () => {
    await setPasscode("1234", "9110", 5);
    expect(getPasscodeState().hasPanicCode).toBe(true);

    const updatePromise = setPasscode("5678", "", 5, { keepExistingPanic: true });
    // Clear panic synchronously while PBKDF2 derivation for the new PIN is still pending.
    clearPanicCode();
    const next = await updatePromise;
    expect(next.enabled).toBe(true);
    expect(next.hasPanicCode).toBe(false);
    expect(await verifyPasscode("5678")).toBe("ok");
    expect(await verifyPasscode("9110")).toBe("wrong");
  });

  it("reports enabled=true from clearPasscode when storage removal fails", async () => {
    await setPasscode("1234", undefined, 5);
    const removeSpy = vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      const next = clearPasscode();
      expect(next.enabled).toBe(true);
      expect(getPasscodeState().enabled).toBe(true);
    } finally {
      removeSpy.mockRestore();
    }
  });

  it("does not resurrect passcode state if clearPasscode runs while setPasscode with a new panic code is deriving", async () => {
    await setPasscode("1234", "9110", 5);
    const pending = setPasscode("5678", "8220", 5);
    clearPasscode();
    await expect(pending).rejects.toThrow();
    expect(getPasscodeState().enabled).toBe(false);
    expect(getPasscodeState().hasPanicCode).toBe(false);
  });
});
