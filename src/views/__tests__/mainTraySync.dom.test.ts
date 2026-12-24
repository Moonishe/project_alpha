import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

const lazyGate = vi.hoisted(() => ({ component: "" }));
vi.mock("../../lib/lazy.svelte", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/lazy.svelte")>();
  return {
    ...actual,
    lazyComponent: (importer: Parameters<typeof actual.lazyComponent>[0]) => {
      if (lazyGate.component && importer.toString().includes(lazyGate.component)) {
        return { current: null, loading: true, error: false, load: () => new Promise<null>(() => {}) };
      }
      return actual.lazyComponent(importer);
    },
  };
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import Main from "../Main.svelte";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, lastCallOf, stubCommand } from "../../lib/test-setup/tauri";
import { settings } from "../../lib/settings.svelte";
import {
  api, activateAccount, drainPendingShellActions, pendingShellActionsQueue, type ShellActionEvent,
} from "../../lib/ipc";

const initialWidth = window.innerWidth;
const me = { id: 42, name: "Test", username: null, phone: null, photoId: null };
const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })];
function chip(id: number) {
  return document.querySelector<HTMLButtonElement>(`[data-dock-id="${id}"]`)!;
}

function resize(width: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  window.dispatchEvent(new Event("resize"));
}

function view() {
  return lastCallOf("set_active_chat")?.args[0];
}

async function flush() {
  await settle(20);
  await vi.advanceTimersByTimeAsync(64);
  await settle();
}

async function openChat() {
  render(Main, { props: { me, onstate: vi.fn() } });
  await settle();
  await fireEvent.click(chip(7));
  await flush();
  expect(view()).toMatchObject({ peerId: 7, topicId: null, expectedSlot: "42" });
}

beforeEach(() => {
  lazyGate.component = "";
  vi.useFakeTimers();
  localStorage.clear();
  resize(1360);
  settings.quickChatsBarEnabled = true;
  settings.quickChatsBarShowNames = true;
  settings.quickChatsBarPeersBySlot = { "42": [7, 9] };
  stubCommand("cached_dialogs", dialogs);
  stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
  stubCommand("folders", []);
  stubCommand("peer_info", { id: 7, kind: "user", title: "Alice", about: "", media: [] });
  stubCommand("contact_last_seen", null);
  stubCommand("accounts_list", []);
  stubCommand("set_active_chat", undefined);
  stubCommand("set_unread", undefined);
  stubCommand("cached_history", [makeMessage(20)]);
  stubCommand("history", [makeMessage(20)]);
});

afterEach(() => {
  cleanup();
  pendingShellActionsQueue.length = 0;
  resize(initialWidth);
  localStorage.clear();
  vi.useRealTimers();
});

