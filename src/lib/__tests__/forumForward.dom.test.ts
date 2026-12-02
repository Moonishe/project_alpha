import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

import { activateAccount, api } from "../ipc";
import ForwardPicker from "../ForwardPicker.svelte";
import { makeDialog } from "../test-setup/fixtures";
import { callsOf, stubCommand } from "../test-setup/tauri";

it("waits for a forum destination topic before sending the forward to that topic", async () => {
  activateAccount("42");
  const peerId = -1000000000055;
  const target = makeDialog({ id: peerId, kind: "group", title: "Проект" });
  const general = { id: 1, title: "Общая", iconColor: 0, iconEmojiId: null, closed: false, hidden: false, unread: 0, pinned: false, preview: "" };
  stubCommand("forum_topics", { topics: [general, { ...general, id: 21, title: "Задачи" }, { ...general, id: 30, title: "Старое", closed: true }], deletedIds: [], next: null });
  stubCommand("forward_messages", { rows: [], skipped: 0 });
  const view = render(ForwardPicker, {
    props: { dialogs: [target], activeSlot: "42", onclose: vi.fn(), onpick: (dialog, dropAuthor, slot, topicId) => {
      void api.forwardMessages(7, [91, 94], dialog.id, dropAuthor, slot ?? "42", topicId);
    } },
  });

  await fireEvent.click(view.getByRole("button", { name: /Проект/ }));
  const tasks = await view.findByRole("button", { name: /Задачи/ });
  expect(callsOf("forward_messages")).toHaveLength(0);
  expect((view.getByRole("button", { name: /Старое/ }) as HTMLButtonElement).disabled).toBe(true);
  await fireEvent.click(tasks);
  await waitFor(() => expect(callsOf("forward_messages")[0]?.args[0]).toMatchObject({ slot: "42", fromPeerId: 7, ids: [91, 94], toPeerId: peerId, topicId: 21 }));
});
