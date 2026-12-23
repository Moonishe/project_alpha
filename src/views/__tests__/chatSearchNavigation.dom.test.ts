import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import { tick } from "svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));

import { activateAccount } from "../../lib/ipc";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import type { SearchChatPage } from "../../lib/ipc";
import type { ForumTopic } from "../../lib/generated-types";
import Chat from "../Chat.svelte";

const peerId = -1000000000055;
const hit = (id: number) => ({ message: makeMessage(id, { peerId, text: `match ${id}` }), topicId: 21 });
const open = () => fireEvent.keyDown(window, { ctrlKey: true, code: "KeyF" });

function renderChat(onforumresult?: (topicId: number, id: number) => void) {
  activateAccount("1");
  stubCommand("cached_history", []);
  stubCommand("history", [makeMessage(80, { peerId, text: "History" })]);
  return render(Chat, { props: {
    dialog: makeDialog({ id: peerId, kind: "group", title: "Форум" }),
    slot: "1", now: 1_700_000_000, onforumresult,
    onread: vi.fn(), onsent: vi.fn(), oninfo: vi.fn(), onforward: vi.fn(),
    onopenchat: vi.fn(), onjumped: vi.fn(), ondraft: vi.fn(),
  } });
}

it("centers and highlights a loaded result, and reserves double-click on text for selection", async () => {
  const view = renderChat();
  const message = await view.findByText("History");
  const row = message.closest<HTMLElement>(".row")!;
  const target = row.querySelector<HTMLElement>("[data-key]")!;
  target.scrollIntoView = vi.fn();
  stubCommand("search_chat", { messages: [makeMessage(80, { peerId, text: "History" })], nextCursor: null, hasMore: false });
  await open();
  const input = view.getByPlaceholderText("Поиск в чате");
  await fireEvent.input(input, { target: { value: "History" } });
  await waitFor(() => expect(view.container.querySelector(".cs-hit")).toBeTruthy());
  await fireEvent.keyDown(input, { key: "Enter" });
  expect(target.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "center" }));
  expect(target.classList.contains("flash")).toBe(true);
  await fireEvent.click(input);
  expect(view.container.querySelector(".cs-hit")).toBeTruthy();
  await fireEvent.keyDown(input, { key: "Escape" });
  await fireEvent.dblClick(message);
  expect(view.getAllByText("History")).toHaveLength(1);
  await fireEvent.dblClick(row);
  expect(view.getAllByText("History")).toHaveLength(2);
});

it("paginates an ordinary chat with the opaque server cursor and removes overlapping hits", async () => {
  const view = renderChat();
  stubCommand("search_chat", { messages: [makeMessage(51, { peerId, text: "match 51" }), makeMessage(50, { peerId, text: "match 50" })], nextCursor: "s1", hasMore: true });
  await open();
  const input = view.getByPlaceholderText("Поиск в чате");
  await fireEvent.input(input, { target: { value: "match" } });
  await view.findByText("Загрузить ещё");
  expect(view.container.querySelectorAll(".cs-hit")).toHaveLength(3); // two results plus continuation
  stubCommand("search_chat", { messages: [makeMessage(50, { peerId, text: "match 50" }), makeMessage(49, { peerId, text: "match 49" })], nextCursor: null, hasMore: false });
  await fireEvent.click(view.getByText("Загрузить ещё"));
  await waitFor(() => expect(view.container.querySelectorAll(".cs-hit")).toHaveLength(3));
  expect(view.getByText("match 49")).toBeTruthy();
  expect(view.getAllByText("match 50")).toHaveLength(1);
  expect(callsOf("search_chat")[1]?.args[0]).toMatchObject({ peerId, cursor: "s1" });
});

async function search() {
  stubCommand("forum_search", { hits: [hit(50), hit(40)], total: 3, nextBeforeId: 40 });
  const onforumresult = vi.fn();
  const view = renderChat(onforumresult);
  await open();
  const input = view.getByPlaceholderText("Поиск по форуму");
  await fireEvent.input(input, { target: { value: "match" } });
  await view.findByText("Загрузить ещё");
  return { view, input, onforumresult };
}

