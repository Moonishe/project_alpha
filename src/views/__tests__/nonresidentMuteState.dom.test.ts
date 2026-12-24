import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { type Dialog } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

const initialWidth = window.innerWidth;
async function resize(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
  await settle();
}
function peer(kind: Dialog["kind"] = "user") {
  return { id: 7, kind, title: "Alice", photoId: null, username: "alice", phone: null, about: "", members: null,
    online: null, birthday: null, commonChats: null, inviteLink: null, muted: false, media: [], telegramWarnings: null };
}
beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  cleanup(); vi.useRealTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: initialWidth });
});


it.each([false, true])("nonresident profile's muted state survives Write, real live event=%s", async event => {
  await resize(1440);
  const dialogs = [makeDialog({ id: -7, title: "Group", kind: "group" })];
  stubCommand("cached_dialogs", dialogs);
  stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
  stubCommand("cached_history", [makeMessage(1, { peerId: -7, outgoing: false, senderId: 55, senderName: "Sender" })]);
  stubCommand("folders", []);
  stubCommand("accounts_list", []);
  stubCommand("peer_info", (args: unknown[]) => {
    const { peerId } = args[0] as { peerId: number };
    return { ...peer(), id: peerId, title: peerId === -7 ? "Group" : "Sender",
      kind: peerId === -7 ? "group" : "user", muted: peerId === 55 };
  });
  render(Main, { props: { me: { id: 42, name: "Me", username: null, phone: null, photoId: null }, onstate: vi.fn() } });
  render(ContextMenu);
  await settle();
  await fireEvent.click(document.querySelector('[data-dialog-id="-7"]')!);
  await settle();
  if (event) {
    const ch = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
    ch.onmessage?.([{ account: "42", event: { type: "dialogMuted", peerId: 55, muted: true } }]);
    flushSync();
    await settle();
  }
  await fireEvent.click(document.querySelector("button.sender")!);
  await settle();
  const status = () => screen.getByRole("switch", { name: "Уведомления" }).getAttribute("aria-checked");
  expect(status()).toBe("false");
  await fireEvent.click(screen.getByRole("button", { name: "Написать" }));
  await settle();
  expect(callsOf("peer_info")).toHaveLength(2);
  expect(status()).toBe("false");
  expect(document.querySelector('[data-dialog-id="55"] .muted-icon')).not.toBeNull();
});

it("does not let stale nonresident pending muted flag override a newer authoritative load_dialogs page", async () => {
  await resize(1440);
  const initialDialogs = [makeDialog({ id: -7, title: "Group", kind: "group" })];
  const refreshedDialogs = [
    makeDialog({ id: -7, title: "Group", kind: "group" }),
    makeDialog({ id: 55, title: "Sender", kind: "user", muted: false }),
  ];
  let loadCount = 0;
  stubCommand("cached_dialogs", initialDialogs);
  stubCommand("load_dialogs", () => ({
    dialogs: ++loadCount === 1 ? initialDialogs : refreshedDialogs,
    done: true,
    start: 0,
    resync_id: loadCount,
  }));
  stubCommand("folders", []);
  stubCommand("accounts_list", []);
  render(Main, { props: { me: { id: 42, name: "Me", username: null, phone: null, photoId: null }, onstate: vi.fn() } });
  render(ContextMenu);
  await settle();
  const ch = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
  // Earlier mute observation for a nonresident peer lands in pendingDialogFlags.
  ch.onmessage?.([{ account: "42", event: { type: "dialogMuted", peerId: 55, muted: true } }]);
  flushSync();
  await settle();
  // A subsequent authoritative resync returns peer 55 with fresher server muted=false.
  ch.onmessage?.([{ account: "42", event: { type: "resyncRequired" } }]);
  flushSync();
  await settle();
  expect(document.querySelector('[data-dialog-id="55"]')).not.toBeNull();
  expect(document.querySelector('[data-dialog-id="55"] .muted-icon')).toBeNull();
});
