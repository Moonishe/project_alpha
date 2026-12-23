import { beforeEach, describe, expect, it, vi } from "vitest";
let {
  clearPanicCode,
  clearPasscode,
  getPasscodeState,
  setPasscode,
  setPasscodeAutoLock,
  verifyPasscode,
} = await import("../passcode");

describe("local PBKDF2 passcode and panic code", () => {
  beforeEach(async () => {
    vi.resetModules();
    localStorage.clear();
    ({
      clearPanicCode,
      clearPasscode,
      getPasscodeState,
      setPasscode,
      setPasscodeAutoLock,
      verifyPasscode,
    } = await import("../passcode"));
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

    expect((await setPasscodeAutoLock(15)).autoLockMinutes).toBe(15);

    const updated = await setPasscode("1357", "", 15, { keepExistingPanic: true });
    expect(updated.hasPanicCode).toBe(true);
    expect(await verifyPasscode("1357")).toBe("ok");
    expect(await verifyPasscode("9110")).toBe("panic");

    await expect(setPasscode("9110", "", 15, { keepExistingPanic: true })).rejects.toThrow();

    const withoutPanic = await clearPanicCode();
    expect(withoutPanic).toEqual({
      enabled: true,
      hasPanicCode: false,
      autoLockMinutes: 15,
    });
    expect(await verifyPasscode("1357")).toBe("ok");
    expect(await verifyPasscode("9110")).toBe("wrong");

    await clearPasscode();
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
    await clearPanicCode();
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
      const next = await clearPasscode();
      expect(next.enabled).toBe(true);
      expect(getPasscodeState().enabled).toBe(true);
    } finally {
      removeSpy.mockRestore();
    }
  });

  it("does not resurrect passcode state if clearPasscode runs while setPasscode with a new panic code is deriving", async () => {
    await setPasscode("1234", "9110", 5);
    const pending = setPasscode("5678", "8220", 5);
    await clearPasscode();
    await expect(pending).rejects.toThrow();
    expect(getPasscodeState().enabled).toBe(false);
    expect(getPasscodeState().hasPanicCode).toBe(false);
  });

  it("dispatches verifyPasscode through Tauri, propagates failed clears, and serializes set + clearPanic FIFO", async () => {
    const win = window as unknown as Record<string, unknown>;
    const prevTauri = win.__TAURI_INTERNALS__;
    const { api } = await import("../ipc");
    const verifySpy = vi.spyOn(api, "appPasscodeVerify").mockResolvedValue({
      outcome: "wrong",
      failedAttempts: 1,
      cooldownRemainingSec: 0,
    });
    const clearSpy = vi.spyOn(api, "appPasscodeClear").mockRejectedValue(new Error("PASSCODE_LOCKED"));
    const order: string[] = [];
    let resolveSet!: (st: {
      enabled: boolean;
      hasPanicCode: boolean;
      autoLockMinutes: number;
      failedAttempts: number;
      cooldownRemainingSec: number;
      corrupt: boolean;
    }) => void;
    const setSpy = vi.spyOn(api, "appPasscodeSet").mockImplementation(
      () =>
        new Promise((resolve) => {
          order.push("set:start");
          resolveSet = (st) => {
            order.push("set:end");
            resolve(st);
          };
        }),
    );
    const clearPanicSpy = vi.spyOn(api, "appPasscodeClearPanic").mockImplementation(async () => {
      order.push("clearPanic");
      return {
        enabled: true,
        hasPanicCode: false,
        autoLockMinutes: 5,
        failedAttempts: 0,
        cooldownRemainingSec: 0,
        corrupt: false,
      };
    });

    win.__TAURI_INTERNALS__ = {};
    try {
      // Unhydrated Tauri cache must still delegate verifyPasscode() to Rust (never return "ok").
      expect(await verifyPasscode("wrong")).toBe("wrong");
      expect(verifySpy).toHaveBeenCalledWith("wrong");

      // Concurrent setPasscode + clearPanicCode must serialize in FIFO order so panic is cleared last.
      const setP = setPasscode("1234", "9999", 5);
      const clearPanicP = clearPanicCode();
      await vi.waitFor(() => expect(order).toEqual(["set:start"]));
      resolveSet({
        enabled: true,
        hasPanicCode: true,
        autoLockMinutes: 5,
        failedAttempts: 0,
        cooldownRemainingSec: 0,
        corrupt: false,
      });
      await setP;
      const afterClear = await clearPanicP;
      expect(order).toEqual(["set:start", "set:end", "clearPanic"]);
      expect(afterClear.hasPanicCode).toBe(false);
      expect(getPasscodeState().hasPanicCode).toBe(false);

      // Failed clearPasscode must reject and preserve enabled=true in backend cache.
      await expect(clearPasscode()).rejects.toThrow("PASSCODE_LOCKED");
      expect(getPasscodeState().enabled).toBe(true);
    } finally {
      verifySpy.mockRestore();
      clearSpy.mockRestore();
      setSpy.mockRestore();
      clearPanicSpy.mockRestore();
      if (prevTauri === undefined) {
        delete win.__TAURI_INTERNALS__;
      } else {
        win.__TAURI_INTERNALS__ = prevTauri;
      }
    }
  });
});
