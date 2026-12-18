import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

import { activateAccount, api } from "../ipc";
import ForwardPicker from "../ForwardPicker.svelte";
import { makeDialog } from "../test-setup/fixtures";
import { tick } from "svelte";
import { settings } from "../settings.svelte";
import { callsOf, deferredInvoke, stubCommand } from "../test-setup/tauri";


const accounts = [42, 43].map((id) => ({
  slot: String(id), userId: id, name: "Личный профиль " + id, username: null, phone: null, photoId: null, unread: 0, online: true,
}));

it("stops an implicit forward when a delayed forum lookup crosses a mask change", async () => {
  activateAccount("42");
  const pending = deferredInvoke("forum_topics");
  const target = makeDialog({ id: -1000000000055, kind: "group", title: "Выпускники" });
  const onpick = vi.fn();
  const view = render(ForwardPicker, { props: { dialogs: [target], accounts, activeSlot: "42", onclose: vi.fn(), onpick } });
  const query = view.getByRole("searchbox");
  await fireEvent.input(query, { target: { value: "выпуск" } });
  await fireEvent.click(view.getByRole("button", { name: /Выпускники/ }));
  const previous = settings.streamerMode;
  try {
    settings.streamerMode = true;
    await tick();
    expect.soft(view.container.innerHTML).not.toMatch(/Выпускники|Личный профиль|выпуск/);
    expect.soft(view.container.querySelector("input")).toBeNull();
    settings.streamerMode = false;
    await tick();
    pending.resolve(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect.soft(onpick).not.toHaveBeenCalled();
    expect(view.getByDisplayValue("выпуск")).toBeTruthy();
  } finally { settings.streamerMode = previous; }
});

it("exposes a retry on foreign account errors and resets account-scoped search with the source", async () => {
  activateAccount("42");
  const pending = deferredInvoke("cached_dialogs");
  const props = { dialogs: [], accounts, activeSlot: "42", onclose: vi.fn(), onpick: vi.fn() };
  const view = render(ForwardPicker, { props });
  await fireEvent.click(view.getByText("Личный профиль 43"));
  await fireEvent.input(view.getByRole("searchbox"), { target: { value: "Приватный текст" } });
  pending.reject({ code: "OFFLINE", message: "Offline" });
  const error = await view.findByRole("alert");
  expect(error.textContent).not.toMatch(/object Object/);
  stubCommand("cached_dialogs", [makeDialog({ title: "Приватный текст найден" })]);
  await fireEvent.click(view.getByText("Повторить"));
  await view.findByText("Приватный текст найден");
  activateAccount("43");
  await view.rerender({ ...props, activeSlot: "43" });
  expect(view.queryByDisplayValue("Приватный текст")).toBeNull();
});

it("offers another batch after 100 dialogs and normalizes Russian spelling in the picker", async () => {
  const dialogs = Array.from({ length: 101 }, (_, i) => makeDialog({ id: i + 1, title: i === 100 ? "Ёлка в Томске" : "Лента " + i }));
  const view = render(ForwardPicker, { props: { dialogs, activeSlot: "42", onclose: vi.fn(), onpick: vi.fn() } });
  await fireEvent.click(view.getByRole("button", { name: /Показать ещё/ }));
  await view.findByText("Ёлка в Томске");
  await fireEvent.input(view.getByRole("searchbox"), { target: { value: "елка   в Томске" } });
  expect(view.getByText("Ёлка в Томске")).toBeTruthy();
});

it("leaves Escape to the IME during composition and closes afterwards", async () => {
  const onclose = vi.fn();
  const view = render(ForwardPicker, { props: { dialogs: [], activeSlot: "42", onclose, onpick: vi.fn() } });
  const input = view.container.querySelector("input[type=search]")!;
  await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  await fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
  expect(onclose).not.toHaveBeenCalled();
  await fireEvent.keyDown(input, { key: "Escape" });
  expect(onclose).toHaveBeenCalledTimes(1);
});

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
