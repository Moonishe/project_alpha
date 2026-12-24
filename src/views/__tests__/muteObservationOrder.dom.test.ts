import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { type Dialog, type UiEvent } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";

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
async function mountMain(kind: Dialog["kind"] = "user") {
  await resize(1440);
  const dialogs = [makeDialog({ id: 7, kind, title: "Alice" })];
  stubCommand("cached_dialogs", dialogs);
  stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
  stubCommand("folders", []); stubCommand("accounts_list", []);
  stubCommand("peer_info", peer(kind)); stubCommand("contact_last_seen", null);
  render(Main, { props: { me: { id: 42, name: "Me", username: null, phone: null, photoId: null }, onstate: vi.fn() } });
  render(ContextMenu);
  await settle();
  const row = document.querySelector<HTMLButtonElement>("button.dialog")!;
  await fireEvent.click(row);
  await settle();
  return row;
}
beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  cleanup(); vi.useRealTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: initialWidth });
});


const status = () => screen.getByRole("switch", { name: "Уведомления" }).getAttribute("aria-checked");
const mutedIcon = () => document.querySelector('[data-dialog-id="7"] .muted-icon');
async function emit(event: UiEvent) {
  const ch = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
  ch.onmessage?.([{ account: "42", event }]);
  flushSync();
  await settle();
}
const now = () => Math.floor(Date.now() / 1000);

it("preserves a no-op live unmute over an older pending dialog page", async () => {
  await mountMain();
  const late = deferredInvoke("load_dialogs");
  expect(status()).toBe("true");
  await emit({ type: "resyncRequired" });
  expect(callsOf("load_dialogs").length).toBeGreaterThan(1);
  await emit({ type: "dialogMuted", peerId: 7, muted: false });
  late.resolve({ dialogs: [makeDialog({ id: 7, title: "Alice", muted: true })], done: true, start: 0, resync_id: 2 });
  await settle();
  expect(status()).toBe("true");
  expect(mutedIcon()).toBeNull();
});

it("preserves a repeated exact offline status over an older pending online snapshot", async () => {
  await mountMain();
  const offline = { kind: "offline" as const, at: now() - 120 };
  await emit({ type: "presence", peerId: 7, presence: offline });
  const late = deferredInvoke("load_dialogs");
  await emit({ type: "resyncRequired" });
  expect(document.querySelector(".hero.online")).toBeNull();
  await emit({ type: "presence", peerId: 7, presence: offline });
  late.resolve({
    dialogs: [makeDialog({ id: 7, title: "Alice", presence: { kind: "online", at: now() + 120 } })],
    done: true, start: 0, resync_id: 2,
  });
  await settle();
  expect(document.querySelector(".hero.online")).toBeNull();
});

it("preserves a fresh profile observation over an older pending page even if the row already agrees", async () => {
  const full = deferredInvoke("peer_info");
  await mountMain();
  const late = deferredInvoke("load_dialogs");
  await emit({ type: "resyncRequired" });
  full.resolve({ ...peer(), muted: false });
  await settle();
  expect(status()).toBe("true");
  late.resolve({ dialogs: [makeDialog({ id: 7, title: "Alice", muted: true })], done: true, start: 0, resync_id: 2 });
  await settle();
  expect(status()).toBe("true");
  expect(mutedIcon()).toBeNull();
});

it("does not apply an earlier profile read over a fresher authoritative dialog page", async () => {
  const full = deferredInvoke("peer_info");
  await mountMain();
  const page = deferredInvoke("load_dialogs");
  await emit({ type: "resyncRequired" });
  page.resolve({ dialogs: [makeDialog({ id: 7, title: "Alice", muted: true })], done: true, start: 0, resync_id: 2 });
  await settle();
  expect(mutedIcon()).not.toBeNull();
  full.resolve({ ...peer(), muted: false });
  await settle();
  expect(status()).toBe("false");
  expect(mutedIcon()).not.toBeNull();
});

it("coalesces repeated same-intent clicks into one authoritative mute ACK", async () => {
  const row = await mountMain();
  const first = deferredInvoke("set_muted");
  await fireEvent.contextMenu(row);
  await settle();
  await fireEvent.click(screen.getByRole("menuitem", { name: "Выключить уведомления" }));
  await settle();
  await fireEvent.contextMenu(row);
  await settle();
  await fireEvent.click(screen.getByRole("menuitem", { name: "Выключить уведомления" }));
  await settle();
  expect(callsOf("set_muted").map(({ args }) => args[0])).toEqual([{ slot: "42", peerId: 7, muted: true }]);
  first.resolve(undefined);
  await settle();
  expect(status()).toBe("false");
  expect(mutedIcon()).not.toBeNull();
});

it("honors the already-open row menu's explicit label if the first ACK arrives before a second click", async () => {
  const row = await mountMain();
  const first = deferredInvoke("set_muted");
  await fireEvent.contextMenu(row);
  await settle();
  await fireEvent.click(screen.getByRole("menuitem", { name: "Выключить уведомления" }));
  await settle();
  await fireEvent.contextMenu(row);
  await settle();
  const staleMenuAction = screen.getByRole("menuitem", { name: "Выключить уведомления" });
  first.resolve(undefined);
  await settle();
  expect(status()).toBe("false");
  stubCommand("set_muted", undefined);
  await fireEvent.click(staleMenuAction);
  await settle();
  expect(callsOf("set_muted").map(({ args }) => args[0])).toEqual([
    { slot: "42", peerId: 7, muted: true }, { slot: "42", peerId: 7, muted: true },
  ]);
  expect(status()).toBe("false");
});
