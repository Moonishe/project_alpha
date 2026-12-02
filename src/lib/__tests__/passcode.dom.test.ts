import { beforeEach, describe, expect, it } from "vitest";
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

    const raw = localStorage.getItem("kyus.passcode.v1") ?? "";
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
});
