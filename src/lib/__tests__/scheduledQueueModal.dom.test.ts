import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import ScheduledQueueModal, { type ScheduledMessageItem } from "../ScheduledQueueModal.svelte";
import { settle } from "../test-setup/chat";

function makeScheduled(count: number): ScheduledMessageItem[] {
  const base = Math.floor(Date.now() / 1000) + 3600;
  // Return intentionally unsorted to verify chronological sort in UI.
  return Array.from({ length: count }, (_, idx) => {
    const id = count - idx;
    return {
      id,
      peerId: 777,
      date: base + id * 600,
      text: `Отложенное #${id}`,
      kind: "text",
      fileName: id === 3 ? "report.pdf" : null,
    };
  });
}

afterEach(() => {
  cleanup();
});

describe("ScheduledQueueModal (E6)", () => {
  it("renders all 12 items chronologically with no 6-item cap and supports send/reschedule/delete", async () => {
    const invoker = document.createElement("button");
    document.body.appendChild(invoker);
    invoker.focus();

    const queue = makeScheduled(12);
    const loadQueue = vi.fn(async () => queue);
    const onsendnow = vi.fn(async () => {});
    const onreschedule = vi.fn(async (id: number, scheduleDate: number): Promise<ScheduledMessageItem> => ({
      ...queue.find((item) => item.id === id)!,
      date: scheduleDate,
    }));
    const ondelete = vi.fn(async (id: number) => {
      if (id === 2) throw new Error("Не удалось удалить");
    });
    const onclose = vi.fn();

    const { unmount } = render(ScheduledQueueModal, {
      props: { slot: "42", peerId: 777, loadQueue, onsendnow, onreschedule, ondelete, onclose },
    });
    await settle(6);

    const dialog = screen.getByRole("dialog", { name: "Отложенные сообщения" });
    expect(dialog.closest(".sq-backdrop")?.parentElement).toBe(document.body);

    const cards = dialog.querySelectorAll<HTMLElement>(".sq-card");
    expect(cards).toHaveLength(12);
    expect(cards[0].dataset.scheduledId).toBe("1");
    expect(cards[11].dataset.scheduledId).toBe("12");
    expect(screen.getByText("report.pdf")).toBeTruthy();

    // Send item #1 now.
    await fireEvent.click(cards[0].querySelector<HTMLButtonElement>(".sq-btn-primary")!);
    await settle(6);
    expect(onsendnow).toHaveBeenCalledWith(1);
    expect(dialog.querySelectorAll(".sq-card")).toHaveLength(11);

    // Failed delete on item #2 keeps it in queue and displays error banner.
    const card2 = dialog.querySelector<HTMLElement>('[data-scheduled-id="2"]')!;
    await fireEvent.click(card2.querySelector<HTMLButtonElement>(".sq-btn-danger")!);
    await settle(6);
    expect(ondelete).toHaveBeenCalledWith(2);
    expect(screen.getByRole("alert").textContent).toContain("Не удалось удалить");
    expect(dialog.querySelector('[data-scheduled-id="2"]')).not.toBeNull();

    // Inline reschedule rejects past date, accepts future date, Escape cancels editor before closing.
    const card3 = dialog.querySelector<HTMLElement>('[data-scheduled-id="3"]')!;
    const rescheduleBtn = [...card3.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Перенести",
    )!;
    await fireEvent.click(rescheduleBtn);
    await settle(4);

    const input = card3.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    await fireEvent.input(input, { target: { value: "2020-01-01T10:00" } });
    await fireEvent.click(screen.getByRole("button", { name: "Сохранить время" }));
    await settle(4);
    expect(screen.getByRole("alert").textContent).toContain("прошедшее время");
    expect(onreschedule).not.toHaveBeenCalled();

    // Escape closes inline editor without closing modal.
    await fireEvent.keyDown(dialog, { key: "Escape" });
    await settle(4);
    expect(onclose).not.toHaveBeenCalled();
    expect(card3.querySelector('input[type="datetime-local"]')).toBeNull();

    // Reopen and submit valid future date.
    await fireEvent.click(
      [...card3.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "Перенести")!,
    );
    await settle(4);
    const futureInput = card3.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    await fireEvent.input(futureInput, { target: { value: "2099-05-01T12:30" } });
    await fireEvent.click(screen.getByRole("button", { name: "Сохранить время" }));
    await settle(6);
    expect(onreschedule).toHaveBeenCalledWith(3, expect.any(Number));

    // Next Escape closes modal and unmount restores invoker focus.
    await fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);

    unmount();
    expect(document.activeElement).toBe(invoker);
    invoker.remove();
  });
});
