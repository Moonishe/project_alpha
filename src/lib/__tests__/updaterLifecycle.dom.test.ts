import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const release = { id: "abc", version: "1.2.3", displayVersion: "1.2.3", sizeBytes: null, notes: [] };
const commands = () => invoke.mock.calls.map(([name]) => name);

async function controller(kind: "available" | "ready_to_install" = "available") {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const { updater } = await import("../updater.svelte");
  updater.setStateForTest({ kind, release, attemptId: "initial" });
  return updater;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  invoke.mockReset();
  vi.resetModules();
});

describe("skipped update versions", () => {
  const skipped = "project_alpha.updater.skipped";
  const channel = "project_alpha.updateChannel";
  afterEach(() => {
    localStorage.removeItem(skipped);
    localStorage.removeItem(channel);
  });

  it("migrates a previous skip and keeps both channels independent across restarts", async () => {
    localStorage.setItem(channel, "stable");
    localStorage.setItem(skipped, JSON.stringify({ channel: "unstable", version: "1.2.4-beta.1" }));
    const updater = await controller();
    updater.skipCurrentUpdate();
    expect(updater.state.kind).toBe("idle");
    const both = { stable: release.version, unstable: "1.2.4-beta.1" };
    expect(JSON.parse(localStorage.getItem(skipped)!)).toEqual(both);
    vi.resetModules();
    const { updater: restored } = await import("../updater.svelte");
    expect(restored.skippedByChannel).toEqual(both);
    restored.clearSkippedVersion("stable");
    expect(restored.skippedByChannel).toEqual({ unstable: both.unstable });
    expect(JSON.parse(localStorage.getItem(skipped)!)).toEqual({ unstable: both.unstable });
    restored.clearSkippedVersion();
    expect(restored.skippedByChannel).toEqual({});
    expect(localStorage.getItem(skipped)).toBeNull();
  });

  it("suppresses only a matching background offer and clears the skip on manual download", async () => {
    localStorage.setItem(channel, "stable");
    const updater = await controller();
    updater.skipCurrentUpdate();
    const offer = { status: "available", id: release.id, version: release.version, notes: null, size_bytes: null };
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(offer);
    await updater.check(true);
    expect(updater.state.kind).toBe("idle");
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(offer);
    await updater.check(false);
    expect(updater.state).toMatchObject({ kind: "available", release: { version: release.version } });
    const download = deferred();
    invoke.mockReturnValueOnce(download.promise);
    const pending = updater.startDownload(false);
    updater.skipCurrentUpdate();
    expect(updater.state.kind).toBe("downloading");
    expect(localStorage.getItem(skipped)).toBeNull();
    download.resolve();
    await pending;
    expect(updater.state.kind).toBe("ready_to_install");
  });

  it("shows newer offers after skipping an older version", async () => {
    localStorage.setItem(channel, "stable");
    const updater = await controller();
    updater.skipCurrentUpdate();
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce({
      status: "available", id: "newer", version: "1.2.4", notes: null, size_bytes: null,
    });
    await updater.check(true);
    expect(updater.state).toMatchObject({ kind: "available", release: { version: "1.2.4" } });
  });
});

