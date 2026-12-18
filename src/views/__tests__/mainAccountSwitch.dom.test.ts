import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import Main from "../Main.svelte";
import { makeDialog, makeMessage, makePeer } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";
import type { UiEventEnvelope } from "../../lib/ipc";

const alice = { id: 42, name: "Alice", username: null, phone: null, photoId: null };
const bob = { ...alice, id: 777, name: "Bob" };
const accounts = [alice, bob].map((me) => ({
  ...me, slot: String(me.id), userId: me.id, unread: 0, online: true,
}));
const row = (lastText: string) => makeDialog({ title: "Same peer", lastId: 7, lastText, unread: 3 });
const page = (text: string) => ({ dialogs: [row(text)], start: 0, done: true, resync_id: 1 });
const preview = () => document.querySelector("button.dialog .preview")?.textContent?.trim();
const unread = () => document.querySelector("button.dialog .unread")?.textContent?.trim();
const message = (account: string, text: string, id = 8): UiEventEnvelope => ({
  account, event: { type: "message", message: makeMessage(id, { text }), peer: makePeer() },
});

function mountMain() {
  stubCommand("accounts_list", accounts);
  stubCommand("accounts_switch", (args: unknown[]) => ({
    stage: "ready", me: (args[0] as { slot: string }).slot === "42" ? alice : bob,
  }));
  stubCommand("cached_dialogs", [row("cached Alice")]);
  stubCommand("load_dialogs", (args: unknown[]) => page((args[0] as { slot: string }).slot === "42" ? "current Alice" : "current Bob"));
  stubCommand("folders", []);
  const onstate = vi.fn();
  render(Main, { props: { me: alice, onstate } });
  return onstate;
}

async function selectAccount(name: string, logout = false) {
  await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
  await settle();
  const account = document.querySelector('.account[title="' + name + '"]')!;
  if (logout) {
    await fireEvent.click(account.querySelector(".account-leave")!);
    await fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Выйти" }));
  } else {
    await fireEvent.click(account.querySelector(".account-switch")!);
  }
  await settle();
}

async function emit(...events: UiEventEnvelope[]) {
  const { onEvent } = callsOf("subscribe").at(-1)!.args[0] as { onEvent: MockChannel };
  onEvent.onmessage?.(events);
  await settle();
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});

afterEach(cleanup);

