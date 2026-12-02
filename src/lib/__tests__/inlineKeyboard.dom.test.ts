import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import InlineKeyboard from "../InlineKeyboard.svelte";

describe("InlineKeyboard component", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders rows with action badges and invokes onpress for clickable buttons", async () => {
    const onpress = vi.fn();
    render(InlineKeyboard, {
      props: {
        rows: [
          [
            { text: "Подтвердить", kind: "callback", data: "b2s=" },
            { text: "Документация", kind: "url", data: "https://example.com" },
          ],
          [
            { text: "Скопировать код", kind: "copy", data: "XYZ-123" },
            { text: "Другое", kind: "other", data: null },
          ],
        ],
        busyKey: "0:0",
        onpress,
      },
    });

    const callbackBtn = screen.getByRole("button", { name: "Подтвердить" }) as HTMLButtonElement;
    expect(callbackBtn.disabled).toBe(true); // busyKey === "0:0"
    expect(callbackBtn.getAttribute("aria-busy")).toBe("true");

    const otherBtn = screen.getByRole("button", { name: "Другое" }) as HTMLButtonElement;
    expect(otherBtn.disabled).toBe(true);

    const urlBtn = screen.getByRole("button", { name: /Документация/ }) as HTMLButtonElement;
    expect(urlBtn.disabled).toBe(false);
    await fireEvent.click(urlBtn);

    expect(onpress).toHaveBeenCalledTimes(1);
    expect(onpress).toHaveBeenCalledWith(
      { text: "Документация", kind: "url", data: "https://example.com" },
      "0:1",
    );
  });
});
