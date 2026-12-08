import { expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { clickSend, mountChat, settle, typeDraft } from "../../lib/test-setup/chat";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import { outboxApi } from "../../lib/outbox";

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