describe("Windows notification view sync", () => {
  it("keeps the chat covered while Contacts is still loading", async () => {
    lazyGate.component = "Contacts.svelte";
    await openChat();
    await fireEvent.click(document.querySelector<HTMLButtonElement>(".menu-trigger-btn")!);
    await flush();
    expect(view()).toMatchObject({ peerId: null });
    const contacts = [...document.querySelectorAll<HTMLButtonElement>(".drawer-nav-item")]
      .find((button) => button.textContent?.trim() === "Контакты")!;
    expect(contacts).toBeTruthy();
    await fireEvent.click(contacts);
    await flush();
    expect(document.querySelector(".drawer")).toBeNull();
    expect(view()).toMatchObject({ peerId: null, secondaryPeerId: null });
    const loading = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Контакты"]')!;
    expect(loading.textContent).toContain("Загрузка контактов");
    expect(loading.contains(document.activeElement)).toBe(true);
    await fireEvent.keyDown(window, { key: "Escape" });
    await flush();
    expect(loading.isConnected).toBe(false);
    expect(view()).toMatchObject({ peerId: 7 });
  });

  it("keeps action order across delayed native replies and merges concurrent drains", async () => {
    const slow = deferredInvoke<ShellActionEvent[]>("take_pending_shell_action");
    const first = [{ kind: "toggle_streamer" }] as const;
    const second = [{ kind: "open_peer", slot: "42", peerId: 7 }] as const;
    stubCommand("take_pending_shell_action", second);
    const requests = [drainPendingShellActions(), drainPendingShellActions(), drainPendingShellActions()];
    const inflight = callsOf("take_pending_shell_action").length;
    slow.resolve([...first]);
    await Promise.all(requests);
    expect(inflight).toBe(1);
    expect(callsOf("take_pending_shell_action")).toHaveLength(2);
    expect(pendingShellActionsQueue).toEqual([...first, ...second]);
  });

  it("retries a failed shell read once, without a busy loop", async () => {
    const slow = deferredInvoke<ShellActionEvent[]>("take_pending_shell_action");
    stubCommand("take_pending_shell_action", [{ kind: "open_saved" }]);
    const pending = drainPendingShellActions();
    slow.reject(new Error("temporarily unavailable"));
    await pending;
    expect(pendingShellActionsQueue).toEqual([{ kind: "open_saved" }]);
    stubCommand("take_pending_shell_action", () => { throw new Error("offline"); });
    await drainPendingShellActions();
    expect(callsOf("take_pending_shell_action")).toHaveLength(4);
  });

  it("serializes pending pane publications and keeps the newest account only", async () => {
    activateAccount("42");
    const held = deferredInvoke<void>("set_active_chat");
    const first = api.setActiveChat(7, "42");
    const second = api.setActiveChat(9, "42");
    activateAccount("84");
    const newest = api.setActiveChat(11, "84");
    const countBeforeReply = callsOf("set_active_chat").length;
    held.resolve();
    await Promise.all([first, second, newest]);
    expect(countBeforeReply).toBe(1);
    expect(callsOf("set_active_chat")).toHaveLength(2);
    expect(view()).toMatchObject({ peerId: 11, expectedSlot: "84" });
  });

  it("syncs mute, Web Audio and system sound in order without changing the local selection", async () => {
    const previous = settings.customNotifySound;
    settings.customNotifySound = "mute";
    const held = deferredInvoke<void>("sync_notification_sound");
    try {
      await openChat();
      settings.customNotifySound = "chime";
      await settle();
      const initial = callsOf("sync_notification_sound").map((call) => call.args[0]);
      held.resolve();
      await settle();
      expect(initial).toEqual([{ muted: true, custom: false }]);
      expect(lastCallOf("sync_notification_sound")?.args[0]).toEqual({ muted: false, custom: true });
      expect(settings.customNotifySound).toBe("chime");
      settings.customNotifySound = "default";
      await settle();
      expect(lastCallOf("sync_notification_sound")?.args[0]).toEqual({ muted: false, custom: false });
    } finally {
      held.resolve();
      settings.customNotifySound = previous;
    }
  });

  it("releases the primary view while reading older history, without IPC on every scroll", async () => {
    await openChat();
    const pane = document.querySelector<HTMLElement>(".messages")!;
    Object.defineProperties(pane, {
      scrollHeight: { configurable: true, value: 2200 },
      clientHeight: { configurable: true, value: 500 },
      scrollTop: { configurable: true, writable: true, value: 650 },
    });
    await fireEvent.scroll(pane);
    await flush();
    expect(view()).toMatchObject({ peerId: null });
    const n = callsOf("set_active_chat").length;
    pane.scrollTop = 800;
    await fireEvent.scroll(pane);
    await flush();
    expect(callsOf("set_active_chat")).toHaveLength(n);
    pane.scrollTop = 1700;
    await fireEvent.scroll(pane);
    await flush();
    expect(view()).toMatchObject({ peerId: 7 });
  });

  it("reports only visible panes across split, minimize and resize", async () => {
    await openChat();
    await fireEvent(chip(9), new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    await flush();
    expect(view()).toMatchObject({ peerId: 7, secondaryPeerId: 9 });
    window.dispatchEvent(new Event("blur"));
    await flush();
    expect(view()).toMatchObject({ peerId: null, secondaryPeerId: null });
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(view()).toMatchObject({ peerId: 7, secondaryPeerId: 9 });
    resize(900);
    await flush();
    expect(view()).toMatchObject({ peerId: 7, secondaryPeerId: null });
  });

  it("suspends the view behind a modal and drops it on unmount", async () => {
    await openChat();
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    try {
      await flush();
      expect(view()).toMatchObject({ peerId: null });
    } finally {
      modal.remove();
    }
    await flush();
    expect(view()).toMatchObject({ peerId: 7 });
    cleanup();
    await settle();
    expect(view()).toMatchObject({ peerId: null, expectedSlot: "42" });
  });
});
