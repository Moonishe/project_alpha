import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import Login from "../Login.svelte";
import { api } from "../../lib/ipc";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Login confirmation-code recovery (R26-1)", () => {
  it("exposes resend action and expandable help on needCode step and respects Telegram wait errors", async () => {
    const requestCodeSpy = vi
      .spyOn(api, "requestCode")
      .mockResolvedValueOnce({ stage: "needCode", phone: "+79001112233" })
      .mockRejectedValueOnce({ code: "FLOOD_WAIT_60", message: "Подождите 60 с перед повторным запросом" });
    const onstate = vi.fn();

    render(Login, {
      props: {
        state: { stage: "needCode", phone: "+79001112233" },
        onstate,
      },
    });

    // Discoverable help disclosure explains Telegram delivery & retry options.
    const helpToggle = screen.getByRole("button", { name: "Не пришёл код?" });
    expect(helpToggle.getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(helpToggle);
    expect(helpToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/служебный чат «Telegram»/)).toBeTruthy();

    // Resend calls api.requestCode for the current phone and announces success.
    const resendBtn = screen.getByRole("button", { name: "Отправить код повторно" });
    await fireEvent.click(resendBtn);
    await waitFor(() => expect(requestCodeSpy).toHaveBeenCalledWith("+79001112233"));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("+79001112233"));

    // Respects Telegram flood-wait error on subsequent resend.
    await fireEvent.click(resendBtn);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("60"));
  });
});
