import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

import { settings } from "../settings.svelte";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";
import { settle } from "../test-setup/chat";
import LocalChannelsModal from "../LocalChannelsModal.svelte";

const channel = {
  peerId: -1000000000123, accessHash: 8, username: "private_publication", title: "Новости района",
  photoId: null, unreadCount: 3, lastMsgId: 234, lastDate: 1700000000, lastText: "Закрытая встреча", addedAt: 1600000000,
  subscriptionId: "local",
  readThroughId: 234,
};
const props = { open: true, accountSlot: "42", onopenchannel: vi.fn(), onclose: vi.fn() };
const originalMask = settings.streamerMode;
beforeEach(() => {
  resetTauriMock();
  props.onopenchannel.mockClear();
  props.onclose.mockClear();
  stubCommand("list_local_channels", [channel]);
});
afterEach(() => { cleanup(); settings.streamerMode = originalMask; });

it("keeps one remove in flight and blocks opening its row until it settles", async () => {
  const request = deferredInvoke("remove_local_channel");
  render(LocalChannelsModal, { props });
  const row = (await screen.findByText(channel.title)).closest("button")!;
  const remove = document.querySelector<HTMLButtonElement>("button.del-btn")!;
  remove.click();
  remove.click();
  row.click();
  await settle();
  expect.soft(callsOf("remove_local_channel")).toHaveLength(1);
  expect.soft(props.onopenchannel).not.toHaveBeenCalled();
  request.reject({ code: "OFFLINE", message: "Disconnected" });
  await waitFor(() => expect(remove.disabled).toBe(false));
  expect(screen.getByRole("alert").textContent).not.toContain("[object Object]");
});

it.each([false, true])("reconciles a delayed removal without publishing an obsolete list (removed=%s)", async (removed) => {
  const legacy = { ...channel, subscriptionId: "" };
  const fresh = { ...channel, subscriptionId: "new", unreadCount: 7 };
  stubCommand("list_local_channels", [legacy]);
  const request = deferredInvoke("remove_local_channel");
  const onchanged = vi.fn();
  const onremoved = vi.fn();
  render(LocalChannelsModal, { props: { ...props, onchanged, onremoved } });
  await screen.findByText(channel.title);
  await fireEvent.click(document.querySelector("button.del-btn")!);
  expect(callsOf("remove_local_channel")[0].args[0]).toEqual({ slot: "42", peerId: channel.peerId, subscriptionId: "" });
  const reload = deferredInvoke("list_local_channels");
  request.resolve(removed);
  await settle();
  expect(onremoved.mock.calls).toEqual(removed ? [[legacy]] : []);
  expect(onchanged).toHaveBeenCalledOnce();
  if (!removed) expect(screen.getByText(channel.title)).toBeTruthy();
  reload.resolve([fresh]);
  await settle();
  expect(onchanged.mock.calls).toEqual([[[legacy]], [[fresh]]]);
  expect(document.querySelector(".unread-badge")?.textContent).toBe("7");
});

it("clears the large-list warning when a chat reduces the shared list to 30 channels", async () => {
  const rows = Array.from({ length: 31 }, (_, i) => ({ ...channel, peerId: channel.peerId - i }));
  stubCommand("list_local_channels", rows);
  const view = render(LocalChannelsModal, { props: { ...props, sharedRows: rows } });
  await screen.findByText(/Всего 31/);
  await view.rerender({ ...props, sharedRows: rows.slice(1) });
  expect(document.querySelectorAll(".row-main")).toHaveLength(30);
  expect(document.querySelector(".warn-badge")).toBeNull();
});

it("announces the initial channel list loading state", async () => {
  const request = deferredInvoke("list_local_channels");
  render(LocalChannelsModal, { props });
  expect((await screen.findByRole("status")).textContent).toContain("Загрузка");
  request.resolve([]);
  await screen.findByText(/Добавьте публичный канал/);
  expect(screen.getByRole("status").textContent?.trim()).toBe("");
});