it("opens the highlighted match first and advances on subsequent Enter presses", async () => {
  const { input, onforumresult } = await search();
  await fireEvent.keyDown(input, { key: "Enter" });
  expect(onforumresult).toHaveBeenLastCalledWith(21, 50);
  await fireEvent.keyDown(input, { key: "Enter" });
  expect(onforumresult).toHaveBeenLastCalledWith(21, 40);
  await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(onforumresult).toHaveBeenLastCalledWith(21, 50);
});

it("reopens results while the search field still has focus and paginates without duplicates", async () => {
  const { view, input } = await search();
  await fireEvent.click(view.getByText("match 40"));
  expect(document.activeElement).toBe(input);
  expect(view.queryByText("Загрузить ещё")).toBeNull();
  await open();
  expect(view.queryByText("Загрузить ещё")).toBeTruthy();
  stubCommand("forum_search", { hits: [hit(40), hit(30), hit(30)], total: 3, nextBeforeId: 40 });
  await fireEvent.click(view.getByText("Загрузить ещё"));
  await waitFor(() => expect(view.container.querySelectorAll(".cs-hit")).toHaveLength(3));
  expect(view.queryByText("Загрузить ещё")).toBeNull();
  expect(view.getByText("match 30")).toBeTruthy();
  expect(callsOf("forum_search")[1]?.args[0]).toMatchObject({ peerId, beforeId: 40 });
});

async function settle() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await tick();
  }
}

