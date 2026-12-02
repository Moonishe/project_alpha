import { fireEvent, within } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { messageElement, mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";

it("keeps the original message and document IDs for embedded actions", async () => {
  const peerId = 454;
  const messageId = 19;
  const documentId = "9223372036854775807";
  const message = makeMessage(messageId, {
    peerId,
    text: "",
    richContent: {
      rtl: false,
      blocks: [
        { kind: "buttons", buttons: [{ text: "Открыть анкету", kind: "callback", data: "AQ==" }] },
        { kind: "document", document: { id: documentId, name: "Отчёт.csv", size: 512, caption: [] } },
      ],
    },
  });
  stubCommand("bot_callback_answer", () => ({ message: "Готово", alert: false, url: null }));
  stubCommand("save_rich_document", () => "C:/Downloads/Отчёт.csv");
  mountChat({ slot: "chat-rich-test", dialog: { id: peerId }, cached: [message] });
  await settle();

  const view = within(messageElement(messageId));
  expect(view.queryByText("Сообщение без текста")).toBeNull();
  await fireEvent.click(view.getByRole("button", { name: "Открыть анкету" }));
  await fireEvent.click(view.getByRole("button", { name: /Отчёт\.csv/ }));
  await settle();

  expect(callsOf("bot_callback_answer").map(({ args }) => args[0])).toEqual([
    { slot: "chat-rich-test", peerId, messageId, data: "AQ==" },
  ]);
  expect(callsOf("save_rich_document").map(({ args }) => args[0])).toEqual([
    { slot: "chat-rich-test", peerId, messageId, documentId },
  ]);
});

it("loads the rest of a partial rich message in the originating account and chat", async () => {
  const peerId = 454;
  const messageId = 21;
  stubCommand("load_rich_message", () => ({
    rtl: false,
    blocks: [{ kind: "text", style: "paragraph", content: [{ kind: "text", text: "Полный текст", entities: [] }] }],
  }));
  mountChat({
    slot: "chat-rich-partial",
    dialog: { id: peerId },
    cached: [makeMessage(messageId, { peerId, text: "", richContent: { rtl: false, partial: true, blocks: [] } })],
  });
  await settle();
  const view = within(messageElement(messageId));
  expect(callsOf("load_rich_message")).toHaveLength(0);
  await fireEvent.click(view.getByRole("button", { name: "Показать полностью" }));
  await settle();
  expect(view.getByText("Полный текст")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Показать полностью" })).toBeNull();
  expect(callsOf("load_rich_message").map(({ args }) => args[0])).toEqual([
    { slot: "chat-rich-partial", peerId, messageId },
  ]);
});
