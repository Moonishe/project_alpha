import { afterEach, describe, expect, it, vi } from "vitest";

const { invokeSpy } = vi.hoisted(() => ({
  invokeSpy: vi.fn(() => {
    throw new Error("DownloadCenterModal must never invoke delete/file IPC when removing a record");
  }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeSpy,
  isTauri: () => false,
}));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import DownloadCenterModal from "../DownloadCenterModal.svelte";
import { createDownloadRegistry } from "../downloadRegistry.svelte";

afterEach(() => {
  cleanup();
  invokeSpy.mockClear();
});

describe("DownloadCenterModal", () => {
  it("renders tabs with counts, progress, multi-consumer info, and supports keyboard tab navigation", async () => {
    const registry = createDownloadRegistry();
    const active = registry.startDownload({
      slot: "42",
      fileKey: "f-active",
      fileName: "Quarterly\u202EReport.pdf",
      consumerId: "pane-1",
      totalBytes: 2048,
    });
    registry.startDownload({
      slot: "42",
      fileKey: "f-active",
      fileName: "Quarterly\u202EReport.pdf",
      consumerId: "pane-2",
      totalBytes: 2048,
    });
    registry.updateProgress("42", active.id, 1024);

    const done = registry.startDownload({
      slot: "42",
      fileKey: "f-done",
      fileName: "slides.pdf",
      consumerId: "pane-1",
      totalBytes: 4096,
    });
    registry.markCompleted("42", done.id, "C:/downloads/slides.pdf");

    const failed = registry.startDownload({
      slot: "42",
      fileKey: "f-fail",
      fileName: "broken.zip",
      consumerId: "pane-1",
      totalBytes: 512,
    });
    registry.markFailed("42", failed.id, "Тайм-аут сети");

    const onopenfile = vi.fn();
    const onrevealfile = vi.fn();
    const onclose = vi.fn();

    render(DownloadCenterModal, {
      props: { slot: "42", registry, onclose, onopenfile, onrevealfile },
    });

    const dialog = screen.getByRole("dialog", { name: "Центр загрузок" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");

    const tabActive = screen.getByRole("tab", { name: /Сейчас/ });
    const tabDone = screen.getByRole("tab", { name: /Готовые/ });
    const tabFailed = screen.getByRole("tab", { name: /Ошибки/ });
    expect(tabActive.textContent).toContain("1");
    expect(tabDone.textContent).toContain("1");
    expect(tabFailed.textContent).toContain("1");

    // Bidi override must be sanitized from file name.
    expect(dialog.textContent).not.toContain("\u202E");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
    expect(dialog.textContent).toContain("Потребителей: 2");

    // ArrowRight moves to Completed tab.
    await fireEvent.keyDown(tabActive, { key: "ArrowRight" });
    expect(tabDone.getAttribute("aria-selected")).toBe("true");
    await fireEvent.click(screen.getByRole("button", { name: "Открыть" }));
    expect(onopenfile).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getByRole("button", { name: "Показать в папке" }));
    expect(onrevealfile).toHaveBeenCalledTimes(1);

    // Removing completed record never invokes any delete IPC.
    await fireEvent.click(screen.getByRole("button", { name: /Убрать из списка/ }));
    expect(registry.completedItems("42")).toHaveLength(0);
    expect(screen.getByText("Нет завершённых загрузок")).toBeTruthy();
    expect(invokeSpy).not.toHaveBeenCalled();

    // End jumps to Failed tab and Retry re-activates the failed entry.
    await fireEvent.keyDown(tabDone, { key: "End" });
    expect(tabFailed.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("Тайм-аут сети")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(registry.activeItems("42")).toHaveLength(2);
    expect(screen.getByText("Ошибок загрузок нет")).toBeTruthy();
  });

  it("isolates displayed entries strictly by account slot and shows empty state", async () => {
    const registry = createDownloadRegistry();
    registry.startDownload({ slot: "42", fileKey: "a", fileName: "alice.pdf", consumerId: "c1" });
    registry.startDownload({ slot: "777", fileKey: "b", fileName: "bob.pdf", consumerId: "c2" });

    const view = render(DownloadCenterModal, {
      props: { slot: "42", registry, onclose: vi.fn() },
    });
    expect(screen.getByText("alice.pdf")).toBeTruthy();
    expect(screen.queryByText("bob.pdf")).toBeNull();

    await view.rerender({ slot: "777", registry, onclose: vi.fn() });
    expect(screen.getByText("bob.pdf")).toBeTruthy();
    expect(screen.queryByText("alice.pdf")).toBeNull();

    await view.rerender({ slot: "999", registry, onclose: vi.fn() });
    expect(screen.getByText("Нет активных загрузок")).toBeTruthy();
  });

  it("closes on Escape unless another alertdialog layer sits above it", async () => {
    const onclose = vi.fn();
    render(DownloadCenterModal, {
      props: { slot: "42", registry: createDownloadRegistry(), onclose },
    });

    const topAlert = document.createElement("div");
    topAlert.className = "confirm";
    topAlert.style.zIndex = "80";
    topAlert.setAttribute("role", "alertdialog");
    document.body.append(topAlert);
    try {
      await fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
      expect(onclose).not.toHaveBeenCalled();
    } finally {
      topAlert.remove();
    }

    await fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("moves initial focus inside dialog, traps Tab, restores invoker on close, and caps 3-digit counts at 999+", async () => {
    const invoker = document.createElement("button");
    invoker.textContent = "Open downloads";
    document.body.append(invoker);
    invoker.focus();

    const registry = createDownloadRegistry();
    const first = registry.startDownload({ slot: "42", fileKey: "bulk-0", fileName: "f-0.bin", consumerId: "c1" });
    // Exercise the UI's overflow formatting against a legacy/imported snapshot
    // without bypassing the registry's active-download admission limit.
    vi.spyOn(registry, "activeItems").mockReturnValue(
      Array.from({ length: 1000 }, (_, index) => ({ ...first, id: `bulk-${index}`, fileKey: `bulk-${index}`, fileName: `f-${index}.bin` })),
    );

    const view = render(DownloadCenterModal, {
      props: { slot: "42", registry, onclose: vi.fn() },
    });
    await Promise.resolve();
    await Promise.resolve();

    const dialog = screen.getByRole("dialog", { name: "Центр загрузок" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(screen.getByRole("tab", { name: /Сейчас/ }).textContent).toContain("999+");

    // Tabbing from the last focusable button wraps back inside the modal.
    const focusables = [...dialog.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
    expect(focusables.length).toBeGreaterThan(1);
    focusables.at(-1)!.focus();
    await fireEvent.keyDown(window, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Unmounting restores focus to the invoker button.
    view.unmount();
    expect(document.activeElement).toBe(invoker);
    invoker.remove();
  });
});