it.each([0, 1, 49, 50])("renders %i ordinary chat search results without load-more when hasMore is false", async (count) => {
  vi.useFakeTimers();
  try {
    const view = renderChat();
    const pending = deferredInvoke<SearchChatPage>("search_chat");
    await open();
    const input = view.getByPlaceholderText("Поиск в чате");
    await fireEvent.input(input, { target: { value: "match" } });
    await vi.advanceTimersByTimeAsync(350);
    const messages = Array.from({ length: count }, (_, idx) => makeMessage(count - idx, { peerId, text: `match ${count - idx}` }));
    pending.resolve({ messages, nextCursor: null, hasMore: false });
    await settle();
    expect(view.container.querySelectorAll(".cs-hit")).toHaveLength(count);
    expect(view.queryByText("Загрузить ещё")).toBeNull();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("loads the 51st ordinary chat hit from a second serialized SearchChatPage JSON object", async () => {
  vi.useFakeTimers();
  try {
    const view = renderChat();
    const first = deferredInvoke<SearchChatPage>("search_chat");
    await open();
    const input = view.getByPlaceholderText("Поиск в чате");
    await fireEvent.input(input, { target: { value: "match" } });
    await vi.advanceTimersByTimeAsync(350);
    const firstJson = JSON.stringify({
      messages: Array.from({ length: 50 }, (_, idx) => makeMessage(51 - idx, { peerId, text: `match ${51 - idx}` })),
      nextCursor: "s1",
      hasMore: true,
    } satisfies SearchChatPage);
    first.resolve(JSON.parse(firstJson) as SearchChatPage);
    await settle();
    expect(view.container.querySelectorAll(".cs-hit")).toHaveLength(51);
    expect(view.container.querySelector(".cs-count")?.textContent?.trim()).toBe("1/50+");

    const second = deferredInvoke<SearchChatPage>("search_chat");
    await fireEvent.click(view.getByText("Загрузить ещё"));
    await settle();
    expect(callsOf("search_chat")[1]?.args[0]).toMatchObject({ peerId, cursor: "s1" });
    second.resolve(JSON.parse(JSON.stringify({
      messages: [makeMessage(1, { peerId, text: "match 1" })],
      nextCursor: null,
      hasMore: false,
    } satisfies SearchChatPage)) as SearchChatPage);
    await settle();
    expect(view.container.querySelectorAll(".cs-hit")).toHaveLength(51);
    expect(view.queryByText("Загрузить ещё")).toBeNull();
    expect(view.getByText("match 1")).toBeTruthy();
    expect(view.container.querySelector(".cs-count")?.textContent?.trim()).toBe("1/51");
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("resets the ordinary chat cursor and results when the media filter changes", async () => {
  vi.useFakeTimers();
  try {
    const view = renderChat();
    const first = deferredInvoke<SearchChatPage>("search_chat");
    await open();
    const input = view.getByPlaceholderText("Поиск в чате");
    await fireEvent.input(input, { target: { value: "match" } });
    await vi.advanceTimersByTimeAsync(350);
    first.resolve({ messages: [makeMessage(20, { peerId, text: "old page", kind: "text" })], nextCursor: "s1", hasMore: true });
    await settle();
    expect(view.getByText("old page")).toBeTruthy();

    const restarted = deferredInvoke<SearchChatPage>("search_chat");
    await fireEvent.change(view.getByLabelText("Тип совпадений"), { target: { value: "photo" } });
    await vi.advanceTimersByTimeAsync(350);
    expect(callsOf("search_chat")[1]?.args[0]).toMatchObject({ peerId, cursor: null });
    expect(view.queryByText("old page")).toBeNull();
    restarted.resolve({ messages: [makeMessage(19, { peerId, text: "photo page", kind: "photo" })], nextCursor: null, hasMore: false });
    await settle();
    expect(view.getByText("photo page")).toBeTruthy();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])("starts again after a first-page failure or expired chat cursor (expired=%s)", async expired => {
  vi.useFakeTimers();
  try {
    const view = renderChat();
    const first = deferredInvoke<SearchChatPage>("search_chat");
    await open();
    await fireEvent.input(view.getByPlaceholderText("Поиск в чате"), { target: { value: "match" } });
    await vi.advanceTimersByTimeAsync(350);
    if (expired) {
      first.resolve({ messages: [makeMessage(20, { peerId, text: "old match" })], nextCursor: "s1", hasMore: true });
      await settle();
      const more = deferredInvoke<SearchChatPage>("search_chat");
      await fireEvent.click(view.getByText("Загрузить ещё"));
      more.reject({ code: "SEARCH_CURSOR_INVALID", message: "expired", waitSeconds: null });
    } else {
      first.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    }
    await settle();
    const fresh = deferredInvoke<SearchChatPage>("search_chat");
    await fireEvent.click(view.getByText(expired ? "Начать поиск заново" : "Повторить"));
    await vi.advanceTimersByTimeAsync(350);
    expect(callsOf("search_chat")).toHaveLength(expired ? 3 : 2);
    expect(callsOf("search_chat").at(-1)?.args[0]).toMatchObject({ query: "match", peerId, cursor: null });
    fresh.resolve({ messages: [makeMessage(21, { peerId, text: "fresh match" })], nextCursor: "s2", hasMore: true });
    await settle();
    expect(view.getByText("fresh match")).toBeTruthy();
    expect(view.container.textContent).not.toContain("Нет связи с Telegram");
    expect(view.container.querySelector(".cs-load-error")).toBeNull();
    view.unmount();
    expect(callsOf("release_search_cursor").at(-1)?.args[0]).toMatchObject({ cursor: "s2", query: "match", peerId });
  } finally {
    vi.useRealTimers();
  }
});

it("preserves chat search hits on next-page error and retries the same cursor", async () => {
  vi.useFakeTimers();
  try {
    const view = renderChat();
    const first = deferredInvoke<SearchChatPage>("search_chat");
    await open();
    const input = view.getByPlaceholderText("Поиск в чате");
    await fireEvent.input(input, { target: { value: "match" } });
    await vi.advanceTimersByTimeAsync(350);
    first.resolve({ messages: [makeMessage(20, { peerId, text: "kept match" })], nextCursor: "s1", hasMore: true });
    await settle();

    const failed = deferredInvoke<SearchChatPage>("search_chat");
    await fireEvent.click(view.getByText("Загрузить ещё"));
    await settle();
    failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await settle();

    expect(view.getByText("kept match")).toBeTruthy();
    expect(view.container.querySelector(".cs-load-error")?.textContent).toContain("Нет связи с Telegram");

    const retried = deferredInvoke<SearchChatPage>("search_chat");
    await fireEvent.click(view.getByText("Повторить"));
    await settle();
    expect(callsOf("search_chat")[2]?.args[0]).toMatchObject({ peerId, cursor: "s1" });
    retried.resolve({ messages: [makeMessage(19, { peerId, text: "retried match" })], nextCursor: null, hasMore: false });
    await settle();

    expect(view.getByText("kept match")).toBeTruthy();
    expect(view.getByText("retried match")).toBeTruthy();
    expect(view.container.querySelector(".cs-load-error")).toBeNull();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("ignores stale chat search responses across an A -> B -> A query race", async () => {
  vi.useFakeTimers();
  try {
    const view = renderChat();
    await open();
    const input = view.getByPlaceholderText("Поиск в чате");

    const firstA = deferredInvoke<SearchChatPage>("search_chat");
    await fireEvent.input(input, { target: { value: "alpha" } });
    await vi.advanceTimersByTimeAsync(350);

    const beta = deferredInvoke<SearchChatPage>("search_chat");
    await fireEvent.input(input, { target: { value: "beta" } });
    await vi.advanceTimersByTimeAsync(350);

    const secondA = deferredInvoke<SearchChatPage>("search_chat");
    await fireEvent.input(input, { target: { value: "alpha" } });
    await vi.advanceTimersByTimeAsync(350);

    secondA.resolve({ messages: [makeMessage(2, { peerId, text: "fresh alpha" })], nextCursor: null, hasMore: false });
    await settle();
    beta.resolve({ messages: [makeMessage(3, { peerId, text: "stale beta" })], nextCursor: "beta-cursor", hasMore: true });
    firstA.resolve({ messages: [makeMessage(1, { peerId, text: "stale alpha" })], nextCursor: "stale", hasMore: true });
    await settle();

    expect(view.getByText("fresh alpha")).toBeTruthy();
    expect(view.queryByText("stale beta")).toBeNull();
    expect(view.queryByText("stale alpha")).toBeNull();
    expect(view.queryByText("Загрузить ещё")).toBeNull();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("scopes forum topic search to topicId and resets cursor when switching to all topics", async () => {
  vi.useFakeTimers();
  try {
    activateAccount("1");
    stubCommand("cached_history", []);
    stubCommand("history", []);
    const topic: ForumTopic = {
      id: 21, title: "Topic 21", iconColor: 0, iconEmojiId: null, topMessageId: 100,
      lastDate: 1_700_000_000, readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0,
      pinned: false, closed: false, hidden: false, preview: "",
    };
    const onforumresult = vi.fn();
    const view = render(Chat, { props: {
      dialog: makeDialog({ id: peerId, kind: "group", title: "Форум" }),
      forumTopic: topic,
      slot: "1", now: 1_700_000_000, onforumresult,
      onread: vi.fn(), onsent: vi.fn(), oninfo: vi.fn(), onforward: vi.fn(),
      onopenchat: vi.fn(), onjumped: vi.fn(), ondraft: vi.fn(),
    } });
    const topicPage = deferredInvoke<{ hits: ReturnType<typeof hit>[]; total: number; nextBeforeId: number | null }>("forum_search");
    await open();
    const input = view.getByPlaceholderText("Поиск в теме");
    await fireEvent.input(input, { target: { value: "match" } });
    await vi.advanceTimersByTimeAsync(350);
    expect(callsOf("forum_search")[0]?.args[0]).toMatchObject({ peerId, topicId: 21, beforeId: null });
    topicPage.resolve({ hits: [hit(50)], total: 2, nextBeforeId: 50 });
    await settle();
    expect(view.getByText("match 50")).toBeTruthy();

    const allTopicsPage = deferredInvoke<{ hits: ReturnType<typeof hit>[]; total: number; nextBeforeId: number | null }>("forum_search");
    await fireEvent.click(view.getByText("По всему форуму"));
    await vi.advanceTimersByTimeAsync(350);
    expect(callsOf("forum_search")[1]?.args[0]).toMatchObject({ peerId, topicId: null, beforeId: null });
    allTopicsPage.resolve({ hits: [hit(99)], total: 1, nextBeforeId: null });
    await settle();
    expect(view.getByText("match 99")).toBeTruthy();
    expect(view.queryByText("match 50")).toBeNull();
    expect(view.queryByText("Загрузить ещё")).toBeNull();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});
