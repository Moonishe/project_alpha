import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import { pluginEngine } from "../../lib/plugins/engine.svelte";
import { checkPluginOutboundDlp } from "../../lib/plugins/dlp";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { clickSend, settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

const DRAFTS_KEY = "project_alpha.drafts";

function storedDrafts(): Record<string, string> {
  return JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}") as Record<string, string>;
}

function mountMain() {
  const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  stubCommand("app_passcode_status", () => ({
    enabled: false,
    hasPanicCode: false,
    autoLockMinutes: 0,
    cooldownRemainingSec: 0,
    failedAttempts: 0,
    corrupt: false,
  }));
  return render(Main, { props: { me, onstate: vi.fn() } });
}

function dialogRow(title: string): HTMLButtonElement {
  const row = [...document.querySelectorAll<HTMLButtonElement>("button.dialog")].find((button) =>
    button.textContent?.includes(title),
  );
  if (!row) throw new Error(`dialog row "${title}" is not rendered`);
  return row;
}

function composer(): HTMLTextAreaElement {
  const field = document.querySelector<HTMLTextAreaElement>("footer textarea");
  if (!field) throw new Error("the chat composer is not rendered");
  return field;
}

async function openChat(title: string) {
  await fireEvent.click(dialogRow(title));
  await settle();
}

