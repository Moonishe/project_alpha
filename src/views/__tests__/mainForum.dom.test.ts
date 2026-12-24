import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { settle } from "../../lib/test-setup/chat";
import { localToday } from "../../lib/activityCalendar";
import { clearLookerSlot } from "../../lib/theLooker.svelte";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";
import type { ForumTopic } from "../../lib/forum";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
// Compile the lazy profile during collection, outside the UI interaction timeout.
import "../InfoPanel.svelte";
import { pendingShellActionsQueue, type PeerInfo } from "../../lib/ipc";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

afterEach(() => {
  cleanup();
  // Main reuses slot "42" in these fixtures. Live typing/reaction history
  // is deliberately retained across component mounts, but not across tests.
  clearLookerSlot();
  localStorage.removeItem("project_alpha.drafts");
});

function topic(id: number, title: string): ForumTopic {
  return {
    id, title, iconColor: 0, iconEmojiId: null, topMessageId: 0, lastDate: 0,
    readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false,
    hidden: false, preview: "",
  };
}

const peerId = -1000000000055;

function renderForum(withSecondDialog = false, unread = 0) {
  const dialogs = [makeDialog({ id: peerId, kind: "group", title: "Проект", unread })];
  if (withSecondDialog) dialogs.push(makeDialog({ id: 7, title: "Соседний чат", unread: 1, lastId: 93 }));
  stubCommand("cached_dialogs", dialogs);
  stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
  stubCommand("folders", []);
  stubCommand("accounts_list", []);
  stubCommand("set_active_chat", undefined);
  stubCommand("set_unread", undefined);
  stubCommand("peer_info", {
    id: peerId, kind: "group", title: "Проект", photoId: null, username: null, phone: null,
    about: "", members: null, online: null, birthday: null, commonChats: null, inviteLink: null,
    muted: false, media: [], telegramWarnings: null,
  } satisfies PeerInfo);
  return render(Main, { props: { me, onstate: vi.fn() } });
}

const base = {
  topics: [topic(1, "Общая"), topic(21, "Задачи"), topic(22, "Архив")], deletedIds: [] as number[], next: null,
};

async function openTopics(withSecondDialog = false) {
  stubCommand("forum_topics", base);
  stubCommand("forum_topic_history", { messages: [], nextBeforeId: null });
  const view = renderForum(withSecondDialog);
  await settle();
  await fireEvent.click(view.getByText("Проект"));
  await settle();
  const { onEvent } = callsOf("subscribe")[0].args[0] as { onEvent: MockChannel };
  const changed = (...topicIds: number[]) => onEvent.onmessage?.([
    { account: "42", event: { type: "forumTopicsChanged", peerId, topicIds } },
  ]);
  return { view, onEvent, changed };
}

async function calendarLink(view: ReturnType<typeof renderForum>, topicId: number, fromList = false) {
  stubCommand("chat_activity", [{ date: localToday(), count: 2, messageId: 74, topicId }]);
  if (fromList) {
    render(ContextMenu);
    await fireEvent.contextMenu(view.container.querySelector('[data-dialog-id="' + peerId + '"]')!);
    await fireEvent.click(await view.findByRole("menuitem", { name: "Информация" }));
  } else {
    await fireEvent.click(await view.findByRole("button", { name: "Информация о чате" }));
  }
  await fireEvent.click(await view.findByRole("button", { name: "Активность" }, { timeout: 3000 }));
  return view.findByRole("button", { name: /К сообщению за/ });
}

async function jumpFromCalendar(view: ReturnType<typeof renderForum>, topicId: number) {
  await fireEvent.click(await calendarLink(view, topicId));
  await settle();
}

function receiveGeneral(onEvent: MockChannel, id: number) {
  const message = makeMessage(id, { peerId, topicId: 1, senderId: 9, text: "Новое в общей теме" });
  onEvent.onmessage?.([{ account: "42", event: { type: "message", message, topicId: 1 } }]);
}

