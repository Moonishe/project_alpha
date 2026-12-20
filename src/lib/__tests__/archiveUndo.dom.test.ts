import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import ArchiveUndo from "../ArchiveUndo.svelte";

describe("ArchiveUndo", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("resets to a fresh 5s timer when card id changes even on a reused instance", async () => {
    const ondismiss = vi.fn();
    const view = render(ArchiveUndo, {
      props: {
        id: "folder-1",
        label: "Добавлено в папку: 1",
        dismissLabel: "Закрыть уведомление о папке",
        onundo: vi.fn(),
        ondismiss,
      },
    });
    await vi.advanceTimersByTimeAsync(4500);
    expect(ondismiss).not.toHaveBeenCalled();

    await view.rerender({
      id: "folder-2",
      label: "Добавлено в папку: 2",
      dismissLabel: "Закрыть уведомление о папке",
      onundo: vi.fn(),
      ondismiss,
    });
    await vi.advanceTimersByTimeAsync(4500);
    expect(ondismiss).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600);
    expect(ondismiss).toHaveBeenCalledTimes(1);
  });

  it("grants a fresh 5s retry window after busy returns to false without dismissing", async () => {
    const ondismiss = vi.fn();
    const view = render(ArchiveUndo, {
      props: {
        id: "folder-retry",
        label: "Добавлено в папку: 1",
        busy: false,
        onundo: vi.fn(),
        ondismiss,
      },
    });
    await vi.advanceTimersByTimeAsync(4950);
    await view.rerender({ id: "folder-retry", label: "Добавлено в папку: 1", busy: true, onundo: vi.fn(), ondismiss });
    await vi.advanceTimersByTimeAsync(500);
    expect(ondismiss).not.toHaveBeenCalled();

    await view.rerender({ id: "folder-retry", label: "Добавлено в папку: 1", busy: false, actionLabel: "Повторить", onundo: vi.fn(), ondismiss });
    flushSync();
    await vi.advanceTimersByTimeAsync(4500);
    expect(ondismiss).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600);
    expect(ondismiss).toHaveBeenCalledTimes(1);
  });

  it("uses a folder-appropriate dismiss aria-label that does not mention archive", () => {
    const view = render(ArchiveUndo, {
      props: {
        id: "folder-3",
        label: "Добавлено в «Работа»: 2",
        dismissLabel: "Закрыть уведомление о папке",
        onundo: vi.fn(),
        ondismiss: vi.fn(),
      },
    });
    const buttons = [...view.container.querySelectorAll("button")];
    const dismiss = buttons.at(-1)!;
    expect(dismiss.getAttribute("aria-label")).toBe("Закрыть уведомление о папке");
    expect(dismiss.getAttribute("aria-label")?.toLowerCase()).not.toContain("архив");
  });

  it("pauses dismissal while hovered or focused and triggers onundo on click", async () => {
    const onundo = vi.fn();
    const ondismiss = vi.fn();
    const view = render(ArchiveUndo, {
      props: { id: "folder-4", label: "Изменено", onundo, ondismiss },
    });
    const box = view.container.querySelector(".archive-undo")!;
    await fireEvent.mouseEnter(box);
    await vi.advanceTimersByTimeAsync(8000);
    expect(ondismiss).not.toHaveBeenCalled();
    await fireEvent.click(view.container.querySelector("button")!);
    expect(onundo).toHaveBeenCalledTimes(1);
    await fireEvent.mouseLeave(box);
    await vi.advanceTimersByTimeAsync(5100);
    expect(ondismiss).toHaveBeenCalledTimes(1);
  });
});
