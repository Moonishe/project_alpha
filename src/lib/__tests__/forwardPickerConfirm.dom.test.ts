import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import ForwardPicker from "../ForwardPicker.svelte";
import { makeDialog } from "../test-setup/fixtures";

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

afterEach(() => {
  cleanup();
});

describe("ForwardPicker confirmation mode (E3)", () => {
  it("requires explicit confirmation when requireConfirmation is true and peels Escape before closing", async () => {
    const alice = makeDialog({ id: 10, title: "Алиса" });
    const bob = makeDialog({ id: 20, title: "Боб" });
    const onpick = vi.fn();
    const onclose = vi.fn();

    const view = render(ForwardPicker, {
      props: {
        dialogs: [alice, bob],
        requireConfirmation: true,
        onpick,
        onclose,
      },
    });
    await settle();

    // Selecting Алиса opens confirmation bar and does NOT call onpick yet.
    await fireEvent.click(view.getByRole("button", { name: /Алиса/ }));
    await settle();
    expect(onpick).not.toHaveBeenCalled();
    expect(view.getByRole("region", { name: "Подтверждение пересылки" }).textContent).toContain("Алиса");

    // Escape backs out of confirmation without closing the picker.
    await fireEvent.keyDown(window, { key: "Escape" });
    await settle();
    expect(onclose).not.toHaveBeenCalled();
    expect(view.queryByRole("region", { name: "Подтверждение пересылки" })).toBeNull();

    // Select Боб, click "Изменить адресата" -> back to list, still no onpick.
    await fireEvent.click(view.getByRole("button", { name: /Боб/ }));
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Изменить адресата" }));
    await settle();
    expect(onpick).not.toHaveBeenCalled();
    expect(view.queryByRole("region", { name: "Подтверждение пересылки" })).toBeNull();

    // Select Боб again and confirm -> calls onpick with Боб.
    await fireEvent.click(view.getByRole("button", { name: /Боб/ }));
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Подтвердить пересылку" }));
    await settle();
    expect(onpick).toHaveBeenCalledTimes(1);
    expect(onpick.mock.calls[0][0].id).toBe(20);
  });

  it("keeps default immediate pick behavior when requireConfirmation is false/omitted", async () => {
    const alice = makeDialog({ id: 10, title: "Алиса" });
    const onpick = vi.fn();
    const view = render(ForwardPicker, {
      props: {
        dialogs: [alice],
        onpick,
        onclose: vi.fn(),
      },
    });
    await settle();

    await fireEvent.click(view.getByRole("button", { name: /Алиса/ }));
    await settle();
    expect(onpick).toHaveBeenCalledTimes(1);
    expect(onpick.mock.calls[0][0].id).toBe(10);
  });

  it("prevents duplicate commits and keeps the destination retryable after failure", async () => {
    const alice = makeDialog({ id: 10, title: "Алиса" });
    let finishFirst!: (succeeded: boolean) => void;
    const firstAttempt = new Promise<boolean>((resolve) => { finishFirst = resolve; });
    const onpick = vi.fn()
      .mockImplementationOnce(() => firstAttempt)
      .mockResolvedValueOnce(true);
    const onclose = vi.fn();
    const view = render(ForwardPicker, {
      props: {
        dialogs: [alice],
        requireConfirmation: true,
        onpick,
        onclose,
      },
    });
    await settle();

    await fireEvent.click(view.getByRole("button", { name: /Алиса/ }));
    await settle();
    const confirm = view.getByRole("button", { name: "Подтвердить пересылку" });
    await fireEvent.click(confirm);
    await fireEvent.click(confirm);
    expect(onpick).toHaveBeenCalledTimes(1);
    expect(onclose).not.toHaveBeenCalled();

    finishFirst(false);
    await settle();
    expect(view.getByRole("region", { name: "Подтверждение пересылки" })).not.toBeNull();
    expect(onclose).not.toHaveBeenCalled();

    await fireEvent.click(view.getByRole("button", { name: "Подтвердить пересылку" }));
    await settle();
    expect(onpick).toHaveBeenCalledTimes(2);
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});
