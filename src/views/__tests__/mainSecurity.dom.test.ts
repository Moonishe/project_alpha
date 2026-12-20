import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import { _resetPasscodeBackendCacheForTest } from "../../lib/passcode";
import { contextMenu, openMenu } from "../../lib/menu.svelte";
import { showHoldDescription, holdDescriptionState } from "../../lib/holdDescriptionState.svelte";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

function stubBaseMain() {
  const dialogs = [makeDialog({ id: 7, title: "Secret Chat" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
}

beforeEach(() => {
  localStorage.clear();
  _resetPasscodeBackendCacheForTest();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Main security: cold-start passcode gate and panic-PIN unlock", () => {
  it("curtains UI and delays startup hydration in Tauri runtime until syncPasscodeWithBackend resolves", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    stubBaseMain();
    const statusDeferred = deferredInvoke("app_passcode_status");
    stubCommand("get_cloud_drafts", () => []);
    stubCommand("stories_list", () => []);

    render(Main, { props: { me, onstate: vi.fn(), initialUnlocked: false } });
    await settle();

    // While passcode check is pending, surface must be curtained and inert,
    // and sensitive startup hydration must NOT have fired yet.
    const layout = document.querySelector(".layout");
    const overlaysRoot = document.querySelector(".app-overlays-root");
    expect(layout?.hasAttribute("inert")).toBe(true);
    expect(overlaysRoot?.hasAttribute("inert")).toBe(true);
    expect(document.querySelector(".security-curtain")).not.toBeNull();
    expect(callsOf("get_cloud_drafts")).toHaveLength(0);
    expect(callsOf("stories_list")).toHaveLength(0);

    // Resolving passcode as enabled locks the app without firing hydration.
    statusDeferred.resolve({
      enabled: true,
      hasPanicCode: true,
      autoLockMinutes: 0,
      cooldownRemainingSec: 0,
      failedAttempts: 0,
      corrupt: false,
    });
    await settle();

    expect(document.querySelector(".lock-overlay")).not.toBeNull();
    expect(callsOf("get_cloud_drafts")).toHaveLength(0);
    expect(callsOf("stories_list")).toHaveLength(0);
  });

  it("keeps lock/curtain active during panic unlock until cleanup IPC finishes and surfaces errors", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    stubBaseMain();
    localStorage.setItem("project_alpha.drafts", JSON.stringify({ "42:7": "sensitive draft" }));
    stubCommand("app_passcode_status", () => ({
      enabled: true,
      hasPanicCode: true,
      autoLockMinutes: 0,
      cooldownRemainingSec: 0,
      failedAttempts: 0,
      corrupt: false,
    }));
    stubCommand("app_passcode_lock", () => undefined);
    stubCommand("app_passcode_verify", () => ({
      outcome: "panic",
      cooldownRemainingSec: 0,
      failedAttempts: 0,
    }));
    stubCommand("security_status", () => ({
      hasPin: true,
      hasPanicPin: true,
      revealed: true,
      hiddenSlots: ["999"],
      safeSlot: "42",
      autoHideTimeoutSec: 0,
      hideNotifications: true,
      hideSettingsWhenMasked: true,
    }));
    const clearCacheDeferred = deferredInvoke("clear_cache");
    const wipeSlotDeferred = deferredInvoke("secret_wipe_slot");
    const lockHiddenDeferred = deferredInvoke("security_lock_hidden");
    stubCommand("get_state", () => ({ stage: "ready", me }));

    render(Main, { props: { me, onstate: vi.fn(), initialUnlocked: false } });
    await settle();

    // Open a ContextMenu and HoldDescriptionPopover before panic unlock to verify dismissal.
    openMenu(new MouseEvent("contextmenu", { clientX: 10, clientY: 10 }), [
      { label: "Test", action: () => {} },
    ]);
    showHoldDescription({
      text: "desc",
      rect: { left: 0, top: 0, width: 10, height: 10, bottom: 10, right: 10 },
    });
    flushSync();

    const pinInput = screen.getByPlaceholderText("Код-пароль");
    await fireEvent.input(pinInput, { target: { value: "9999" } });
    await fireEvent.submit(pinInput.closest("form")!);
    await settle();

    // Menus/popovers dismissed immediately, drafts scrubbed, lock/curtain still held while IPC awaits.
    await vi.waitFor(() => expect(callsOf("secret_wipe_slot")).toHaveLength(1));
    expect(contextMenu.items).toHaveLength(0);
    expect(holdDescriptionState.current).toBeNull();
    expect(localStorage.getItem("project_alpha.drafts") ?? "{}").not.toContain("sensitive draft");
    expect(callsOf("clear_cache")).toHaveLength(1);
    expect(document.querySelector(".lock-overlay")).not.toBeNull();
    expect(document.querySelector(".security-curtain")).not.toBeNull();

    clearCacheDeferred.resolve(0);
    await settle();
    // Still locked and security_lock_hidden has NOT even fired yet while secret_wipe_slot is pending.
    expect(callsOf("security_lock_hidden")).toHaveLength(0);
    expect(document.querySelector(".lock-overlay")).not.toBeNull();
    expect(document.querySelector(".security-curtain")).not.toBeNull();

    wipeSlotDeferred.resolve(0);
    await vi.waitFor(() => expect(callsOf("security_lock_hidden")).toHaveLength(1));
    // Still locked while security_lock_hidden is pending.
    expect(document.querySelector(".lock-overlay")).not.toBeNull();
    expect(document.querySelector(".security-curtain")).not.toBeNull();

    // Failing security_lock_hidden must reveal the error + Retry button on the curtain (never fail silently).
    lockHiddenDeferred.reject(new Error("hidden lock failed"));
    await settle();
    expect(document.querySelector(".security-curtain")).not.toBeNull();
    expect(document.body.textContent).toContain("hidden lock failed");
    expect(screen.getByRole("button", { name: "Повторить" })).not.toBeNull();
    expect(document.querySelector(".lock-overlay")).toBeNull();
  });

  it("dismisses ContextMenu and HoldDescriptionPopover when lock activates via shortcut", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    stubBaseMain();
    stubCommand("app_passcode_status", () => ({
      enabled: true,
      hasPanicCode: false,
      autoLockMinutes: 0,
      cooldownRemainingSec: 0,
      failedAttempts: 0,
      corrupt: false,
    }));
    stubCommand("app_passcode_lock", () => undefined);

    render(Main, { props: { me, onstate: vi.fn(), initialUnlocked: true } });
    await settle();

    openMenu(new MouseEvent("contextmenu", { clientX: 20, clientY: 20 }), [
      { label: "Test", action: () => {} },
    ]);
    showHoldDescription({
      text: "desc",
      rect: { left: 0, top: 0, width: 10, height: 10, bottom: 10, right: 10 },
    });
    flushSync();
    expect(contextMenu.items).toHaveLength(1);
    expect(holdDescriptionState.current).not.toBeNull();

    await fireEvent.keyDown(window, { key: "L", code: "KeyL", ctrlKey: true, shiftKey: true });
    await settle();

    expect(document.querySelector(".lock-overlay")).not.toBeNull();
    expect(contextMenu.items).toHaveLength(0);
    expect(holdDescriptionState.current).toBeNull();
  });
});