it("drops a late remove failure and the old typed channel when an account is revisited", async () => {
  const request = deferredInvoke("remove_local_channel");
  const view = render(LocalChannelsModal, { props });
  await screen.findByText(channel.title);
  await fireEvent.input(screen.getByRole("textbox"), { target: { value: "@first_account" } });
  await fireEvent.click(document.querySelector("button.del-btn")!);
  await view.rerender({ ...props, accountSlot: "43" });
  expect.soft(screen.queryByDisplayValue("@first_account")).toBeNull();
  await view.rerender(props);
  await screen.findByText(channel.title);
  request.reject(new Error("stale delete"));
  await settle();
  expect(screen.queryByText(/stale delete/)).toBeNull();
});

it("keeps actions disabled during the conflicting operation and exposes a retry after a list failure", async () => {
  const request = deferredInvoke("list_local_channels");
  render(LocalChannelsModal, { props });
  request.reject({ code: "OFFLINE", message: "Connection lost" });
  await fireEvent.click(await screen.findByRole("button", { name: /Повторить/ }));
  await screen.findByText(channel.title);
  const refresh = deferredInvoke("refresh_local_channels");
  await fireEvent.input(screen.getByRole("textbox"), { target: { value: "@news" } });
  await fireEvent.click(screen.getByRole("button", { name: /Обновить сейчас/ }));
  expect((screen.getByRole("button", { name: /Добавить/ }) as HTMLButtonElement).disabled).toBe(true);
  refresh.resolve({ refreshed: 1, newMessages: 1, floodWaitSec: null });
  await settle();
});

it("masks the input, title and preview without marking the local channel read", async () => {
  const view = render(LocalChannelsModal, { props });
  await screen.findByText(channel.title);
  await fireEvent.input(screen.getByRole("textbox"), { target: { value: "@draft_link" } });
  settings.streamerMode = true;
  await settle();
  expect.soft(view.container.innerHTML).not.toMatch(/Новости района|Закрытая встреча|private_publication|draft_link/);
  expect.soft(screen.queryByRole("textbox")).toBeNull();
  await fireEvent.click(document.querySelector("button.row-main")!);
  expect(callsOf("mark_local_channel_read")).toHaveLength(0);
  expect(props.onopenchannel).toHaveBeenCalledWith(channel.peerId, channel);
  settings.streamerMode = false;
  await settle();
  expect(screen.getByDisplayValue("@draft_link")).toBeTruthy();
});

it("keeps a new draft while refreshing a successful write from a closed panel", async () => {
  const request = deferredInvoke("add_local_channel");
  const view = render(LocalChannelsModal, { props });
  await screen.findByText(channel.title);
  await fireEvent.input(screen.getByRole("textbox"), { target: { value: "@first" } });
  await fireEvent.click(screen.getByRole("button", { name: /Добавить канал/ }));
  expect(callsOf("add_local_channel")[0].args[0]).toEqual({ slot: "42", usernameOrLink: "@first", expectedPeerId: null });
  await view.rerender({ ...props, open: false });
  await view.rerender(props);
  await screen.findByText(channel.title);
  await fireEvent.input(screen.getByRole("textbox"), { target: { value: "@another" } });
  const added = { ...channel, peerId: -1000000012345, title: "Добавленный канал" };
  stubCommand("list_local_channels", [channel, added]);
  request.resolve({ channel: added, softWarning: false });
  await screen.findByText(added.title);
  expect(screen.getByDisplayValue("@another")).toBeTruthy();
});

it("yields Escape to composition and to higher layers", async () => {
  render(LocalChannelsModal, { props });
  const input = screen.getByRole("textbox");
  await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  await fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
  const overlay = document.createElement("div");
  overlay.className = "lock-overlay";
  document.body.appendChild(overlay);
  try { await fireEvent.keyDown(input, { key: "Escape" }); } finally { overlay.remove(); }
  expect.soft(props.onclose).not.toHaveBeenCalled();
  await fireEvent.keyDown(input, { key: "Escape" });
  expect(props.onclose).toHaveBeenCalledOnce();
});