function typeComposer(text: string) {
  const field = composer();
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

describe("Main draft identity on a fast chat switch", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each(["open", "closed"])("stops an update on failed %s drafts and retries the same text", async (mode) => {
    const { updater } = await import("../../lib/updater.svelte");
    stubCommand("install_and_relaunch", () => { throw new Error("simulated install"); });
    mountMain();
    await settle();
    await openChat("Alice");
    const write = localStorage.setItem.bind(localStorage);
    const mock = vi.spyOn(localStorage, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === DRAFTS_KEY) throw new DOMException("full", "QuotaExceededError");
      write(key, value);
    });
    try {
      typeComposer("last unsaved message");
      if (mode === "closed") await openChat("Bob");
      const release = { id: "test", version: "1.2.3", displayVersion: "1.2.3", sizeBytes: null, notes: [] };
      updater.setStateForTest({ kind: "ready_to_install", release, attemptId: "draft" });
      await updater.installNow();
      expect(mock).toHaveBeenCalledWith(DRAFTS_KEY, expect.stringContaining("last unsaved message"));
      expect(storedDrafts()["42:7"]).toBeUndefined();
      expect(callsOf("install_and_relaunch")).toHaveLength(0);
      expect(updater.state).toMatchObject({ kind: "error", stage: "prepare", retryable: true, message: expect.stringMatching(/черновик/i) });
      expect(updater.editingPausedForInstall).toBe(false);
      mock.mockRestore();
      await updater.retry();
      expect(storedDrafts()["42:7"]).toBe("last unsaved message");
      expect(callsOf("install_and_relaunch")).toHaveLength(1);
    } finally {
      mock.mockRestore();
      updater.setStateForTest({ kind: "idle" });
    }
  });

  it.each(["sent", "queued", "failed", "new text", "same text", "reopened", "remote"])("handles a late %s receipt after the chat was closed", async (mode) => {
    const outgoing = deferredInvoke("submit_outgoing");
    mountMain();
    await settle();
    await openChat("Alice");
    typeComposer("pending");
    clickSend();
    expect(callsOf("submit_outgoing")).toHaveLength(1);
    await openChat("Bob");
    expect(storedDrafts()["42:7"]).toBe("pending");
    typeComposer("other conversation");
    if (["new text", "same text", "reopened"].includes(mode)) {
      await openChat("Alice");
      if (mode !== "reopened") typeComposer("typing");
      if (mode === "same text") typeComposer("pending");
    }
    if (mode === "remote") {
      const channel = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
      channel.onmessage?.([{ account: "42", event: { type: "draft", peerId: 7, text: "remote draft", date: 15 } }]);
      await settle();
    }
    if (mode === "failed") outgoing.reject(new Error("offline"));
    else outgoing.resolve({ queued: mode === "queued", messages: mode === "queued" ? [] : [makeMessage(101, { outgoing: true })] });
    await settle();
    if (mode === "reopened") expect(composer().value).toBe("");
    if (mode === "same text") expect(composer().value).toBe("pending");
    await vi.advanceTimersByTimeAsync(600);
    const expected = mode === "failed" || mode === "same text" ? "pending" : mode === "new text" ? "typing" : mode === "remote" ? "remote draft" : undefined;
    expect(storedDrafts()["42:7"]).toBe(expected);
    expect(storedDrafts()["42:9"]).toBe("other conversation");
  });

  it("reuses the parked primary chat after Escape without reloading its history", async () => {
    mountMain();
    await settle();
    await openChat("Alice");

    const original = document.querySelector<HTMLElement>(".primary-pane .chat");
    expect(original).not.toBeNull();
    const historyCalls = callsOf("history").length;
    expect(historyCalls).toBeGreaterThan(0);

    await fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    await settle();
    expect(original?.isConnected).toBe(true);
    expect(original?.closest(".primary-chat-host")?.classList.contains("hidden")).toBe(true);

    await openChat("Alice");
    expect(document.querySelector(".primary-pane .chat")).toBe(original);
    expect(callsOf("history")).toHaveLength(historyCalls);

    await fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    await settle();
    await openChat("Bob");
    expect(document.querySelector(".primary-pane .chat")).not.toBe(original);
    expect(callsOf("history").length).toBeGreaterThan(historyCalls);
  });

  it.each(["stored", "revisited", "closed twice", "failed"])("handles a late reply for a %s restored draft", async (mode) => {
    if (mode === "stored") localStorage.setItem(DRAFTS_KEY, JSON.stringify({ "42:7": "pending" }));
    const outgoing = deferredInvoke("submit_outgoing");
    mountMain();
    await settle();
    await openChat("Alice");
    if (mode !== "stored") {
      typeComposer("pending");
      await openChat("Bob");
      await openChat("Alice");
    }
    expect(composer().value).toBe("pending");
    clickSend();
    expect(callsOf("submit_outgoing")).toHaveLength(1);
    await openChat("Bob");
    if (mode === "closed twice") {
      await openChat("Alice");
      await vi.advanceTimersByTimeAsync(500);
      await openChat("Bob");
    }
    if (mode === "failed") outgoing.reject(new Error("offline"));
    else outgoing.resolve({ queued: false, messages: [makeMessage(101, { outgoing: true })] });
    await settle();
    await vi.advanceTimersByTimeAsync(500);
    const expected = mode === "failed" ? "pending" : undefined;
    expect(storedDrafts()["42:7"]).toBe(expected);
    await openChat("Alice");
    expect(composer().value).toBe(expected ?? "");
  });

  it.each([true, false])("ends plugin and confirmation state before an account switch (success %s)", async (success) => {
    const reset = vi.spyOn(pluginEngine, "reset");
    const init = vi.spyOn(pluginEngine, "init");
    const change = deferredInvoke("accounts_switch");
    try {
      const view = mountMain();
      stubCommand("accounts_list", () => [
        { ...me, userId: 42, slot: "42", unread: 0, online: true },
        { ...me, name: "Bob", userId: 777, slot: "777", unread: 0, online: true },
      ]);
      await settle();
      expect(init).toHaveBeenCalledTimes(1);
      await fireEvent.click(document.querySelector('button[aria-label="Меню"]')!);
      await settle();
      const prompts = ["one", "two"].map((id) => checkPluginOutboundDlp(id, "Test", "insertDraft", "test +7 (999) 123-45-67"));
      await fireEvent.click(document.querySelector('.account[title="Bob"] .account-switch')!);
      await settle();
      expect(reset).toHaveBeenCalledTimes(1);
      expect(init).toHaveBeenCalledTimes(1);
      expect((await Promise.all(prompts)).map((p) => p.decision)).toEqual(["deny", "deny"]);
      if (success) change.resolve({ stage: "ready", me: { ...me, id: 777 } });
      else change.reject(new Error("offline"));
      await settle(18);
      expect(init).toHaveBeenCalledTimes(2);
      view.unmount();
      expect(reset).toHaveBeenCalledTimes(2);
    } finally {
      reset.mockRestore();
      init.mockRestore();
    }
  });

  it("resumes publishing the active draft after logout fails without saving during logout", async () => {
    const logout = deferredInvoke("accounts_logout");
    mountMain();
    stubCommand("accounts_list", () => [
      { ...me, userId: 42, slot: "42", unread: 0, online: true },
      { ...me, name: "Bob", userId: 777, slot: "777", unread: 0, online: true },
    ]);
    await settle();
    await openChat("Alice");
    typeComposer("before logout");
    await fireEvent.click(document.querySelector('button[aria-label="Меню"]')!);
    await settle();
    await fireEvent.click(document.querySelector('.account[title="Alice"] .account-leave')!);
    await fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Выйти" }));
    expect(callsOf("accounts_logout")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(storedDrafts()).toEqual({});
    logout.reject(new Error("offline"));
    await settle();
    expect(composer().value).toBe("before logout");
    const channel = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
    channel.onmessage?.([{ account: "42", event: { type: "message", message: makeMessage(987, { peerId: 7, text: "back online" }) } }]);
    await settle();
    expect(document.querySelector(".chat")?.textContent).toContain("back online");
    typeComposer("after failed logout");
    await vi.advanceTimersByTimeAsync(500);
    expect(storedDrafts()).toEqual({ "42:7": "after failed logout" });
  });

  it("saves the last keystrokes under the old slot before a quick account switch", async () => {
    mountMain();
    stubCommand("accounts_list", () => [
      { ...me, userId: 42, slot: "42", unread: 0, online: true },
      { ...me, name: "Bob", userId: 777, slot: "777", unread: 0, online: true },
    ]);
    stubCommand("accounts_switch", () => ({ stage: "ready", me: { ...me, id: 777 } }));
    await settle();
    await openChat("Alice");
    typeComposer("unsaved local text");
    await fireEvent.click(document.querySelector('button[aria-label="Меню"]')!);
    await settle();
    await fireEvent.click(document.querySelector('.account[title="Bob"] .account-switch')!);
    await settle();
    expect(callsOf("accounts_switch")).toHaveLength(1);
    expect(storedDrafts()).toEqual({ "42:7": "unsaved local text" });
  });

  it("fills an untouched open composer from a late cloud draft and keeps it on navigation", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const snapshot = deferredInvoke("get_cloud_drafts");
    mountMain();
    await settle();
    await openChat("Alice");
    snapshot.resolve([{ peerId: 7, text: "late remote" }]);
    await settle();
    expect(composer().value).toBe("late remote");
    await openChat("Bob");
    await vi.advanceTimersByTimeAsync(1600);
    expect(storedDrafts()).toEqual({ "42:7": "late remote" });
    expect(callsOf("save_cloud_draft")).toHaveLength(0);
  });

  it("keeps typing and a deliberate clear ahead of a late cloud snapshot", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const snapshot = deferredInvoke("get_cloud_drafts");
    mountMain();
    await settle();
    await openChat("Alice");
    typeComposer("local");
    typeComposer("");
    snapshot.resolve([{ peerId: 7, text: "late remote" }]);
    await settle();
    expect(composer().value).toBe("");
    await vi.advanceTimersByTimeAsync(500);
    expect(storedDrafts()).toEqual({});
  });

  it("publishes cloud drafts once per batch and ignores repeats, other slots and the open composer", async () => {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify({ "55:9": "other account" }));
    mountMain();
    await settle();
    await openChat("Alice");
    const channel = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
    const draft = (peerId: number, text: string, topicId: number | null = null, account = "42") =>
      ({ account, event: { type: "draft", peerId, text, topicId, date: 5 } });
    const write = vi.spyOn(localStorage, "setItem");
    try {
      channel.onmessage?.([
        draft(7, "open"), draft(7, "topic", 17), draft(9, "first"), draft(9, " last "),
        draft(9, "other slot", null, "55"), draft(9, "remove", 3), draft(9, "  ", 3),
      ]);
      channel.onmessage?.([draft(9, " last "), draft(7, "topic", 17), draft(9, "", 3)]);
      expect(write.mock.calls.filter(([key]) => key === DRAFTS_KEY)).toHaveLength(1);
      expect(storedDrafts()).toEqual({ "55:9": "other account", "42:7:17": "topic", "42:9": " last " });
      expect(composer().value).toBe("");
    } finally {
      write.mockRestore();
    }
  });

  it("does not revive a draft cleared by a live event while its cloud snapshot loads", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const snapshot = deferredInvoke("get_cloud_drafts");
    mountMain();
    await settle();
    expect(callsOf("get_cloud_drafts")).toHaveLength(1);
    const channel = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
    channel.onmessage?.([{ account: "42", event: { type: "draft", peerId: 9, text: "", date: 5 } }]);
    snapshot.resolve([{ peerId: 9, text: "old" }, { peerId: 7, text: "untouched" }]);
    await settle();
    expect(storedDrafts()).toEqual({ "42:7": "untouched" });
  });

  it("keeps chat A's draft under A's key when the switch happens before the debounce", async () => {
    mountMain();
    await settle();

    await openChat("Alice");
    typeComposer("draft a");
    // Still inside the 400 ms debounce: the flush happens on unmount, AFTER
    // open() already pointed the mutable chatSlot/chatPeer at Bob.
    await openChat("Bob");

    expect(storedDrafts()["42:7"]).toBe("draft a");
    expect(storedDrafts()["42:9"]).toBeUndefined();
    // Bob's composer must not inherit Alice's unsent text.
    expect(composer().value).toBe("");
  });

  it("restores the draft when switching back to the original chat", async () => {
    mountMain();
    await settle();

    await openChat("Alice");
    typeComposer("draft a");
    await openChat("Bob");
    await openChat("Alice");

    expect(composer().value).toBe("draft a");
  });
});
