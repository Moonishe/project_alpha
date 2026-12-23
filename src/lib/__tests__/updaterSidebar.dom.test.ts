import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import SidebarUpdateCard from "../SidebarUpdateCard.svelte";
import {
  compareDisplayVersions,
  markVersionSeen,
  readLastSeenVersion,
  shouldShowWhatsNew,
} from "../changelog";
import { formatBytesRu, updater, type UpdateRelease } from "../updater.svelte";

const SAMPLE_RELEASE: UpdateRelease = {
  id: "upd-42",
  version: "0.0.2-unstable.1",
  displayVersion: "0.0.2 unstable",
  sizeBytes: 14_200_000,
  notes: ["Улучшенная палитра стекла", "Исправлена стабильность трея"],
};

describe("SidebarUpdateCard", () => {
  it("only presents real release notes and actions supported by the system", async () => {
    const props = {
      state: { kind: "available" as const, release: { ...SAMPLE_RELEASE, manualOnly: true }, attemptId: "att-1" },
      onDownload: vi.fn(), onRetry: vi.fn(), onInstall: vi.fn(), onSkip: vi.fn(), onOpenWhatsNew: vi.fn(),
    };
    const view = render(SidebarUpdateCard, { props });
    expect(view.queryByText("Обновить и перезапустить")).toBeNull();
    expect(view.getByText(/менеджер пакетов/)).toBeTruthy();
    await fireEvent.click(view.getByText("Изменения"));
    expect(view.getByText("Перевести")).toBeTruthy();
    await view.rerender({ ...props, state: { ...props.state, release: { ...SAMPLE_RELEASE, notes: [] } } });
    expect(view.queryByText("Изменения")).toBeNull();
    expect(view.queryByText("Перевести")).toBeNull();
    expect(view.queryByText(/Fluid Liquid Glass/)).toBeNull();
    expect(view.getByText("Обновить и перезапустить")).toBeTruthy();
    expect(view.getByText(/автоматически перезапустится/)).toBeTruthy();
    await view.rerender(props);
    expect(view.queryByText("Перевести")).toBeNull();
  });

  it("orders keyboard navigation to the notes before other actions", async () => {
    const view = render(SidebarUpdateCard, { props: {
      state: { kind: "available", release: SAMPLE_RELEASE, attemptId: "att-1" },
      onDownload: vi.fn(), onRetry: vi.fn(), onInstall: vi.fn(), onSkip: vi.fn(), onOpenWhatsNew: vi.fn(),
    } });
    const disclosure = view.getByRole("button", { name: "Изменения" });
    await fireEvent.click(disclosure);
    const controls = view.getAllByRole("button");
    expect(controls[0]).toBe(disclosure);
    expect(controls[1]).toBe(view.getByText("Открыть «Что нового»"));
  });

  it("retries cancellation without restarting the download and disables pending requests", async () => {
    const state = {
      kind: "downloading" as const, release: SAMPLE_RELEASE, attemptId: "att-1",
      autoInstall: false,
      receivedBytes: 7_100_000, totalBytes: 14_200_000, cancelError: "IPC offline",
    };
    const props = {
      state, onCancel: vi.fn(), onDownload: vi.fn(), onRetry: vi.fn(), onInstall: vi.fn(), onOpenWhatsNew: vi.fn(),
    };
    const view = render(SidebarUpdateCard, { props });
    expect(view.getByRole("alert").textContent).toContain("Не удалось отменить загрузку");
    expect(view.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
    await fireEvent.click(view.getByRole("button", { name: "Повторить отмену" }));
    expect(props.onCancel).toHaveBeenCalledOnce();
    expect(props.onRetry).not.toHaveBeenCalled();
    expect(props.onDownload).not.toHaveBeenCalled();
    await view.rerender({ ...props, state: { ...state, cancelPending: true, cancelError: null } });
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByRole("button", { name: "Отменяем…" }).hasAttribute("disabled")).toBe(true);
    expect(view.queryByText(/автоматически перезапустится/)).toBeNull();
  });

  it("only announces a restart for downloads that will install automatically", async () => {
    const item = { release: SAMPLE_RELEASE, attemptId: "att-1", autoInstall: false };
    const props = {
      onDownload: vi.fn(), onRetry: vi.fn(), onInstall: vi.fn(), onOpenWhatsNew: vi.fn(),
      state: { ...item, kind: "downloading" as const, receivedBytes: 1, totalBytes: 10 },
    };
    const view = render(SidebarUpdateCard, { props });
    expect(view.queryByText(/автоматически перезапустится/)).toBeNull();
    const verifying = { ...item, kind: "verifying" as const, step: "signature" as const };
    await view.rerender({ ...props, state: verifying });
    expect(view.getByRole("status").textContent).toContain("подпись");
    expect(view.getByTestId("sidebar-update-card").textContent).not.toContain("перезапуск");
    await view.rerender({ ...props, state: { ...verifying, autoInstall: true } });
    expect(view.getByRole("status").textContent).toContain("перед перезапуском");
    expect(view.getByRole("progressbar").getAttribute("aria-valuetext")).toContain("перед перезапуском");
  });

  it("formats Russian MB sizes and transitions cleanly from available -> downloading -> waiting_recording -> error retry", async () => {
    expect(formatBytesRu(14_200_000)).toBe("14,2 МБ");

    const onDownload = vi.fn();
    const onCancel = vi.fn();
    const onSkip = vi.fn();
    const onPostpone = vi.fn();
    const onInstall = vi.fn();
    const onRetry = vi.fn();
    const onOpenWhatsNew = vi.fn();

    const { getByText, getByTestId, rerender } = render(SidebarUpdateCard, {
      props: {
        state: { kind: "available", release: SAMPLE_RELEASE, attemptId: "att-1" },
        motion: true,
        onDownload,
        onCancel,
        onSkip,
        onInstall,
        onRetry,
        onOpenWhatsNew,
      },
    });

    expect(getByTestId("sidebar-update-card")).toBeTruthy();
    expect(getByTestId("sidebar-update-card").textContent).toContain("0.0.2 unstable");

    // Expand inline changelog preview and open full What's New modal.
    await fireEvent.click(getByText("Изменения"));
    expect(getByText("Улучшенная палитра стекла")).toBeTruthy();
    await fireEvent.click(getByText("Открыть «Что нового»"));
    expect(onOpenWhatsNew).toHaveBeenCalledWith("0.0.2-unstable.1", SAMPLE_RELEASE.notes);

    await fireEvent.click(getByText("Пропустить"));
    expect(onSkip).toHaveBeenCalledTimes(1);

    await fireEvent.click(getByText("Обновить и перезапустить"));
    expect(onDownload).toHaveBeenCalledTimes(1);

    // Downloading state renders real progress percentage, restart disclosure & Cancel button.
    await rerender({
      state: {
        kind: "downloading",
        autoInstall: true,
        release: SAMPLE_RELEASE,
        attemptId: "att-1",
        receivedBytes: 7_100_000,
        totalBytes: 14_200_000,
      },
      motion: true,
      onDownload,
      onCancel,
      onSkip,
      onInstall,
      onRetry,
      onOpenWhatsNew,
    });
    expect(getByText("50%")).toBeTruthy();
    expect(getByText(/автоматически перезапустится/)).toBeTruthy();
    await fireEvent.click(getByText("Отмена"));
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Ready state explicitly discloses restart on install action.
    await rerender({
      state: { kind: "ready_to_install", release: SAMPLE_RELEASE, attemptId: "att-1" },
      motion: true,
      onDownload,
      onInstall,
      onRetry,
      onOpenWhatsNew,
    });
    expect(getByText(/потребуется перезапуск/)).toBeTruthy();
    await fireEvent.click(getByText("Перезапустить и установить"));
    expect(onInstall).toHaveBeenCalledTimes(1);
    onInstall.mockClear();

    // Waiting for active voice recording before installing.
    await rerender({
      state: { kind: "waiting_recording", release: SAMPLE_RELEASE, attemptId: "att-1" },
      onPostpone,
      motion: true,
      onDownload,
      onInstall,
      onRetry,
      onOpenWhatsNew,
    });
    expect(getByText(/После обработки записи приложение перезапустится/)).toBeTruthy();
    await fireEvent.click(getByText("Позже"));
    expect(onPostpone).toHaveBeenCalledOnce();
    expect(onInstall).not.toHaveBeenCalled();

    // Network drop offers Retry.
    await rerender({
      state: {
        kind: "error",
        release: SAMPLE_RELEASE,
        attemptId: "att-1",
        stage: "download",
        message: "Соединение прервано",
        retryable: true,
      },
      motion: true,
      onDownload,
      onInstall,
      onRetry,
      onOpenWhatsNew,
    });
    await fireEvent.click(getByText("Повторить"));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("preserves ready_to_install and retryable prepare/install errors across check() calls and keeps markVersionSeen monotonic", async () => {
    updater.setStateForTest({
      kind: "ready_to_install",
      release: SAMPLE_RELEASE,
      attemptId: "att-ready",
    });
    await updater.check(false);
    expect(updater.state.kind).toBe("ready_to_install");

    for (const stage of ["prepare", "install"] as const) {
      updater.setStateForTest({
        kind: "error",
        release: SAMPLE_RELEASE,
        attemptId: `att-${stage}`,
        stage,
        message: "Temporary failure",
        retryable: true,
      });
      await updater.check(false);
      expect(updater.state.kind).toBe("error");
      if (updater.state.kind === "error") {
        expect(updater.state.stage).toBe(stage);
      }
    }
    updater.setStateForTest({ kind: "idle" });

    markVersionSeen("0.0.2-unstable.1");
    markVersionSeen("0.0.1-alpha.1");
    expect(readLastSeenVersion()).toBe("0.0.2-unstable.1");
    expect(shouldShowWhatsNew("0.0.2-unstable.1")).toBe(false);
    expect(shouldShowWhatsNew("0.0.2-unstable.2")).toBe(true);
  });

  it("switches strictly between stable and unstable channels, clearing stale offers, and orders unstable versions", async () => {
    expect(compareDisplayVersions("0.0.1-unstable.2", "0.0.1-unstable.1")).toBeGreaterThan(0);
    expect(compareDisplayVersions("0.0.1-unstable.10", "0.0.1-unstable.2")).toBeGreaterThan(0);
    expect(compareDisplayVersions("0.0.1", "0.0.1-unstable.9")).toBeGreaterThan(0);

    await updater.setChannel("unstable");
    updater.setStateForTest({
      kind: "ready_to_install",
      release: SAMPLE_RELEASE,
      attemptId: "att-ch",
    });
    const switched = await updater.setChannel("stable");
    expect(switched).toBe(true);
    expect(updater.channel).toBe("stable");
    expect(updater.state.kind).toBe("idle");
    expect(updater.lastCheckOutcome).toBeNull();
    expect(updater.channelError).toBeNull();

    // Channel switch while busy refuses cleanly and surfaces channelError.
    updater.setStateForTest({ kind: "checking" });
    const blocked = await updater.setChannel("unstable");
    expect(blocked).toBe(false);
    expect(updater.channel).toBe("stable");
    expect(updater.channelError).toBeTruthy();

    updater.setStateForTest({ kind: "idle" });
    await updater.setChannel("unstable");
  });

  it("preserves all release notes beyond 8 lines when opening What's New and discloses preview truncation (R34-2)", async () => {
    const longNotes = Array.from({ length: 12 }, (_, i) => `Изменение #${i + 1}`);
    const onOpenWhatsNew = vi.fn();
    const view = render(SidebarUpdateCard, {
      props: {
        state: {
          kind: "available",
          release: { ...SAMPLE_RELEASE, notes: longNotes },
          attemptId: "att-long",
        },
        onDownload: vi.fn(),
        onInstall: vi.fn(),
        onRetry: vi.fn(),
        onOpenWhatsNew,
      },
    });
    await fireEvent.click(view.getByText("Изменения"));
    expect(view.getByText("Изменение #1")).toBeTruthy();
    expect(view.getByText("Изменение #3")).toBeTruthy();
    expect(view.queryByText("Изменение #4")).toBeNull();
    expect(view.getByText(/Показаны 3 из 12/)).toBeTruthy();
    await fireEvent.click(view.getByText("Открыть «Что нового»"));
    expect(onOpenWhatsNew).toHaveBeenCalledWith(SAMPLE_RELEASE.version, longNotes);
  });
});
