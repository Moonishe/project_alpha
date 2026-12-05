import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));

import { activateAccount } from "../../lib/ipc";
import type { ForumTopic } from "../../lib/forum";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import Chat from "../Chat.svelte";

it("keeps topic history, read receipts, sending and saved drafts in the selected topic", async () => {
  activateAccount("1");
  const peerId = -1000000000055;
  const topic: ForumTopic = {
    id: 21, title: "Планы", iconColor: 0, iconEmojiId: null, topMessageId: 50, lastDate: 0,
    readInboxMaxId: 20, readOutboxMaxId: 0, unread: 1, pinned: false, closed: false,
    hidden: false, preview: "",
  };
  stubCommand("cached_history", []);
  stubCommand("forum_topic_history", { messages: [makeMessage(50, { peerId, text: "Topic history" })], nextBeforeId: null });
  stubCommand("forum_topic_mark_read", undefined);
  stubCommand("submit_outgoing", { queued: false, messages: [makeMessage(51, { peerId, text: "New topic message", outgoing: true })] });
  const ondraft = vi.fn();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    const view = render(Chat, {
      props: {
        dialog: makeDialog({ id: peerId, kind: "group", title: "Форум", unread: 15 }),
        slot: "1", now: 1_700_000_000, forumTopic: topic,
        onread: vi.fn(), onsent: vi.fn(), oninfo: vi.fn(), onforward: vi.fn(),
        onopenchat: vi.fn(), onjumped: vi.fn(), ondraft,
      },
    });
    await view.findByText("Topic history");
    await waitFor(() => expect(callsOf("forum_topic_mark_read")[0]?.args[0]).toMatchObject({ slot: "1", peerId, topicId: 21, maxId: 50 }));
    expect(callsOf("history")).toHaveLength(0);
    expect(callsOf("cached_history")[0]?.args[0]).toMatchObject({ slot: "1", peerId, beforeId: null, topicId: 21 });
    expect(callsOf("mark_read")).toHaveLength(0);
    expect((view.getByRole("button", { name: "Прикрепить файл" }) as HTMLButtonElement).disabled).toBe(false);

    await fireEvent.input(view.getByPlaceholderText("Сообщение"), { target: { value: "New topic message" } });
    await waitFor(() => expect(callsOf("set_typing")[0]?.args[0]).toMatchObject({ slot: "1", peerId, topicId: 21 }));
    await fireEvent.click(view.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(callsOf("submit_outgoing")[0]?.args[0]).toMatchObject({
      slot: "1", peerId, topicId: 21, submission: { body: "New topic message" },
    }));
    await fireEvent.input(view.getByPlaceholderText("Сообщение"), { target: { value: "Topic draft" } });
    view.unmount();
    expect(ondraft).toHaveBeenLastCalledWith("Topic draft", expect.objectContaining({ slot: "1", peerId, topicId: 21 }));
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});