it("keeps the visible origin unread until the user explicitly reselects it", async () => {
  const { view, onEvent } = await openTopics();
  stubCommand("forum_topic_mark_read", undefined);
  const pending = deferredInvoke<typeof base>("forum_topics");
  await jumpFromCalendar(view, 77);
  receiveGeneral(onEvent, 91);
  await waitFor(() => expect(view.getByRole("region", { name: "Чат" }).textContent).toContain("Новое в общей теме"));
  expect(callsOf("set_active_chat").at(-1)?.args[0]).toMatchObject({ peerId: null });
  expect(callsOf("forum_topic_mark_read")).toHaveLength(0);
  await fireEvent.click(view.getByRole("button", { name: /Общая/ }));
  await waitFor(() => expect(callsOf("forum_topic_mark_read").at(-1)?.args[0]).toMatchObject({ peerId, topicId: 1, maxId: 91 }));
  pending.resolve({ ...base, topics: [topic(77, "Поздняя тема")] });
  await settle();
  expect(view.queryByText("Поздняя тема")).toBeNull();
  expect(callsOf("mark_read")).toHaveLength(0);
});

it("does not acknowledge the previous topic as the delayed destination mounts", async () => {
  const { view, onEvent } = await openTopics();
  stubCommand("forum_topic_mark_read", undefined);
  const pending = deferredInvoke<typeof base>("forum_topics");
  await jumpFromCalendar(view, 77);
  receiveGeneral(onEvent, 95);
  await waitFor(() => expect(view.getByRole("region", { name: "Чат" }).textContent).toContain("Новое в общей теме"));
  stubCommand("forum_topic_history", { messages: [makeMessage(74, { peerId, topicId: 77 })], nextBeforeId: null });
  pending.resolve({ ...base, topics: [topic(77, "Календарь проекта")] });
  await waitFor(() => expect(callsOf("forum_topic_history").at(-1)?.args[0]).toMatchObject({ topicId: 77 }));
  await settle();
  expect(callsOf("forum_topic_mark_read").some(({ args }) => (args[0] as { topicId: number }).topicId === 1)).toBe(false);
  expect(callsOf("mark_read")).toHaveLength(0);
});

it("lets an explicit all-messages selection cancel the lookup and read the visible feed", async () => {
  const { view, onEvent } = await openTopics();
  const pending = deferredInvoke<typeof base>("forum_topics");
  await jumpFromCalendar(view, 77);
  receiveGeneral(onEvent, 97);
  await settle();
  expect(callsOf("forum_topic_mark_read")).toHaveLength(0);
  expect(callsOf("mark_read")).toHaveLength(0);
  stubCommand("history", { messages: [makeMessage(97, { peerId, topicId: 1 })], nextBeforeId: null });
  stubCommand("mark_read", undefined);
  await fireEvent.click(view.getByRole("button", { name: "Все сообщения" }));
  await waitFor(() => expect(callsOf("mark_read").at(-1)?.args[0]).toMatchObject({ peerId }));
  pending.resolve({ ...base, topics: [topic(77, "Поздняя тема")] });
  await settle();
  expect(view.queryByText("Поздняя тема")).toBeNull();
  expect(callsOf("forum_topic_mark_read")).toHaveLength(0);
  expect(callsOf("messages_around")).toHaveLength(0);
});

it("releases a stalled topic lookup and ignores its late reply", async () => {
  const { view, onEvent } = await openTopics();
  const link = await calendarLink(view, 77);
  const pending = deferredInvoke<typeof base>("forum_topics");
  stubCommand("forum_topic_mark_read", undefined);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await fireEvent.click(link);
  receiveGeneral(onEvent, 92);
  await vi.advanceTimersByTimeAsync(14_999);
  await settle();
  expect(callsOf("forum_topic_mark_read")).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  await settle();
  expect(callsOf("forum_topic_mark_read").at(-1)?.args[0]).toMatchObject({ peerId, topicId: 1, maxId: 92 });
  pending.resolve({ ...base, topics: [topic(77, "Поздняя тема")] });
  await settle();
  expect(view.queryByText("Поздняя тема")).toBeNull();
});

it("drops pending metadata on a switch to a different chat and still reads that chat", async () => {
  const { view } = await openTopics(true);
  const pending = deferredInvoke<typeof base>("forum_topics");
  await jumpFromCalendar(view, 77);
  stubCommand("history", { messages: [makeMessage(93)], nextBeforeId: null });
  stubCommand("mark_read", undefined);
  await fireEvent.click(view.getByRole("button", { name: "К списку чатов" }));
  await fireEvent.click(view.getByText("Соседний чат"));
  await waitFor(() => expect(callsOf("mark_read").at(-1)?.args[0]).toMatchObject({ peerId: 7 }));
  pending.resolve({ ...base, topics: [topic(77, "Поздняя тема")] });
  await settle();
  expect(view.queryByText("Поздняя тема")).toBeNull();
  expect(callsOf("forum_topic_history")).toHaveLength(1);
  expect(callsOf("messages_around")).toHaveLength(0);
});

