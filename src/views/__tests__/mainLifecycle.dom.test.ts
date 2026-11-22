import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";
import type { UiEventEnvelope } from "../../lib/ipc";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

function mountMain() {
  const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  return render(Main, { props: { me, onstate: vi.fn() } });
}

/** The live-event channel Main handed to the backend's subscribe command. */
function eventChannel(): MockChannel {
  const call = callsOf("subscribe")[0];
  if (!call) throw new Error("Main never subscribed to events");
  return (call.args[0] as { onEvent: MockChannel }).onEvent;
}

function emit(channel: MockChannel, envelopes: UiEventEnvelope[]) {
  channel.onmessage?.(envelopes);
  flushSync();
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
});

describe("Main presence events", () => {
  it("applies presence to a listed chat and ignores an unknown peer", async () => {
    const view = mountMain();
    await settle();
    const channel = eventChannel();
    const at = Math.floor(Date.now() / 1000) + 60;

    emit(channel, [
      { account: "42", event: { type: "presence", peerId: 7, presence: { kind: "online", at } } },
    ]);
    expect(document.querySelector(".dialog .online")).not.toBeNull();

    // patchIn reports "no such chat" itself: no row appears and no publish.
    emit(channel, [
      { account: "42", event: { type: "presence", peerId: 999, presence: { kind: "online", at } } },
    ]);
    expect(document.querySelectorAll(".dialog").length).toBe(2);
    view.unmount();
  });
});

describe("Main after unmount", () => {
  it("drops a connection batch instead of loading dialogs for a dead view", async () => {
    const view = mountMain();
    await settle();
    const channel = eventChannel();
    const before = callsOf("load_dialogs").length;

    view.unmount();
    emit(channel, [{ account: "42", event: { type: "connection", online: true } }]);
    await settle();

    expect(callsOf("load_dialogs").length).toBe(before);
  });

  it("clears pending typing timers on destroy", async () => {
    const view = mountMain();
    await settle();
    const channel = eventChannel();

    emit(channel, [{ account: "42", event: { type: "typing", peerId: 7, userId: 1, action: "typing" } }]);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    view.unmount();

    // The 30 s clock and the 6 s typing expiry must both be gone.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not prefetch chat history when destroyed mid-subscribe", async () => {
    const subscribe = deferredInvoke("subscribe");
    const view = mountMain();
    await settle();
    expect(callsOf("subscribe")).toHaveLength(1);

    view.unmount();
    subscribe.resolve(undefined);
    await settle();

    expect(callsOf("history")).toHaveLength(0);
  });

  it("keeps paging after a new resync generation returns a short first page", async () => {
    const all = Array.from({ length: 120 }, (_, i) =>
      makeDialog({ id: 1000 + i, title: `Chat ${i}` }),
    );
    stubCommand("cached_dialogs", () => all);
    let page = 0;
    stubCommand("load_dialogs", () => {
      page += 1;
      const start = (page - 1) * 50;
      const slice = all.slice(start, start + 50);
      return { dialogs: slice, done: start + slice.length >= all.length, start, resync_id: 2 };
    });
    stubCommand("folders", () => []);
    stubCommand("accounts_list", () => []);
    stubCommand("set_active_chat", () => undefined);
    stubCommand("set_unread", () => undefined);
    const view = render(Main, { props: { me, onstate: vi.fn() } });
    await settle(12);

    // The first new-generation page is 50 rows while the cached list had 120:
    // Main must keep paging in the background instead of truncating the list.
    expect(callsOf("load_dialogs").length).toBeGreaterThanOrEqual(3);
    view.unmount();
  });
});