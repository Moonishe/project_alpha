import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import App from "../../App.svelte";
import { accountJobIsCurrent, getCurrentAccountSlot, startAccountJob } from "../../lib/ipc";
import { pluginEngine } from "../../lib/plugins/engine.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

const alice = { id: 42, name: "Alice", username: null, phone: null, photoId: null };
const bob = { ...alice, name: "Bob", id: 777 };
const accounts = [alice, bob].map((user) => ({
  ...user, slot: String(user.id), userId: user.id, unread: 0, online: true,
}));

async function openDrawer(withDraft = false) {
  const dialogs = [makeDialog({ id: 7, title: "Test" })];
  stubCommand("accounts_list", accounts);
  stubCommand("cached_dialogs", dialogs);
  stubCommand("load_dialogs", { dialogs, start: 0, done: true, resync_id: 1 });
  stubCommand("folders", []);
  const onstate = vi.fn();
  const view = render(Main, { props: { me: alice, onstate } });
  await settle();
  if (withDraft) {
    await fireEvent.click(document.querySelector("button.dialog")!);
    await settle();
    const composer = document.querySelector<HTMLTextAreaElement>("footer textarea")!;
    composer.value = "last keystroke";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
  }
  await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
  await settle();
  return {
    onstate,
    unmount: view.unmount,
    add: screen.getByRole("button", { name: "Добавить аккаунт" }) as HTMLButtonElement,
    change: document.querySelector<HTMLButtonElement>('.account[title="Bob"] .account-switch')!,
    leave: document.querySelector<HTMLButtonElement>('.account[title="Alice"] .account-leave')!,
  };
}

describe("Main account handoff", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("resumes exactly one plugin session for the old account when an added login is cancelled", async () => {
    let adding = false;
    const ready = { stage: "ready", me: alice };
    stubCommand("get_state", ready);
    stubCommand("accounts_list", accounts);
    stubCommand("accounts_adding", () => adding);
    stubCommand("accounts_add", () => {
      adding = true;
      return { stage: "needPhone" };
    });
    stubCommand("accounts_cancel_add", () => {
      adding = false;
      return ready;
    });
    stubCommand("cached_dialogs", []);
    stubCommand("load_dialogs", { dialogs: [], start: 0, done: true, resync_id: 1 });
    stubCommand("folders", []);
    const init = vi.spyOn(pluginEngine, "init");
    const reset = vi.spyOn(pluginEngine, "reset");
    render(App);
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle();
    expect(init).toHaveBeenCalledOnce();
    await fireEvent.click(screen.getByRole("button", { name: "Добавить аккаунт" }));
    await settle();
    expect(reset).toHaveBeenCalledOnce();
    expect(init).toHaveBeenCalledOnce();
    expect(accountJobIsCurrent(startAccountJob())).toBe(false);
    await fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    await settle();
    expect(screen.getByRole("button", { name: "Меню" })).toBeTruthy();
    expect(init).toHaveBeenCalledTimes(2);
    expect(accountJobIsCurrent(startAccountJob("42"))).toBe(true);
  });

  it("resumes plugins without clearing the current chat if add returns the same account", async () => {
    const pending = deferredInvoke("accounts_add");
    const { add, onstate } = await openDrawer(true);
    const init = vi.spyOn(pluginEngine, "init");
    add.click();
    pending.resolve({ stage: "ready", me: alice });
    await settle();
    expect(onstate).toHaveBeenCalledExactlyOnceWith({ stage: "ready", me: alice });
    expect(init).toHaveBeenCalledOnce();
    expect(document.querySelector<HTMLTextAreaElement>("footer textarea")?.value).toBe("last keystroke");
  });

  it("serializes add, switch and logout from the very first click and allows retry after failure", async () => {
    const pending = deferredInvoke("accounts_add");
    const { add, change, leave, onstate } = await openDrawer();
    add.click();
    add.click();
    change.click();
    leave.click();
    await settle();
    expect(callsOf("accounts_add")).toHaveLength(1);
    expect(callsOf("accounts_switch")).toHaveLength(0);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect([add, change, leave].every((button) => button.disabled)).toBe(true);
    pending.reject(new Error("offline"));
    await settle();
    expect(onstate).not.toHaveBeenCalled();
    expect([add, change, leave].some((button) => button.disabled)).toBe(false);
    stubCommand("accounts_add", { stage: "needPhone" });
    add.click();
    await settle();
    expect(onstate).toHaveBeenCalledExactlyOnceWith({ stage: "needPhone" });
  });

  it("pauses plugins and persists the current draft before opening a new login", async () => {
    const pending = deferredInvoke("accounts_add");
    const { add, onstate } = await openDrawer(true);
    const reset = vi.spyOn(pluginEngine, "reset");
    const init = vi.spyOn(pluginEngine, "init");
    add.click();
    expect(reset).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem("project_alpha.drafts") ?? "{}")["42:7"]).toBe("last keystroke");
    pending.resolve({ stage: "needPhone" });
    await settle();
    expect(onstate).toHaveBeenCalledExactlyOnceWith({ stage: "needPhone" });
    expect(init).not.toHaveBeenCalled();
    expect(accountJobIsCurrent(startAccountJob())).toBe(false);
  });

  it("restores the old plugin session after a failed add", async () => {
    const pending = deferredInvoke("accounts_add");
    const { add } = await openDrawer();
    const init = vi.spyOn(pluginEngine, "init");
    add.click();
    pending.reject(new Error("offline"));
    await settle();
    expect(init).toHaveBeenCalledOnce();
    expect(document.querySelector("button.dialog")?.textContent).toContain("Test");
    expect(accountJobIsCurrent(startAccountJob("42"))).toBe(true);
  });

  it("ignores late add completion after the view was destroyed", async () => {
    const pending = deferredInvoke("accounts_add");
    const { add, onstate, unmount } = await openDrawer();
    add.click();
    unmount();
    pending.resolve({ stage: "needPhone" });
    await settle();
    expect(onstate).not.toHaveBeenCalled();
  });

  it("uses the actual ready user returned by a switch when a temporary slot is adopted", async () => {
    const pending = deferredInvoke("accounts_switch");
    const { change } = await openDrawer();
    change.click();
    pending.resolve({ stage: "ready", me: { ...bob, id: 912 } });
    await settle();
    expect(getCurrentAccountSlot()).toBe("912");
  });

  it("keeps account jobs paused and skips loading dialogs when switching to an unfinished login", async () => {
    const pending = deferredInvoke("accounts_switch");
    const { change } = await openDrawer();
    const pages = callsOf("load_dialogs").length;
    change.click();
    pending.resolve({ stage: "needPhone" });
    await settle();
    expect(accountJobIsCurrent(startAccountJob())).toBe(false);
    expect(callsOf("load_dialogs")).toHaveLength(pages);
  });
});
