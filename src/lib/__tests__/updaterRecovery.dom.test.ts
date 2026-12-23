import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  invoke.mockReset();
  vi.resetModules();
});

describe("restored updater operations", () => {
  it("recovers a running install after a failed initial status request", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    const { updater } = await import("../updater.svelte");
    const release = { update_id: "abc", version: "1.2.3", active_channel: updater.channel };
    invoke.mockRejectedValueOnce(new Error("IPC offline"))
      .mockResolvedValueOnce({ ...release, phase: "installing" })
      .mockResolvedValueOnce({ ...release, phase: "ready" });
    const check = updater.check(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(updater.state.kind).toBe("installing");
    expect(updater.editingPausedForInstall).toBe(true);
    await vi.advanceTimersByTimeAsync(400);
    await check;
    expect(updater.state.kind).toBe("ready_to_install");
    expect(updater.editingPausedForInstall).toBe(false);
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(Array(3).fill("updater_status"));
  });

  it("waits for platform support before offering a download after an IPC failure", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    const { updater } = await import("../updater.svelte");
    let first = true;
    invoke.mockImplementation(async (name: string) => {
      if (name === "updater_check") return { status: "available", id: "abc", version: "1.2.3" };
      if (first) {
        first = false;
        throw new Error("IPC offline");
      }
      return { phase: "idle", self_update_supported: false };
    });
    const check = updater.check();
    await vi.advanceTimersByTimeAsync(400);
    await check;
    expect(updater.state).toMatchObject({ kind: "available", release: { manualOnly: true } });
    await updater.startDownload();
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(["updater_status", "updater_status", "updater_check"]);
  });

  it("leaves a manual retry when the initial status remains unavailable", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    const { updater } = await import("../updater.svelte");
    invoke.mockRejectedValue(new Error("IPC offline"));
    const check = updater.check();
    await vi.advanceTimersByTimeAsync(2_000);
    await check;
    expect(updater.state).toMatchObject({ kind: "error", stage: "check", retryable: true });
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(Array(3).fill("updater_status"));
    expect(updater.isBusy).toBe(false);
  });

  it("keeps a restored download cancellable across five failed status polls", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    const { updater } = await import("../updater.svelte");
    const release = { update_id: "abc", version: "1.2.3", active_channel: updater.channel };
    let cancelled = false;
    let polls = 0;
    invoke.mockImplementation(async (name: string) => {
      if (name === "updater_cancel_download") {
        cancelled = true;
        return;
      }
      if (name !== "updater_status") throw { code: "busy" };
      if (++polls > 1 && polls <= 6) throw new Error("IPC offline");
      return { ...release, phase: cancelled ? "available" : "downloading", downloaded_bytes: 42 };
    });
    const check = updater.check(true);
    await vi.advanceTimersByTimeAsync(6_400);
    expect(polls).toBe(6);
    expect(updater.state).toMatchObject({ kind: "downloading", receivedBytes: 42 });
    await updater.cancelDownload();
    expect(cancelled).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await check;
    expect(updater.state.kind).toBe("available");
    expect(invoke.mock.calls.map(([name]) => name)).not.toContain("updater_check");
  });

  it("offers a retry after prolonged status loss without starting a conflicting check", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    const { updater } = await import("../updater.svelte");
    const release = { update_id: "abc", version: "1.2.3", active_channel: updater.channel };
    invoke.mockResolvedValueOnce({ ...release, phase: "verifying" }).mockRejectedValue(new Error("IPC offline"));
    const check = updater.check(true);
    await vi.advanceTimersByTimeAsync(315_000);
    await check;
    expect(updater.state).toMatchObject({ kind: "error", stage: "check", retryable: true });
    expect(updater.isBusy).toBe(false);
    expect(invoke.mock.calls.map(([name]) => name)).not.toContain("updater_check");
    invoke.mockResolvedValueOnce({ ...release, phase: "ready" });
    await updater.retry();
    expect(updater.state.kind).toBe("ready_to_install");
  });

  it("requires confirmation after resuming an interrupted download and signature check", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    const { updater } = await import("../updater.svelte");
    const release = { update_id: "abc", version: "1.2.3", active_channel: updater.channel };
    invoke.mockResolvedValueOnce({ ...release, phase: "downloading" })
      .mockResolvedValueOnce({ ...release, phase: "verifying" })
      .mockResolvedValueOnce({ ...release, phase: "ready" });
    const check = updater.check(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(updater.state).toMatchObject({ kind: "downloading", autoInstall: false });
    await vi.advanceTimersByTimeAsync(400);
    expect(updater.state).toMatchObject({ kind: "verifying", step: "signature", autoInstall: false });
    await vi.advanceTimersByTimeAsync(400);
    await check;
    expect(updater.state.kind).toBe("ready_to_install");
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(Array(3).fill("updater_status"));
  });

  it("keeps cancellation retry available through polling until the backend accepts it", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    const { updater } = await import("../updater.svelte");
    const release = { update_id: "abc", version: "1.2.3", active_channel: updater.channel };
    let attempts = 0;
    invoke.mockImplementation(async (name: string) => {
      if (name === "updater_status") {
        return { ...release, phase: attempts === 2 ? "available" : "downloading", downloaded_bytes: attempts * 10 };
      }
      if (name !== "updater_cancel_download") throw new Error(name);
      if (++attempts === 1) throw new Error("IPC offline");
    });
    const check = updater.check();
    await vi.advanceTimersByTimeAsync(0);
    await updater.cancelDownload();
    await vi.advanceTimersByTimeAsync(400);
    expect(updater.state).toMatchObject({ cancelPending: false, cancelError: "IPC offline", receivedBytes: 10 });
    await updater.cancelDownload();
    expect(updater.state).toMatchObject({ cancelPending: true, cancelError: null });
    await vi.advanceTimersByTimeAsync(400);
    await check;
    expect(attempts).toBe(2);
    expect(updater.state.kind).toBe("available");
    expect(updater.cancelError).toBeNull();
  });

  it.each(["available", "ready"] as const)("waits for the backend after cancellation before switching to %s", async (phase) => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    const { updater } = await import("../updater.svelte");
    const release = { update_id: "abc", version: "1.2.3", active_channel: updater.channel };
    let current = "downloading";
    invoke.mockImplementation(async (name: string) => {
      if (name === "updater_status") return { ...release, phase: current };
      if (name !== "updater_cancel_download") throw new Error(name);
    });
    const check = updater.check();
    await vi.advanceTimersByTimeAsync(0);
    expect(updater.state.kind).toBe("downloading");
    await updater.cancelDownload();
    expect(invoke).toHaveBeenCalledWith("updater_cancel_download");
    expect(updater.state.kind).toBe("downloading");
    expect(updater.isBusy).toBe(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(updater.state).toMatchObject({ kind: "downloading", cancelPending: true, autoInstall: false });
    await updater.cancelDownload();
    expect(invoke.mock.calls.filter(([name]) => name === "updater_cancel_download")).toHaveLength(1);
    current = phase;
    await vi.advanceTimersByTimeAsync(400);
    await check;
    expect(updater.state.kind).toBe(phase === "ready" ? "ready_to_install" : "available");
    expect(updater.isBusy).toBe(false);
  });
});
