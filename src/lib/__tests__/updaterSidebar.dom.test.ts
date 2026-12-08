import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import SidebarUpdateCard from "../SidebarUpdateCard.svelte";
import { formatBytesRu, type UpdateRelease } from "../updater.svelte";

const SAMPLE_RELEASE: UpdateRelease = {
  id: "upd-42",
  version: "0.0.1-alpha.2",
  displayVersion: "0.0.0.2",
  sizeBytes: 14_200_000,
  notes: ["Улучшенная палитра стекла", "Исправлена стабильность трея"],
};

describe("SidebarUpdateCard", () => {
  it("formats Russian MB sizes and transitions cleanly from available -> downloading -> waiting_recording -> error retry", async () => {
    expect(formatBytesRu(14_200_000)).toBe("14,2 МБ");

    const onDownload = vi.fn();
    const onInstall = vi.fn();
    const onRetry = vi.fn();
    const onOpenWhatsNew = vi.fn();

    const { getByText, getByTestId, rerender } = render(SidebarUpdateCard, {
      props: {
        state: { kind: "available", release: SAMPLE_RELEASE, attemptId: "att-1" },
        motion: true,
        onDownload,
        onInstall,
        onRetry,
        onOpenWhatsNew,
      },
    });

    expect(getByTestId("sidebar-update-card")).toBeTruthy();
    expect(getByTestId("sidebar-update-card").textContent).toContain("α 0.0.0.2");

    // Expand inline changelog preview and open full What's New modal.
    await fireEvent.click(getByText("Изменения"));
    expect(getByText("Улучшенная палитра стекла")).toBeTruthy();
    await fireEvent.click(getByText("Открыть «Что нового»"));
    expect(onOpenWhatsNew).toHaveBeenCalledWith("0.0.1-alpha.2", SAMPLE_RELEASE.notes);

    await fireEvent.click(getByText("Обновить"));
    expect(onDownload).toHaveBeenCalledTimes(1);

    // Downloading state renders real progress percentage & progressbar.
    await rerender({
      state: {
        kind: "downloading",
        release: SAMPLE_RELEASE,
        attemptId: "att-1",
        receivedBytes: 7_100_000,
        totalBytes: 14_200_000,
      },
      motion: true,
      onDownload,
      onInstall,
      onRetry,
      onOpenWhatsNew,
    });
    expect(getByText("50%")).toBeTruthy();

    // Waiting for active voice recording before installing.
    await rerender({
      state: { kind: "waiting_recording", release: SAMPLE_RELEASE, attemptId: "att-1" },
      motion: true,
      onDownload,
      onInstall,
      onRetry,
      onOpenWhatsNew,
    });
    expect(getByText(/Ждём окончания записи голосового/)).toBeTruthy();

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
});
