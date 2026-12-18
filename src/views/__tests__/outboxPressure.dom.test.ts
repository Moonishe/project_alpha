import { expect, it, vi } from "vitest";
import { render } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import Main from "../Main.svelte";
import { OutboxConfirmations } from "../../lib/outbox";
import { clickSend, mountChat, settle, typeDraft } from "../../lib/test-setup/chat";
import { makeDialog, makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, deferredOutgoing, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";
import type { Message, UiEvent } from "../../lib/ipc";

const original = makeMessage(340, { peerId: 7, text: "obsolete text", outgoing: true });
const updated = { ...original, edited: true, text: "updated text" };
const pressure = { type: "deleted" as const, peerId: null, ids: Array.from({ length: 500 }, (_, i) => i + 500) };
const ack = { type: "outgoingQueue" as const, peerId: 7, topicId: null, messages: [original] };

it.each(["edited", "removed", "preserved"])("checks an evicted %s row before accepting either receipt", async (mode) => {
  const send = deferredOutgoing();
  const view = mountChat({ appSettings: makeSettings({ saveDeleted: mode === "preserved" }) });
  await settle();
  typeDraft(original.text);
  clickSend();
  await settle();
  const current = mode === "edited" ? updated : mode === "removed" ? null : { ...original, deleted: true };
  stubCommand("cached_message", () => current);
  view.component.receive(mode === "edited" ? { type: "edited", message: updated }
    : { type: "deleted", peerId: mode === "removed" ? null : 7, ids: [340] });
  view.component.receive(pressure);
  send.resolve(original);
  await settle();
  view.component.receive(ack);
  view.component.receive(ack);
  await settle();
  expect(view.handlers.onsent).not.toHaveBeenCalledWith(expect.objectContaining({ text: original.text }));
  expect(view.handlers.onsent).toHaveBeenCalledTimes(mode === "edited" ? 1 : 0);
  if (mode === "edited") expect(view.handlers.onsent).toHaveBeenCalledWith(expect.objectContaining({ text: updated.text }));
  else expect(view.target.querySelector('.message[data-key="340"]')).toBeNull();
  expect(callsOf("cached_message")[0]?.args[0]).toEqual({ slot: "111", peerId: 7, messageId: 340 });
});

it("keeps a later deletion during SQLite reconciliation and accepts a new ID immediately", async () => {
  const view = mountChat();
  await settle();
  const lookup = deferredInvoke<Message>("cached_message");
  view.component.receive({ type: "edited", message: updated });
  view.component.receive(pressure);
  view.component.receive(ack);
  view.component.receive(ack);
  view.component.receive({ type: "deleted", peerId: null, ids: [340] });
  const fresh = { ...original, id: 1100, text: "fresh" };
  view.component.receive({ ...ack, messages: [fresh] });
  expect(view.handlers.onsent.mock.calls).toEqual([[fresh]]);
  lookup.resolve(updated);
  await settle();
  expect(view.handlers.onsent).toHaveBeenCalledTimes(1);
  expect(callsOf("cached_message")).toHaveLength(1);
});

it("reconciles a closed dialog across a flood from another chat without reviving a deleted preview", async () => {
  const dialogs = [makeDialog({ id: 7, title: "Alice" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("cached_message", () => null);
  const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  await settle();
  const { onEvent } = callsOf("subscribe")[0].args[0] as { onEvent: MockChannel };
  const emit = (...events: UiEvent[]) => onEvent.onmessage?.(events.map((event) => ({ account: "42", event })));
  emit({ type: "deleted", peerId: 7, ids: [340] }, { ...pressure, peerId: -1000000000001 }, ack, ack);
  await settle();
  expect(view.container.querySelector(".dialog")?.textContent).not.toContain(original.text);
  expect(callsOf("cached_message")).toHaveLength(1);
  stubCommand("cached_message", () => ({ ...updated, id: 341 }));
  emit({ type: "edited", message: { ...updated, id: 341 } }, pressure,
    { ...ack, messages: [{ ...original, id: 341 }] });
  await settle();
  expect(view.container.querySelector(".dialog")?.textContent).toContain(updated.text);
});

it("rechecks a snapshot superseded by another full round of evictions", async () => {
  const view = mountChat({ appSettings: makeSettings({ saveDeleted: true }) });
  await settle();
  const lookup = deferredInvoke<Message>("cached_message");
  stubCommand("cached_message", () => null);
  view.component.receive({ type: "edited", message: updated });
  view.component.receive(pressure);
  view.component.receive(ack);
  view.component.receive({ type: "deleted", peerId: null, ids: [340] });
  view.component.receive({ ...pressure, ids: pressure.ids.map((id) => id + 1000) });
  lookup.resolve(updated);
  await settle();
  expect(callsOf("cached_message")).toHaveLength(2);
  expect(view.handlers.onsent).not.toHaveBeenCalled();
});

it("isolates channel IDs and discards stale lookups after a slot change", async () => {
  const mutations = new OutboxConfirmations();
  const recovered = vi.fn();
  const lookup = deferredInvoke<Message>("cached_message");
  const first = -1000000000001, second = -1000000000002;
  const row = { ...original, peerId: first };
  const other = { ...original, peerId: second };
  mutations.remember({ type: "edited", message: { ...updated, peerId: first } });
  mutations.remember(pressure);
  expect(mutations.current("111", first, row, recovered)).toBeNull();
  expect(mutations.current("111", second, other, recovered)).toBe(other);
  mutations.clear();
  lookup.resolve({ ...updated, peerId: first });
  await settle();
  expect(recovered).not.toHaveBeenCalled();
  expect(mutations.current("222", first, row, recovered)).toBe(row);
  expect(callsOf("cached_message")).toHaveLength(1);
});

it("allows replay after a failed lookup without publishing a stale row", async () => {
  const mutations = new OutboxConfirmations();
  const recovered = vi.fn();
  const lookup = deferredInvoke<Message>("cached_message");
  mutations.remember({ type: "edited", message: updated });
  mutations.remember(pressure);
  expect(mutations.current("111", 7, original, recovered)).toBeNull();
  lookup.reject(new Error("cache temporarily unavailable"));
  await settle();
  expect(recovered).not.toHaveBeenCalled();
  stubCommand("cached_message", () => updated);
  expect(mutations.current("111", 7, original, recovered)).toBeNull();
  await settle();
  expect(recovered).toHaveBeenCalledExactlyOnceWith(updated);
});

it.each([null, 7])("does not let a delayed edit override a forgotten deletion for peer %s", async (peerId) => {
  const mutations = new OutboxConfirmations();
  const recovered = vi.fn();
  stubCommand("cached_message", () => null);
  mutations.remember({ type: "deleted", peerId, ids: [340] });
  mutations.remember(pressure);
  mutations.remember({ type: "edited", message: updated });
  expect(mutations.current("111", 7, original, recovered)).toBeNull();
  await settle();
  expect(recovered).not.toHaveBeenCalled();
  expect(mutations.current("111", 7, original, recovered)).toBeNull();
});
