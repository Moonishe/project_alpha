import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

import { activateAccount } from "../ipc";
import SignedGiftModal from "../SignedGiftModal.svelte";
import { callsOf, stubCommand } from "../test-setup/tauri";

it("only requests a price until the buyer explicitly confirms the displayed Stars amount", async () => {
  const slot = "signed-gift-test";
  const recipientId = 123;
  const giftLink = "https://t.me/nft/ExampleGift-25";
  const comment = "Поздравляю!";
  const close = vi.fn();
  activateAccount(slot);
  stubCommand("quote_signed_gift", () => ({ token: "token", slug: "ExampleGift-25", stars: "750", expiresInSeconds: 30 }));
  stubCommand("confirm_signed_gift", () => undefined);

  const view = render(SignedGiftModal, { slot, recipientId, recipientName: "Ира", onclose: close });
  await fireEvent.input(view.getByLabelText("Ссылка на подарок"), { target: { value: giftLink } });
  await fireEvent.input(view.getByLabelText("Комментарий к подарку"), { target: { value: comment } });
  await fireEvent.click(view.getByRole("button", { name: "Узнать цену" }));
  const confirmation = await view.findByRole("button", { name: "Подтвердить оплату 750 ★" });
  expect(callsOf("quote_signed_gift")[0].args[0]).toEqual({ slot, recipientId, giftLink, comment });
  expect(callsOf("confirm_signed_gift")).toHaveLength(0);

  await fireEvent.click(confirmation);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(callsOf("confirm_signed_gift")[0].args[0]).toEqual({ slot, token: "token" });
});