describe("download and verification", () => {
  it.each([true, false])("reports the actual restart choice through verification (autoInstall=%s)", async (autoInstall) => {
    const updater = await controller();
    const download = deferred();
    invoke.mockReturnValueOnce(download.promise);
    const started = updater.startDownload(autoInstall);
    const progress = invoke.mock.calls[0]![1].progress;
    expect(updater.state).toMatchObject({ kind: "downloading", autoInstall });
    progress.onmessage({ type: "downloading", id: release.id, downloaded: 4, total: 4 });
    expect(updater.state).toMatchObject({ kind: "downloading", autoInstall });
    progress.onmessage({ type: "verifying", id: release.id });
    expect(updater.state).toMatchObject({ kind: "verifying", step: "signature", autoInstall });
    download.resolve();
    await started;
    expect(updater.state.kind).toBe(autoInstall ? "installing" : "ready_to_install");
  });

  it("waits for the command after ready, ignoring other releases, duplicate clicks and late events", async () => {
    const updater = await controller();
    const download = deferred();
    invoke.mockReturnValueOnce(download.promise);
    const started = updater.startDownload(false);
    const progress = invoke.mock.calls[0]![1].progress;
    expect(invoke).toHaveBeenCalledWith("updater_download", { updateId: release.id, progress });
    await updater.startDownload();
    await updater.installNow();
    progress.onmessage({ type: "verifying", id: "other" });
    expect(updater.state.kind).toBe("downloading");
    progress.onmessage({ type: "downloading", id: release.id, downloaded: 5, total: 20 });
    progress.onmessage({ type: "downloading", id: release.id, downloaded: 10, total: null });
    expect(updater.state).toMatchObject({ receivedBytes: 10, totalBytes: 20 });
    progress.onmessage({ type: "verifying", id: release.id });
    progress.onmessage({ type: "ready", id: release.id });
    expect(updater.state).toMatchObject({ kind: "verifying", step: "signature", autoInstall: false });
    await updater.cancelDownload();
    download.resolve();
    await started;
    progress.onmessage({ type: "downloading", id: release.id, downloaded: 1, total: 20 });
    expect(updater.state).toMatchObject({ kind: "ready_to_install", release: { sizeBytes: 20 } });
    expect(commands()).toEqual(["updater_download"]);
  });

  it.each(["cancelled", "ready", "cancel_failed"])("honors cancellation when the outcome is %s", async (outcome) => {
    const updater = await controller();
    const download = deferred();
    invoke.mockReturnValueOnce(download.promise);
    if (outcome === "cancel_failed") invoke.mockRejectedValueOnce(new Error("IPC offline"));
    else invoke.mockResolvedValueOnce(undefined);
    const started = updater.startDownload();
    const cancel = updater.cancelDownload();
    await updater.cancelDownload();
    expect(updater.isBusy).toBe(true);
    if (outcome === "cancel_failed") {
      await cancel;
      invoke.mock.calls[0]![1].progress.onmessage({ type: "downloading", id: release.id, downloaded: 2, total: 4 });
      expect(updater.state).toMatchObject({ kind: "downloading", receivedBytes: 2, cancelError: "IPC offline", autoInstall: false });
    }
    if (outcome === "cancelled") download.reject({ code: "cancelled" });
    else download.resolve();
    await Promise.all([started, cancel]);
    expect(commands()).toEqual(["updater_download", "updater_cancel_download"]);
    expect(updater.state.kind).toBe(outcome === "cancelled" ? "available" : "ready_to_install");
    expect(updater.isBusy).toBe(false);
    expect(updater.cancelError).toBeNull();
  });

  it("keeps verification and the latest byte count if cancellation arrives too late", async () => {
    const updater = await controller();
    const download = deferred();
    const cancellation = deferred();
    invoke.mockReturnValueOnce(download.promise).mockReturnValueOnce(cancellation.promise);
    const started = updater.startDownload();
    const progress = invoke.mock.calls[0]![1].progress;
    const event = (downloaded: number) => progress.onmessage({ type: "downloading", id: release.id, downloaded, total: 100 });
    event(25);
    event(10);
    event(Number.NaN);
    expect(updater.state).toMatchObject({ receivedBytes: 25, totalBytes: 100 });
    const cancel = updater.cancelDownload();
    event(100);
    expect(updater.state).toMatchObject({ cancelPending: true, receivedBytes: 100, autoInstall: false });
    progress.onmessage({ type: "verifying", id: release.id });
    event(75);
    cancellation.reject(new Error("too late"));
    await cancel;
    expect(updater.state).toMatchObject({ kind: "verifying", step: "signature", autoInstall: false });
    download.resolve();
    await started;
    expect(updater.state.kind).toBe("ready_to_install");
    expect(commands()).toEqual(["updater_download", "updater_cancel_download"]);
  });

  it("keeps a failed user download retryable across timed checks", async () => {
    const updater = await controller();
    invoke.mockRejectedValueOnce(new Error("offline"));
    await updater.startDownload(false);
    await updater.check(true);
    expect(updater.state).toMatchObject({ kind: "error", stage: "download", retryable: true });
    await updater.retry();
    expect(commands()).toEqual(["updater_download", "updater_download"]);
  });

  it.each([true, false])("preserves autoInstall=%s on retry", async (autoInstall) => {
    const updater = await controller();
    invoke.mockRejectedValueOnce({ code: "network", message: "offline" });
    await updater.startDownload(autoInstall);
    expect(updater.state).toMatchObject({ kind: "error", stage: "download", retryable: true });
    await updater.retry();
    expect(updater.state.kind).toBe(autoInstall ? "installing" : "ready_to_install");
    expect(commands()).toEqual(["updater_download", "updater_download", ...(autoInstall ? ["install_and_relaunch"] : [])]);
  });

  it("requires a new check after a signature error", async () => {
    const updater = await controller();
    invoke.mockRejectedValueOnce({ code: "signature", message: "invalid" });
    await updater.startDownload();
    expect(updater.state).toMatchObject({ kind: "error", stage: "verify", retryable: false });
    await updater.retry();
    await updater.startDownload();
    expect(commands()).toEqual(["updater_download"]);
  });
});

