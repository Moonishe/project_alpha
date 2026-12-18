import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));

import { activateAccount } from "../../lib/ipc";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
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
  stubCommand("search_chat", [makeMessage(80, { peerId, text: "History" })]);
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
