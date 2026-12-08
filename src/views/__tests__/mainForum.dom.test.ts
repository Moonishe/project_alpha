import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { settle } from "../../lib/test-setup/chat";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";
import type { ForumTopic } from "../../lib/forum";
import Main from "../Main.svelte";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

function topic(id: number, title: string): ForumTopic {
  return {
    id, title, iconColor: 0, iconEmojiId: null, topMessageId: 0, lastDate: 0,
    readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false,
    hidden: false, preview: "",
  };
}

const peerId = -1000000000055;

function renderForum() {
  const dialogs = [makeDialog({ id: peerId, kind: "group", title: "Проект" })];
  stubCommand("cached_dialogs", dialogs);
  stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
  stubCommand("folders", []);
  stubCommand("accounts_list", []);
  stubCommand("set_active_chat", undefined);
  stubCommand("set_unread", undefined);
  return render(Main, { props: { me, onstate: vi.fn() } });
}

it("keeps the General topic, another topic, and the whole group's drafts separate", async () => {
  localStorage.removeItem("project_alpha.drafts");
  stubCommand("forum_topics", { topics: [topic(1, "Общая"), topic(21, "Задачи")], deletedIds: [], next: null });
  stubCommand("forum_topic_history", { messages: [makeMessage(52, { peerId })], nextBeforeId: null });

  const view = renderForum();
  await settle();
  await fireEvent.click(view.getByText("Проект"));
  await settle();
  const { onEvent } = callsOf("subscribe")[0].args[0] as { onEvent: MockChannel };
  const peer = { kind: "group", title: "Проект", photoId: null };
  onEvent.onmessage?.([
    { account: "42", event: { type: "message", peer, topicId: 21, message: makeMessage(53, { peerId, text: "Соседняя тема" }) } },
    { account: "99", event: { type: "message", peer, topicId: 1, message: makeMessage(54, { peerId, text: "Другой аккаунт" }) } },
    { account: "42", event: { type: "message", peer, message: makeMessage(55, { peerId, text: "В общей теме" }) } },
    { account: "42", event: { type: "typing", peerId, userId: 7, topicId: 21, action: "voice" } },
    { account: "42", event: { type: "typing", peerId, userId: 8, topicId: 1, action: "typing" } },
  ]);
  await settle();
  const chat = view.getByRole("region", { name: "Чат" });
  expect(chat.textContent).toContain("В общей теме");
  expect(chat.textContent).toContain("печатает");
  expect(chat.textContent).not.toContain("Соседняя тема");
  expect(chat.textContent).not.toContain("Другой аккаунт");
  expect(chat.textContent).not.toContain("записывает");

  const composer = () => view.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;
  await fireEvent.input(composer(), { target: { value: "Общий черновик" } });
  await fireEvent.click(view.getByRole("button", { name: /Задачи/ }));
  await settle();
  expect(composer().value).toBe("");
  await fireEvent.input(composer(), { target: { value: "Черновик задачи" } });
  await fireEvent.click(view.getByRole("button", { name: /Общая/ }));
  await settle();
  expect(composer().value).toBe("Общий черновик");
  await fireEvent.click(view.getByRole("button", { name: "Все сообщения" }));
  await settle();
  expect(composer().value).toBe("");
  expect(callsOf("forum_topic_history").map(({ args }) => (args[0] as { topicId: number }).topicId)).toEqual([1, 21, 1]);
  expect(callsOf("history").some(({ args }) => (args[0] as { peerId: number }).peerId === peerId)).toBe(true);
});

it("searches General by default, ignores an older search, and opens an unloaded result topic", async () => {
  const destination = topic(77, "Заметки");
  const match = makeMessage(81, { peerId, text: "Проектный чертёж" });
  stubCommand("forum_topics", (args: unknown[]) => ({
    topics: (args[0] as { topicIds?: number[] }).topicIds ? [destination] : [topic(1, "Общая")],
    deletedIds: [], next: null,
  }));
  stubCommand("forum_topic_history", (args: unknown[]) => ({
    messages: (args[0] as { topicId: number }).topicId === 77 ? [match] : [makeMessage(52, { peerId })],
    nextBeforeId: null,
  }));
  const pending = deferredInvoke<{ hits: { message: ReturnType<typeof makeMessage>; topicId: number }[]; total: number; nextBeforeId: number | null }>("forum_search");
  const view = renderForum();
  await settle();
  await fireEvent.click(view.getByText("Проект"));
  await settle();
  await fireEvent.click(view.getByRole("button", { name: "Поиск в теме" }));
  await fireEvent.input(view.getByRole("searchbox", { name: "Поиск в теме" }), { target: { value: "чертёж" } });
  await waitFor(() => expect(callsOf("forum_search")[0]?.args[0]).toMatchObject({ slot: "42", peerId, topicId: 1, query: "чертёж", beforeId: null }));

  stubCommand("forum_search", { hits: [{ message: match, topicId: 77 }], total: 1, nextBeforeId: null });
  await fireEvent.click(view.getByRole("button", { name: "По всему форуму" }));
  const hit = await view.findByRole("button", { name: /Проектный чертёж/ });
  expect(callsOf("forum_search").at(-1)?.args[0]).toMatchObject({ topicId: null, beforeId: null });
  pending.resolve({ hits: [{ message: makeMessage(62, { peerId, text: "Устаревший результат" }), topicId: 1 }], total: 1, nextBeforeId: null });
  await settle();
  expect(view.queryByText("Устаревший результат")).toBeNull();
  await fireEvent.click(hit);
  await waitFor(() => expect(callsOf("forum_topic_history").at(-1)?.args[0]).toMatchObject({ slot: "42", peerId, topicId: 77 }));
  expect(view.queryByRole("button", { name: /Заметки/ })?.getAttribute("aria-current")).toBe("true");
  expect(callsOf("history")).toHaveLength(0);
});

it("keeps a manually selected topic when a previous result's topic arrives late", async () => {
  const firstTopics = { topics: [topic(1, "Общая"), topic(21, "Задачи")], deletedIds: [], next: null };
  stubCommand("forum_topics", firstTopics);
  stubCommand("forum_topic_history", { messages: [], nextBeforeId: null });
  stubCommand("forum_search", { hits: [{ message: makeMessage(81, { peerId, text: "Чертёж из заметок" }), topicId: 77 }], total: 1, nextBeforeId: null });

  const view = renderForum();
  await settle();
  await fireEvent.click(view.getByText("Проект"));
  await settle();
  await fireEvent.click(view.getByRole("button", { name: "Поиск в теме" }));
  await fireEvent.click(view.getByRole("button", { name: "По всему форуму" }));
  await fireEvent.input(view.getByRole("searchbox", { name: "Поиск по форуму" }), { target: { value: "чертёж" } });
  const pending = deferredInvoke<typeof firstTopics>("forum_topics");
  await fireEvent.click(await view.findByRole("button", { name: /Чертёж из заметок/ }));
  expect(callsOf("forum_topics").at(-1)?.args[0]).toMatchObject({ topicIds: [77] });
  await fireEvent.click(view.getByRole("button", { name: "Задачи" }));
  await settle();
  pending.resolve({ topics: [topic(77, "Заметки")], deletedIds: [], next: null });
  await settle();
  expect(view.getByRole("button", { name: "Задачи" }).getAttribute("aria-current")).toBe("true");
  expect(callsOf("forum_topic_history").at(-1)?.args[0]).toMatchObject({ topicId: 21 });
  expect(view.queryByRole("button", { name: "Заметки" })).toBeNull();
});