it.each(["error", "not a forum"])('opens unscoped history only after an explicit "all messages" on discovery %s', async status => {
  stubCommand("forum_topics", () => {
    if (status === "error") throw new Error("offline");
    return null;
  });
  stubCommand("history", { messages: [makeMessage(96, { peerId })], nextBeforeId: null });
  stubCommand("mark_read", undefined);
  const view = renderForum(false, 1);
  await settle();
  await fireEvent.click(await calendarLink(view, 21, true));
  const all = await view.findByRole("button", { name: "Все сообщения" });
  expect(callsOf("history")).toHaveLength(0);
  expect(callsOf("mark_read")).toHaveLength(0);
  await fireEvent.click(all);
  await waitFor(() => expect(callsOf("mark_read").at(-1)?.args[0]).toMatchObject({ peerId }));
  expect(callsOf("messages_around")).toHaveLength(0);
  expect(callsOf("forum_topic_history")).toHaveLength(0);
});

it("preserves the target across a discovery timeout and retry, ignoring the first late reply", async () => {
  const pending = deferredInvoke<typeof base>("forum_topics");
  stubCommand("forum_topics", base);
  stubCommand("forum_topic_history", { messages: [makeMessage(74, { peerId, topicId: 21 })], nextBeforeId: null });
  const view = renderForum();
  await settle();
  const link = await calendarLink(view, 21, true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await fireEvent.click(link);
  await vi.advanceTimersByTimeAsync(15_000);
  await settle();
  expect(callsOf("history")).toHaveLength(0);
  expect(callsOf("forum_topic_history")).toHaveLength(0);
  await fireEvent.click(view.getByRole("button", { name: "Повторить" }));
  await settle(20);
  pending.resolve({ ...base, topics: [topic(1, "Устаревшая общая")] });
  await settle();
  expect(view.queryByText("Устаревшая общая")).toBeNull();
  expect(callsOf("forum_topic_history").map(({ args }) => (args[0] as { topicId: number }).topicId)).toEqual([21]);
  expect(callsOf("history")).toHaveLength(0);
  expect(callsOf("mark_read")).toHaveLength(0);
});

it("opens a calendar hit in a known topic without reloading the forum or unscoped history offline", async () => {
  const { view } = await openTopics();
  stubCommand("forum_topics", () => { throw new Error("offline"); });
  stubCommand("forum_topic_history", (args: unknown[]) => ({
    messages: (args[0] as { aroundId?: number }).aroundId === 74
      ? [makeMessage(74, { peerId, topicId: 21, text: "Задача за день" })] : [],
    nextBeforeId: null,
  }));
  await jumpFromCalendar(view, 21);
  await waitFor(() => expect(callsOf("forum_topic_history").at(-1)?.args[0]).toMatchObject({
    slot: "42", peerId, topicId: 21, aroundId: 74,
  }));
  expect(callsOf("forum_topics")).toHaveLength(1);
  expect(callsOf("history")).toHaveLength(0);
  expect(callsOf("messages_around")).toHaveLength(0);
  expect(await view.findByText("Задача за день")).toBeTruthy();
});

it("discards delayed calendar topic metadata after the user selects another topic", async () => {
  const { view } = await openTopics();
  const pending = deferredInvoke<typeof base>("forum_topics");
  await jumpFromCalendar(view, 77);
  expect(callsOf("forum_topics").at(-1)?.args[0]).toMatchObject({ slot: "42", peerId, topicIds: [77] });
  await fireEvent.click(view.getByRole("button", { name: /Задачи/ }));
  pending.resolve({ ...base, topics: [topic(77, "Устаревшая тема")] });
  await settle();
  expect(view.queryByText("Устаревшая тема")).toBeNull();
  expect(callsOf("forum_topic_history").at(-1)?.args[0]).toMatchObject({ topicId: 21 });
  expect(callsOf("history")).toHaveLength(0);
  expect(callsOf("messages_around")).toHaveLength(0);
});

it("keeps the mounted all-messages pane when a calendar topic is unavailable", async () => {
  const { view } = await openTopics();
  stubCommand("history", { messages: [makeMessage(57, { peerId, text: "Уже открыто" })], nextBeforeId: null });
  await fireEvent.click(view.getByRole("button", { name: "Все сообщения" }));
  const previous = await view.findByText("Уже открыто");
  const historyRequests = callsOf("history").length;
  stubCommand("forum_topics", { ...base, topics: [], deletedIds: [77] });
  await jumpFromCalendar(view, 77);
  expect(callsOf("forum_topics").at(-1)?.args[0]).toMatchObject({ slot: "42", peerId, topicIds: [77] });
  expect(view.getByText("Уже открыто")).toBe(previous);
  expect(callsOf("history")).toHaveLength(historyRequests);
  expect(callsOf("messages_around")).toHaveLength(0);
});

it("keeps both sets of topics when another refresh starts before the first finishes", async () => {
  const { view, changed } = await openTopics();
  const first = deferredInvoke<typeof base>("forum_topics");
  changed(21);
  await waitFor(() => expect(callsOf("forum_topics")).toHaveLength(2));
  stubCommand("forum_topics", { ...base, topics: [topic(22, "Новый архив")] });
  changed(22);
  await new Promise((resolve) => setTimeout(resolve, 430));
  first.resolve({ ...base, topics: [topic(21, "Новые задачи")] });
  await waitFor(() => expect(view.queryByText("Новый архив")).toBeTruthy(), { timeout: 1800 });
  expect(view.queryByText("Новые задачи")).toBeTruthy();
});

it("preserves a new preview and never revives a removed topic from a delayed response", async () => {
  const { view, changed, onEvent } = await openTopics();
  const refresh = deferredInvoke<typeof base>("forum_topics");
  changed(21, 22);
  await waitFor(() => expect(callsOf("forum_topics")).toHaveLength(2));
  onEvent.onmessage?.([
    { account: "42", event: { type: "message", peer: { kind: "group", title: "Проект", photoId: null },
      topicId: 21, message: makeMessage(57, { peerId, text: "Новая задача" }) } },
    { account: "42", event: { type: "deleted", peerId, ids: [22] } },
  ]);
  await settle();
  expect(view.getByRole("button", { name: /Задачи/ }).textContent).toContain("Новая задача");
  expect(view.queryByText("Архив")).toBeNull();
  refresh.resolve({ ...base, topics: [topic(21, "План"), topic(22, "Архив")] });
  await settle();
  expect.soft(view.getByRole("button", { name: /План/ }).textContent).toContain("Новая задача");
  expect.soft(view.queryByText("Архив")).toBeNull();
});

it("preserves updates beyond the first page and respects the server limit of 100 ids", async () => {
  const { changed } = await openTopics();
  const ids = Array.from({ length: 102 }, (_, i) => 300 + i);
  changed();
  changed(...ids);
  await waitFor(() => expect(callsOf("forum_topics").length).toBeGreaterThan(1));
  const batches = () => callsOf("forum_topics").slice(1).map(({ args }) =>
    (args[0] as { topicIds: number[] | null }).topicIds ?? []);
  await waitFor(() => expect(batches().flat()).toHaveLength(ids.length), { timeout: 1400 });
  expect(batches().flat()).toEqual(ids);
  expect(batches().every((batch) => batch.length <= 100)).toBe(true);
});

it("does not let the old account refresh the same forum after A → B → A", async () => {
  const bob = { ...me, name: "Bob", id: 777 };
  const accounts = [me, bob].map((user) => ({ ...user, slot: String(user.id), userId: user.id, unread: 0, online: true }));
  const startup = deferredInvoke("accounts_list");
  const { view, changed } = await openTopics();
  stubCommand("accounts_list", accounts);
  stubCommand("accounts_switch", (args: unknown[]) => ({
    stage: "ready", me: (args[0] as { slot: string }).slot === "42" ? me : bob,
  }));
  startup.resolve(accounts);
  await settle();
  const refresh = deferredInvoke<typeof base>("forum_topics");
  changed(21);
  await waitFor(() => expect(callsOf("forum_topics")).toHaveLength(2));
  await fireEvent.click(view.getByRole("button", { name: "К списку чатов" }));
  for (const name of [bob.name, me.name]) {
    await fireEvent.click(view.getByRole("button", { name: "Меню" }));
    await settle();
    await fireEvent.click(document.querySelector('.account[title="' + name + '"] .account-switch')!);
    await settle();
  }
  expect(callsOf("accounts_switch")).toHaveLength(2);
  await fireEvent.click(view.getByText("Проект"));
  await settle();
  refresh.resolve({ ...base, topics: [topic(21, "Чужое обновление")] });
  await settle();
  expect(view.queryByText("Чужое обновление")).toBeNull();
  expect(view.getByText("Задачи")).toBeTruthy();
});

it("recovers changes that arrive before the first topic list is ready", async () => {
  const first = deferredInvoke<typeof base>("forum_topics");
  const { view, changed } = await openTopics();
  changed(21);
  stubCommand("forum_topics", { ...base, topics: [topic(21, "Обновлённая тема")] });
  first.resolve(base);
  await waitFor(() => expect(view.queryByText("Обновлённая тема")).toBeTruthy(), { timeout: 1500 });
});

it.each(["known", "off page", "after removed account"])("opens the notified topic directly (%s)", async (mode) => {
  const general = topic(1, "Общая");
  const target = topic(77, "Заметки");
  stubCommand("forum_topics", (args: unknown[]) => ({
    topics: (args[0] as { topicIds?: number[] }).topicIds ? [target]
      : mode === "off page" ? [general] : [general, target],
    deletedIds: [], next: null,
  }));
  stubCommand("forum_topic_history", { messages: [], nextBeforeId: null });
  if (mode === "after removed account") {
    pendingShellActionsQueue.push({ kind: "open_peer", slot: "gone", peerId: 55 });
  }
  pendingShellActionsQueue.push({ kind: "open_peer", slot: "42", peerId, topicId: 77 });
  try {
    renderForum();
    await settle(20);
    expect(pendingShellActionsQueue).toHaveLength(0);
    expect(callsOf("forum_topic_history").map(({ args }) => (args[0] as { topicId: number }).topicId)).toEqual([77]);
    expect(callsOf("history").some(({ args }) => (args[0] as { peerId: number }).peerId === 55)).toBe(false);
  } finally {
    pendingShellActionsQueue.length = 0;
  }
});

it("retries a transient accounts error before consuming a shell action", async () => {
  const request = deferredInvoke("accounts_list");
  pendingShellActionsQueue.push({ kind: "open_peer", slot: "gone", peerId: 55 });
  try {
    renderForum();
    await waitFor(() => expect(callsOf("accounts_list")).toHaveLength(1));
    request.reject(new Error("offline"));
    await waitFor(() => expect(callsOf("accounts_list")).toHaveLength(2));
    await settle();
    expect(pendingShellActionsQueue).toHaveLength(0);
    expect(callsOf("history").some(({ args }) => (args[0] as { peerId: number }).peerId === 55)).toBe(false);
  } finally {
    pendingShellActionsQueue.length = 0;
  }
});

it("waits for the notified topic even when a refresh completes first", async () => {
  const first = { topics: [topic(1, "Общая")], deletedIds: [] as number[], next: null };
  let release!: (value: typeof first) => void;
  const delayed = new Promise<typeof first>((resolve) => { release = resolve; });
  stubCommand("forum_topics", (args: unknown[]) =>
    (args[0] as { topicIds?: number[] }).topicIds?.includes(77) ? delayed : first);
  stubCommand("forum_topic_history", { messages: [], nextBeforeId: null });
  pendingShellActionsQueue.push({ kind: "open_peer", slot: "42", peerId, topicId: 77 });
  try {
    renderForum();
    await waitFor(() => expect(callsOf("forum_topics")).toHaveLength(2));
    const { onEvent } = callsOf("subscribe")[0].args[0] as { onEvent: MockChannel };
    onEvent.onmessage?.([{ account: "42", event: { type: "forumTopicsChanged", peerId, topicIds: [1] } }]);
    await waitFor(() => expect(callsOf("forum_topics")).toHaveLength(3));
    await settle();
    expect(callsOf("forum_topic_history")).toHaveLength(0);
    release({ ...first, topics: [topic(77, "Заметки")] });
    await waitFor(() => expect(callsOf("forum_topic_history")[0]?.args[0]).toMatchObject({ topicId: 77 }));
  } finally {
    pendingShellActionsQueue.length = 0;
  }
});

it("updates the delivered topic preview without inserting its outbox message into General", async () => {
  stubCommand("forum_topics", { topics: [topic(1, "Общая"), topic(21, "Задачи")], deletedIds: [], next: null });
  stubCommand("forum_topic_history", { messages: [], nextBeforeId: null });
  const view = renderForum();
  await settle();
  await fireEvent.click(view.getByText("Проект"));
  await settle();
  const { onEvent } = callsOf("subscribe")[0].args[0] as { onEvent: MockChannel };
  onEvent.onmessage?.([{ account: "42", event: { type: "outgoingQueue", peerId, topicId: 21,
    messages: [makeMessage(123, { peerId, outgoing: true, text: "Отправлено в задачу" })] } }]);
  await settle();
  expect(view.getByRole("button", { name: /Задачи/ }).textContent).toContain("Отправлено в задачу");
  expect(view.getByRole("region", { name: "Чат" }).textContent).not.toContain("Отправлено в задачу");
});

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

it("forum message history source retains known message/topic across Main and InfoPanel", async () => {
  const { getLookerHistory, clearLookerSlot } = await import("../../lib/theLooker.svelte");
  const { settings } = await import("../../lib/settings.svelte");
  const InfoPanel = (await import("../InfoPanel.svelte")).default;
  const was = settings.theLookerEnabled;
  settings.theLookerEnabled = true; clearLookerSlot("42");
  try {
    const { onEvent }=await openTopics(true);
    onEvent.onmessage?.([{account:"42",event:{type:"message",peer:{kind:"group",title:"Проект",photoId:null},topicId:21,message:makeMessage(731,{peerId,senderId:7,outgoing:false,topicId:21,text:"Проверка",date:Math.floor(Date.now()/1000)-1})}}]); await settle();
    const row=getLookerHistory("42",7).find(x=>x.action==="message")!;
    expect(row.peerId).toBe(peerId);
    stubCommand("peer_info",{id:7,kind:"user",title:"Сосед",photoId:null,username:null,phone:null,about:"",members:null,online:null,birthday:null,commonChats:null,inviteLink:null,muted:false,media:[],telegramWarnings:null});
    const onopenchat=vi.fn();
    const view=render(InfoPanel,{props:{peerId:7,slot:"42",profile:false,onclose:vi.fn(),onopenchat}});
    await settle(); await fireEvent.click(await view.findByRole("button",{name:/^Подробности активности:/})); await settle();
    await fireEvent.click(await view.findByRole("button",{name:"Открыть источник активности: Проект"}));
    expect(onopenchat).toHaveBeenCalledWith(expect.objectContaining({id:peerId,messageId:731,topicId:21}));
  } finally {clearLookerSlot("42"); settings.theLookerEnabled=was;}
});

it.each(["group", null])("opens a cached activity source outside resident dialog pages (kind %s)", async (peerKind) => {
  const dialogs = [makeDialog({ id: 7, kind: "user", title: "Сосед" })];
  stubCommand("cached_dialogs", dialogs);
  stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
  stubCommand("folders", []);
  stubCommand("accounts_list", []);
  stubCommand("set_active_chat", undefined);
  stubCommand("set_unread", undefined);
  stubCommand("peer_info", (args: unknown[]) => {
    const id = (args[0] as { peerId: number }).peerId;
    return {
      id, kind: id === peerId ? "group" : "user", title: id === peerId ? "Проект" : "Сосед",
      photoId: null, username: null, phone: null, about: "", members: null, online: null,
      birthday: null, commonChats: null, inviteLink: null, muted: false, media: [], telegramWarnings: null,
    } satisfies PeerInfo;
  });
  stubCommand("user_approx_activity", {
    at: Math.floor(Date.now() / 1000) - 5, source: "group", chatTitle: "Проект",
    peerId, peerKind, messageId: 74, topicId: 21,
  });
  stubCommand("forum_topics", base);
  stubCommand("forum_topic_history", (args: unknown[]) => ({
    messages: (args[0] as { aroundId?: number }).aroundId === 74
      ? [makeMessage(74, { peerId, topicId: 21, text: "Сообщение из кеша" })] : [],
    nextBeforeId: null,
  }));
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  await settle();
  render(ContextMenu);
  expect(view.container.querySelector('[data-dialog-id="' + peerId + '"]')).toBeNull();
  await fireEvent.contextMenu(view.container.querySelector('[data-dialog-id="7"]')!);
  await fireEvent.click(await view.findByRole("menuitem", { name: "Информация" }));
  // Wait for the cached message, not unrelated live activity with the same title.
  await fireEvent.click(await view.findByRole("button", { name: /^Подробности активности: Сообщение,/ }));
  await fireEvent.click(await view.findByRole("button", { name: "Открыть источник активности: Проект" }));
  await waitFor(() => expect(callsOf("forum_topic_history").at(-1)?.args[0]).toMatchObject({
    slot: "42", peerId, topicId: 21, aroundId: 74,
  }));
  expect(callsOf("peer_info").filter(({ args }) => (args[0] as { peerId: number }).peerId === peerId)).toHaveLength(peerKind === null ? 1 : 0);
  expect(await view.findByText("Сообщение из кеша")).toBeTruthy();
});
