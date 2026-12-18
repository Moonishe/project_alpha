import { expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { clickSend, mountChat, settle, typeDraft } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredOutgoing, stubCommand } from "../../lib/test-setup/tauri";
import { outboxApi } from "../../lib/outbox";
import { activateAccount, type ChatUiEvent } from "../../lib/ipc";

it("refreshes the queue once per batch and keeps reordered deliveries unique", async () => {
  const view = mountChat({ cached: [makeMessage(1)] });
  await settle();
  const component = view.component as typeof view.component & { receiveBatch(events: ChatUiEvent[]): void };
  const initial = callsOf("outgoing_queue").length;
  component.receiveBatch([2, 4, 3, 4, 5, 3].map((id) => ({
    type: "outgoingQueue", peerId: 7, topicId: null, messages: [makeMessage(id, { outgoing: true })],
  })));
  await settle();
  expect(callsOf("outgoing_queue")).toHaveLength(initial + 1);
  expect(view.handlers.onsent).toHaveBeenCalledTimes(4);
  expect(Array.from(view.target.querySelectorAll<HTMLElement>(".message[data-key]"), (node) => Number(node.dataset.key)))
    .toEqual([1, 2, 3, 4, 5]);
});

it.each(["event first", "receipt first", "remount"])("renders outbox acknowledgement exactly once (%s)", async (order) => {
  const send = deferredOutgoing();
  const sent = makeMessage(330, { peerId: 7, text: "delivery confirmed", outgoing: true });
  let view = mountChat();
  await settle();
  typeDraft(sent.text);
  clickSend();
  await settle();
  if (order === "remount") {
    view.unmount();
    view = mountChat();
    await settle();
  }
  const ack = () => view.component.receive({ type: "outgoingQueue", peerId: 7, topicId: null, messages: [sent] });
  if (order === "receipt first") send.resolve(sent);
  else ack();
  await settle();
  if (order === "receipt first") ack();
  else send.resolve(sent);
  await settle();
  expect(view.handlers.onsent).toHaveBeenCalledTimes(1);
  expect(view.target.querySelectorAll('.message[data-key="330"]')).toHaveLength(1);
});

it.each(["edit", "delete"])("applies live %s before an older direct outbox receipt", async (mode) => {
  const send = deferredOutgoing();
  const original = makeMessage(340, { peerId: 7, text: "old text", outgoing: true });
  const view = mountChat();
  await settle();
  typeDraft(original.text);
  clickSend();
  await settle();
  view.component.receive(mode === "edit"
    ? { type: "edited", message: { ...original, edited: true, text: "updated text" } }
    : { type: "deleted", peerId: null, ids: [340] });
  send.resolve(original);
  await settle();
  view.component.receive({ type: "outgoingQueue", peerId: 7, topicId: null, messages: [original] });
  await settle();
  const bubble = view.target.querySelector('.message[data-key="340"]');
  if (mode === "edit") {
    expect(view.handlers.onsent).toHaveBeenCalledWith(expect.objectContaining({ text: "updated text" }));
    expect(view.handlers.onsent).toHaveBeenCalledTimes(1);
    expect(bubble?.textContent).toContain("updated text");
  } else {
    expect(bubble).toBeNull();
    expect(view.handlers.onsent).not.toHaveBeenCalled();
  }
});

it("keeps cancellation available but hides retry during an interrupted purge", async () => {
  stubCommand("outgoing_queue", () => [{ id: 18, label: "held", sending: false, error: "PEER_PURGE_INTERRUPTED" }]);
  const view = mountChat();
  await settle();
  const queue = within(within(view.target).getByRole("region", { name: "Очередь отправки" }));
  await fireEvent.click(queue.getByText("В очереди: 1"));
  expect(queue.getByText("Отправка остановлена из-за очистки чата.")).toBeTruthy();
  expect(queue.queryByRole("button", { name: "Повторить" })).toBeNull();
  expect(queue.getByRole("button", { name: "Отменить отправку" })).toBeTruthy();
});

it("restores a queued message when the chat remounts and can cancel it", async () => {
  const queued = { id: 77, label: "Сохрани меня", error: null, sending: false };
  let queue: typeof queued[] = [];
  stubCommand("outgoing_queue", () => queue);
  stubCommand("submit_outgoing", () => {
    queue = [queued];
    return { queued: true, messages: [] };
  });
  stubCommand("change_outgoing", () => { queue = []; });

  const initial = mountChat({ slot: "outbox-111" });
  await settle();
  typeDraft(queued.label);
  clickSend();
  await settle();
  expect(callsOf("submit_outgoing")[0]?.args[0]).toEqual({
    slot: "outbox-111", peerId: 7, topicId: null, replyTo: null,
    submission: { kind: "text", body: queued.label, silent: false },
  });
  expect(initial.handlers.onsent).not.toHaveBeenCalled();
  initial.unmount();

  const restarted = mountChat({ slot: "outbox-111" });
  await settle();
  const status = within(restarted.target).getByRole("region", { name: "Очередь отправки" });
  const view = within(status);
  const disclosure = status.querySelector("details");
  expect(disclosure?.open).toBe(false);
  await fireEvent.click(view.getByText("В очереди: 1"));
  expect(disclosure?.open).toBe(true);
  expect(view.getByText(queued.label)).toBeTruthy();
  expect(view.getByText("Ожидает отправки")).toBeTruthy();
  await fireEvent.click(view.getByRole("button", { name: "Отменить отправку" }));
  await settle();
  expect(callsOf("change_outgoing")[0]?.args[0]).toEqual({ slot: "outbox-111", id: 77, cancel: true });
  expect(within(restarted.target).queryByText(queued.label)).toBeNull();
});

it("stages every group before submitting the selected files as one durable request", async () => {
  activateAccount("111");
  stubCommand("submit_outgoing", () => {
    expect(callsOf("stage_file")).toHaveLength(2);
    return { queued: true, messages: [] };
  });
  const image = new File(["photo"], "image.jpg");
  const document = new File(["document"], "note.txt");
  await outboxApi.files({ slot: "111", peerId: 7, topicId: null }, 4, [
    [{ file: image, token: "photo", asPhoto: true, video: "" }],
    [{ file: document, token: "file", asPhoto: false, video: "" }],
  ], "Caption");
  expect(callsOf("submit_outgoing")).toHaveLength(1);
  expect(callsOf("submit_outgoing")[0].args[0]).toMatchObject({
    slot: "111", replyTo: 4, stagingGeneration: "0", submission: { kind: "fileGroups", groups: [
      { caption: "Caption", files: [{ name: "image.jpg", token: "photo" }] },
      { caption: "", files: [{ name: "note.txt", token: "file" }] },
    ] },
  });
});