describe("Main dialog list during account changes", () => {
  const story = (title: string) => [{ peerId: 7, title, archived: false, maxReadId: 0, items: [{ id: 1 }] }];
  const pill = () => document.querySelector<HTMLButtonElement>(".story-pill")?.title;

  it("clears stories on a switch and ignores a late response from the previous visit", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    try {
      stubCommand("app_passcode_status", { enabled: false, corrupt: false });
      const late = deferredInvoke("stories_list");
      stubCommand("stories_list", (args: unknown[]) => story((args[0] as { slot: string }).slot));
      mountMain();
      await settle();
      await selectAccount("Bob");
      expect(pill()).toBe("777");
      const current = deferredInvoke("stories_list");
      await selectAccount("Alice");
      expect(pill()).toBeUndefined();
      current.resolve(story("new Alice"));
      await settle();
      late.resolve(story("old Alice"));
      await settle();
      expect(pill()).toBe("new Alice");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["before", "after"])("recovers stories when the original request finishes %s logout rollback", async (when) => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    try {
      stubCommand("app_passcode_status", { enabled: false, corrupt: false });
      const initial = deferredInvoke("stories_list");
      stubCommand("stories_list", story("current Alice"));
      const logout = deferredInvoke("accounts_logout");
      mountMain();
      await settle();
      await selectAccount("Alice", true);
      if (when === "before") {
        initial.resolve(story("old Alice"));
        await settle();
        expect(pill()).toBeUndefined();
      }
      logout.reject(new Error("offline"));
      await settle();
      if (when === "after") {
        initial.resolve(story("old Alice"));
        await settle();
      }
      expect(pill()).toBe("current Alice");
      expect(callsOf("stories_list")).toHaveLength(2);
      expect(callsOf("stories_list")[1].args[0]).toMatchObject({ slot: "42" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["cache", "network"])("ignores the previous visit's delayed %s response after A → B → A", async (source) => {
    const pending = deferredInvoke(source === "cache" ? "cached_dialogs" : "load_dialogs");
    mountMain();
    await settle();
    await selectAccount("Bob");
    expect(preview()).toBe("current Bob");
    await selectAccount("Alice");
    expect(preview()).toBe("current Alice");
    await emit(message("42", "newer Alice"), message("777", "foreign"));
    const loads = callsOf("load_dialogs").length;
    pending.resolve(source === "cache" ? [row("obsolete")] : page("obsolete"));
    await settle();
    expect(preview()).toBe("newer Alice");
    expect(unread()).toBe("4");
    expect(callsOf("load_dialogs")).toHaveLength(loads);
  });

  it("keeps an invalidated slot from repopulating the cleared list or starting a resync", async () => {
    const switching = deferredInvoke("accounts_switch");
    mountMain();
    await settle();
    const loads = callsOf("load_dialogs").length;
    await selectAccount("Bob");
    await emit(message("42", "old account"), message("777", "next account"),
      { account: "42", event: { type: "resyncRequired" } });
    expect(preview()).toBeUndefined();
    expect(callsOf("load_dialogs")).toHaveLength(loads);
    switching.resolve({ stage: "ready", me: bob });
    await settle();
    expect(preview()).toBe("current Bob");
    await emit(message("42", "obsolete"), message("777", "new Bob"));
    expect(preview()).toBe("new Bob");
    expect(unread()).toBe("4");
  });

  it("keeps the last visible message and read state when the rollback cache is older", async () => {
    const switching = deferredInvoke("accounts_switch");
    mountMain();
    await settle();
    await emit(message("42", "last seen live"),
      { account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 0 } });
    expect(preview()).toBe("last seen live");
    expect(unread()).toBeUndefined();
    await selectAccount("Bob");
    stubCommand("load_dialogs", () => { throw new Error("offline"); });
    switching.reject(new Error("offline"));
    await settle();
    expect(callsOf("load_dialogs")).toHaveLength(2);
    expect(callsOf("load_dialogs").at(-1)?.args[0]).toMatchObject({ slot: "42", reset: true });
    expect(preview()).toBe("last seen live");
    expect(unread()).toBeUndefined();
  });

  it("restores the old slot's cache on a failed offline switch and keeps its subscription", async () => {
    const switching = deferredInvoke("accounts_switch");
    const startup = deferredInvoke("cached_dialogs");
    const onstate = mountMain();
    await settle();
    await selectAccount("Bob");
    stubCommand("load_dialogs", () => { throw new Error("offline"); });
    switching.reject(new Error("offline"));
    await settle();
    startup.resolve([row("abandoned startup")]);
    await settle();
    expect(onstate).not.toHaveBeenCalled();
    expect(preview()).toBe("cached Alice");
    expect(callsOf("cached_dialogs").at(-1)?.args[0]).toMatchObject({ slot: "42", offset: 0 });
    await emit(message("42", "Alice after rollback"), message("777", "foreign"));
    expect(preview()).toBe("Alice after rollback");
    expect(callsOf("subscribe")).toHaveLength(1);
  });

  it("keeps live changes while the restored account reloads its cache and network page", async () => {
    const switching = deferredInvoke("accounts_switch");
    mountMain();
    await settle();
    await selectAccount("Bob");
    const cache = deferredInvoke("cached_dialogs");
    const network = deferredInvoke("load_dialogs");
    switching.reject(new Error("offline"));
    await settle();
    await emit(message("42", "new while restoring"));
    cache.resolve([row("old cache")]);
    await settle();
    expect(preview()).toBe("new while restoring");
    await emit({ account: "42", event: { type: "readInbox", peerId: 7, stillUnread: 0 } });
    network.resolve(page("old snapshot"));
    await settle();
    expect(preview()).toBe("new while restoring");
    expect(unread()).toBeUndefined();
  });

  it.each(["succeeds", "fails"])("shares a pending subscription through rollback when registration %s", async (outcome) => {
    const initial = deferredInvoke("subscribe");
    const switching = deferredInvoke("accounts_switch");
    mountMain();
    await settle();
    const { onEvent } = callsOf("subscribe")[0].args[0] as { onEvent: MockChannel };
    await selectAccount("Bob");
    switching.reject(new Error("offline"));
    await settle();
    expect(callsOf("subscribe")).toHaveLength(1);
    if (outcome === "succeeds") initial.resolve(undefined);
    else initial.reject(new Error("subscription interrupted"));
    await settle();
    expect(callsOf("subscribe")).toHaveLength(outcome === "succeeds" ? 1 : 2);
    expect(callsOf("load_dialogs").map(({ args }) => args[0])).toEqual([{ slot: "42", reset: true }]);
    expect(preview()).toBe("current Alice");
    await emit(message("42", "restored stream"));
    if (outcome === "fails") {
      onEvent.onmessage?.([message("42", "abandoned stream", 9)]);
      await settle();
    }
    expect(preview()).toBe("restored stream");
    expect(unread()).toBe("4");
  });

  it("detaches an unfinished network page when active logout fails", async () => {
    const initial = deferredInvoke("load_dialogs");
    const logout = deferredInvoke("accounts_logout");
    mountMain();
    await settle();
    expect(preview()).toBe("cached Alice");
    await selectAccount("Alice", true);
    const retry = deferredInvoke("load_dialogs");
    logout.reject(new Error("offline"));
    await settle();
    expect(callsOf("load_dialogs")).toHaveLength(2);
    retry.resolve(page("fresh after retry"));
    await settle();
    initial.resolve(page("obsolete"));
    await settle();
    expect(preview()).toBe("fresh after retry");
    expect(callsOf("load_dialogs")).toHaveLength(2);
  });

  it("restarts interrupted startup after a failed logout and ignores the abandoned cache", async () => {
    const initial = deferredInvoke("cached_dialogs");
    const logout = deferredInvoke("accounts_logout");
    mountMain();
    await settle();
    await selectAccount("Alice", true);
    logout.reject(new Error("offline"));
    await settle();
    initial.resolve([row("obsolete")]);
    await settle();
    expect(preview()).toBe("current Alice");
    expect(callsOf("load_dialogs")).toHaveLength(1);
    expect(callsOf("subscribe")).toHaveLength(1);
    await emit(message("42", "back online"));
    expect(preview()).toBe("back online");
  });
});