describe("installation and recovery", () => {
  it("defers one installation until recording and all draft writes finish", async () => {
    const updater = await controller("ready_to_install");
    const write = deferred();
    const saving = deferred();
    const flush = vi.fn(() => {
      saving.resolve();
      return write.promise;
    });
    updater.registerDraftFlusher(flush);
    const finishRecording = updater.holdVoiceRecording();
    const first = updater.installNow();
    const second = updater.installNow();
    expect(updater.state.kind).toBe("waiting_recording");
    expect(updater.canStartVoiceRecording()).toBe(false);
    expect(updater.editingPausedForInstall).toBe(false);
    expect(flush).not.toHaveBeenCalled();
    finishRecording();
    await saving.promise;
    expect(updater.state).toMatchObject({ kind: "verifying", step: "drafts", autoInstall: true });
    expect(updater.editingPausedForInstall).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
    write.resolve();
    await Promise.all([first, second]);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("install_and_relaunch", { updateId: release.id });
    expect(updater.state.kind).toBe("installing");
    expect(updater.editingPausedForInstall).toBe(true);
    expect(updater.canStartVoiceRecording()).toBe(false);
  });

  it.each([true, false])("can postpone while waiting and resume once (immediate %s)", async (immediate) => {
    const updater = await controller("ready_to_install");
    const finish = updater.holdVoiceRecording();
    const saving = deferred();
    const started = deferred();
    const flush = vi.fn(() => { started.resolve(); return saving.promise; });
    updater.registerDraftFlusher(flush);
    const paused = updater.installNow();
    expect(updater.canStartVoiceRecording()).toBe(false);
    updater.postponeInstall();
    updater.postponeInstall();
    expect(updater.canStartVoiceRecording()).toBe(true);
    expect(updater.state.kind).toBe("ready_to_install");
    expect(updater.recordingActive).toBe(true);
    const resumed = immediate ? updater.installNow() : null;
    await paused;
    expect(updater.canStartVoiceRecording()).toBe(!immediate);
    expect(invoke).not.toHaveBeenCalled();
    finish();
    const installation = resumed ?? updater.installNow();
    await started.promise;
    updater.postponeInstall();
    expect(updater.state).toMatchObject({ kind: "verifying", step: "drafts", autoInstall: true });
    saving.resolve();
    await installation;
    expect(flush).toHaveBeenCalledOnce();
    expect(commands()).toEqual(["install_and_relaunch"]);
  });

  it("does not resume a postponed update when a late voice operation settles", async () => {
    const updater = await controller("ready_to_install");
    const pending = deferred();
    const voice = updater.withVoiceTask(() => pending.promise);
    const install = updater.installNow();
    pending.resolve();
    updater.postponeInstall();
    await Promise.all([voice, install]);
    expect(updater.canStartVoiceRecording()).toBe(true);
    expect(updater.state.kind).toBe("ready_to_install");
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(["failure", "throw"])("keeps both chats and voice tasks held after a %s until an explicit retry", async (failure) => {
    const updater = await controller("ready_to_install");
    const first = updater.holdVoiceRecording();
    const second = updater.holdVoiceRecording();
    const gate = deferred();
    const late = updater.withVoiceTask(() => gate.promise);
    const install = updater.installNow();
    first();
    first();
    const failed = updater.withVoiceTask(async () => {
      if (failure === "throw") throw new Error("outbox");
      return false;
    });
    if (failure === "throw") await expect(failed).rejects.toThrow("outbox");
    else await failed;
    second();
    expect(updater.recordingActive).toBe(true);
    expect(updater.state.kind).toBe("waiting_recording");
    gate.resolve();
    await Promise.all([late, install]);
    expect(updater.recordingActive).toBe(false);
    expect(updater.canStartVoiceRecording()).toBe(true);
    expect(updater.state).toMatchObject({ kind: "error", stage: "prepare", retryable: true });
    expect(invoke).not.toHaveBeenCalled();
    await updater.retry();
    expect(commands()).toEqual(["install_and_relaunch"]);
  });

  it("waits for outstanding writes after one fails and retries without redownloading", async () => {
    const updater = await controller("ready_to_install");
    const write = deferred();
    vi.useFakeTimers();
    const unregister = updater.registerDraftFlusher(() => { throw new Error("disk"); });
    updater.registerDraftFlusher(() => write.promise);
    const first = updater.installNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(updater.editingPausedForInstall).toBe(true);
    expect(updater.canStartVoiceRecording()).toBe(false);
    write.resolve();
    await first;
    expect(updater.state).toMatchObject({ kind: "error", stage: "prepare", message: "disk", retryable: true });
    expect(updater.editingPausedForInstall).toBe(false);
    expect(updater.canStartVoiceRecording()).toBe(true);
    unregister();
    invoke.mockRejectedValueOnce({ code: "install_failed", message: "busy" });
    await updater.retry();
    expect(updater.state).toMatchObject({ kind: "error", stage: "install", retryable: true });
    expect(updater.editingPausedForInstall).toBe(false);
    expect(updater.canStartVoiceRecording()).toBe(true);
    await updater.check(true);
    await updater.startDownload();
    await updater.retry();
    expect(updater.state.kind).toBe("installing");
    expect(commands()).toEqual(["install_and_relaunch", "install_and_relaunch"]);
  });

  it("rechecks an expired package instead of retrying its installation", async () => {
    const updater = await controller("ready_to_install");
    invoke.mockRejectedValueOnce({ code: "not_ready", message: "expired" })
      .mockResolvedValueOnce({ phase: "idle" })
      .mockResolvedValueOnce({ status: "up_to_date" });
    await updater.installNow();
    expect(updater.state).toMatchObject({ kind: "error", stage: "check", release: null, retryable: true });
    await updater.retry();
    expect(commands()).toEqual(["install_and_relaunch", "updater_status", "updater_check"]);
    expect(updater.lastCheckOutcome).toBe("up_to_date");
  });

  it("holds restored installation barriers through transient polling failures until ready", async () => {
    const updater = await controller();
    const snap = { update_id: release.id, version: release.version, active_channel: updater.channel };
    vi.useFakeTimers();
    invoke.mockResolvedValueOnce({ ...snap, phase: "installing" })
      .mockRejectedValueOnce(new Error("IPC offline"))
      .mockResolvedValueOnce({ ...snap, phase: "ready" });
    const check = updater.check(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(updater.state.kind).toBe("installing");
    expect(updater.editingPausedForInstall).toBe(true);
    expect(updater.canStartVoiceRecording()).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    await check;
    expect(updater.state.kind).toBe("ready_to_install");
    expect(updater.editingPausedForInstall).toBe(false);
    expect(updater.canStartVoiceRecording()).toBe(true);
    expect(commands()).toEqual(["updater_status", "updater_status", "updater_status"]);
  });

  it("observes an install after a reload with a different saved channel without switching channels", async () => {
    const updater = await controller();
    const channel = updater.channel;
    const snap = { update_id: release.id, version: release.version, active_channel: channel === "stable" ? "unstable" : "stable" };
    vi.useFakeTimers();
    invoke.mockResolvedValueOnce({ ...snap, phase: "installing" })
      .mockResolvedValueOnce({ ...snap, phase: "ready" })
      .mockResolvedValueOnce({ status: "up_to_date" });
    const check = updater.check(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(updater.state.kind).toBe("installing");
    expect(updater.editingPausedForInstall).toBe(true);
    expect(updater.canStartVoiceRecording()).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    await check;
    expect(updater.channel).toBe(channel);
    expect(updater.editingPausedForInstall).toBe(false);
    expect(updater.canStartVoiceRecording()).toBe(true);
    expect(updater.state.kind).toBe("idle");
    expect(invoke).toHaveBeenLastCalledWith("updater_check", { channel });
  });

  it("offers release notes without dropping lines past line 8 (R34-2)", async () => {
    const updater = await controller();
    const twelveLines = Array.from({ length: 12 }, (_, i) => `- Release item ${i + 1}`).join("\n");
    invoke
      .mockResolvedValueOnce({ phase: "idle", self_update_supported: true })
      .mockResolvedValueOnce({ status: "available", id: "rel-12", version: "2.0.0", notes: twelveLines, size_bytes: 1024 });
    await updater.check();
    expect(updater.state.kind).toBe("available");
    if (updater.state.kind === "available") {
      expect(updater.state.release.notes).toHaveLength(12);
      expect(updater.state.release.notes[8]).toBe("Release item 9");
      expect(updater.state.release.notes[11]).toBe("Release item 12");
    }
  });

  it("offers release notes but no download on a platform without self-update", async () => {
    const updater = await controller();
    invoke.mockResolvedValueOnce({ phase: "idle", self_update_supported: false })
      .mockResolvedValueOnce({ status: "available", id: release.id, version: release.version, notes: "Fix" });
    await updater.check();
    expect(updater.state).toMatchObject({ kind: "available", release: { manualOnly: true, notes: ["Fix"] } });
    await updater.startDownload();
    expect(commands()).toEqual(["updater_status", "updater_check"]);
  });

  it.each([true, false])("respects skipped versions on resumed checks with silent=%s", async (silent) => {
    const updater = await controller();
    updater.skippedByChannel = { [updater.channel]: release.version };
    const snap = { update_id: release.id, version: release.version, active_channel: updater.channel };
    vi.useFakeTimers();
    invoke.mockResolvedValueOnce({ ...snap, phase: "checking" })
      .mockResolvedValueOnce({ ...snap, phase: "available" });
    const check = updater.check(silent);
    await vi.advanceTimersByTimeAsync(400);
    await check;
    expect(updater.state.kind).toBe(silent ? "idle" : "available");
    expect(commands()).toEqual(["updater_status", "updater_status"]);
  });
});

