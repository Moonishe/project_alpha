import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Main from "../Main.svelte";
import { closeMenu } from "../../lib/menu.svelte";
import { clearToast } from "../../lib/notify.svelte";
import { loadSettings, saveCommandOverrides, settings } from "../../lib/settings.svelte";
import { makeDialog, makeSettings } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { stubCommand } from "../../lib/test-setup/tauri";

const SETTINGS_KEY = "project_alpha.settings";
const alice = { id: 42, name: "Alice", username: null, phone: null, photoId: null };
const bob = { id: 777, name: "Bob", username: null, phone: null, photoId: null };

let originalStreamerMode: boolean;

beforeEach(() => {
  originalStreamerMode = settings.streamerMode;
  localStorage.clear();
  saveCommandOverrides({});
  settings.streamerMode = false;
  const dialogs = [makeDialog({ id: 7, title: "Chat Seven" }), makeDialog({ id: 9, title: "Chat Nine" })];
  stubCommand("get_settings", makeSettings());
  stubCommand("set_setting", ([payload]: any) => makeSettings({ [payload.key]: payload.value }));
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => [alice, bob].map((me) => ({
    ...me, slot: String(me.id), userId: me.id, unread: 0, online: true,
  })));
  stubCommand("accounts_switch", ([payload]: any) => ({
    stage: "ready", me: payload.slot === "42" ? alice : bob,
  }));
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  clearToast();
  closeMenu();
  cleanup();
  saveCommandOverrides({});
  settings.streamerMode = originalStreamerMode;
});

async function mountMain() {
  const view = render(Main, { props: { me: alice, onstate: vi.fn() } });
  await settle(12);
  return view;
}

async function openCommandsSettings(container: HTMLElement) {
  await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
  await settle(6);
  const settingsBtn = await screen.findByRole("button", { name: "Настройки" });
  await fireEvent.click(settingsBtn);
  await vi.dynamicImportSettled();
  await settle(12);

  let editor = container.querySelector<HTMLElement>(".command-editor");
  if (!editor) {
    // Open the Interface section, then the "interface-gestures" accordion card.
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    const interfaceTab = buttons.find((b) => /интерфейс/i.test(b.textContent ?? ""));
    if (interfaceTab) {
      await fireEvent.click(interfaceTab);
      await settle(8);
    }
    const gesturesToggle = [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find((b) =>
      /жест/i.test(b.textContent ?? ""),
    );
    if (gesturesToggle) {
      await fireEvent.click(gesturesToggle);
      await settle(8);
    }
    editor = container.querySelector<HTMLElement>(".command-editor");
  }
  return editor;
}

function dispatchKey(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  // happy-dom falsely reports AltGraph whenever altKey is true on synthetic KeyboardEvents.
  Object.defineProperty(event, "getModifierState", { value: () => false });
  target.dispatchEvent(event);
}

describe("Main command overrides wiring & persistence (A4)", () => {
  it("persists assign, disable, and group reset through SettingsModal without demo mode", async () => {
    const { container } = await mountMain();
    const editor = await openCommandsSettings(container);
    expect(editor).not.toBeNull();
    // Real persistence is wired, so demo-mode banner must NOT be shown.
    expect(editor!.querySelector('[data-demo-mode="true"]')).toBeNull();

    // Disable `privacy.toggle` ("Режим приватности") via its Disable button.
    const privacyRow = [...editor!.querySelectorAll<HTMLElement>(".command-row")].find((el) =>
      el.textContent?.includes("Режим приватности"),
    );
    expect(privacyRow).toBeTruthy();
    const disableBtn = [...privacyRow!.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      /отключить/i.test(b.textContent ?? ""),
    );
    expect(disableBtn).toBeTruthy();
    await fireEvent.click(disableBtn!);
    await settle(6);

    expect(settings.commandOverrides["privacy.toggle"]).toBeNull();
    const storedAfterDisable = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
    expect(storedAfterDisable.commandOverrides["privacy.toggle"]).toBeNull();

    // Assign Alt+Shift+P to `privacy.toggle` via key capture.
    const freshPrivacyRow = [...editor!.querySelectorAll<HTMLElement>(".command-row")].find((el) =>
      el.textContent?.includes("Режим приватности"),
    )!;
    const assignBtn = [...freshPrivacyRow.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      /клавиш|назнач/i.test(b.textContent ?? ""),
    )!;
    await fireEvent.click(assignBtn);
    await settle(4);
    expect(editor!.getAttribute("data-command-capturing")).toBe("true");
    dispatchKey(window, { code: "KeyP", key: "P", altKey: true, shiftKey: true });
    await settle(6);

    expect(settings.commandOverrides["privacy.toggle"]).toEqual([
      { kind: "key", code: "KeyP", alt: true, shift: true },
    ]);

    // Close and reopen Settings: assigned override must still be persisted.
    await fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    await settle(8);
    const reopened = await openCommandsSettings(container);
    expect(reopened).not.toBeNull();
    expect(settings.commandOverrides["privacy.toggle"]).toEqual([
      { kind: "key", code: "KeyP", alt: true, shift: true },
    ]);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").commandOverrides["privacy.toggle"]).toEqual([
      { kind: "key", code: "KeyP", alt: true, shift: true },
    ]);

    // Group reset restores defaults for `app` group.
    const groupSelect = reopened!.querySelector<HTMLSelectElement>("select");
    if (groupSelect) {
      await fireEvent.change(groupSelect, { target: { value: "app" } });
      await settle(4);
      const resetGroupBtn = [...reopened!.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        /сбросить группу/i.test(b.textContent ?? ""),
      );
      if (resetGroupBtn) {
        await fireEvent.click(resetGroupBtn);
        await settle(6);
        expect(settings.commandOverrides["privacy.toggle"]).toBeUndefined();
      }
    }
  });

  it("blocks reserved command conflicts and leaves persisted overrides unchanged", async () => {
    const { container } = await mountMain();
    const editor = await openCommandsSettings(container);
    expect(editor).not.toBeNull();

    const privacyRow = [...editor!.querySelectorAll<HTMLElement>(".command-row")].find((el) =>
      el.textContent?.includes("Режим приватности"),
    )!;
    const assignBtn = [...privacyRow.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      /клавиш|назнач/i.test(b.textContent ?? ""),
    )!;
    await fireEvent.click(assignBtn);
    await settle(4);
    dispatchKey(window, { code: "KeyW", key: "w", ctrlKey: true });
    await settle(6);

    expect(editor!.textContent).toContain("Конфликт");
    expect(settings.commandOverrides["privacy.toggle"]).toBeUndefined();
  });

  it("rolls back draft and shows an error when persisting commandOverrides fails", async () => {
    const { container } = await mountMain();
    const editor = await openCommandsSettings(container);
    expect(editor).not.toBeNull();

    const spy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      const privacyRow = [...editor!.querySelectorAll<HTMLElement>(".command-row")].find((el) =>
        el.textContent?.includes("Режим приватности"),
      )!;
      const disableBtn = [...privacyRow.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
        /отключить/i.test(b.textContent ?? ""),
      )!;
      await fireEvent.click(disableBtn);
      await settle(6);

      expect(spy).toHaveBeenCalled();
      expect(settings.commandOverrides["privacy.toggle"]).toBeUndefined();
      expect(editor!.textContent).toMatch(/Не удалось сохранить|QuotaExceededError/i);
    } finally {
      spy.mockRestore();
    }
  });

  it("preserves commandOverrides across account switch and simulated restart, failing safely on corrupt JSON", async () => {
    saveCommandOverrides({
      "privacy.toggle": [{ kind: "key", code: "KeyP", alt: true, shift: true }],
      "quick-switcher.toggle": null,
    });
    const { container } = await mountMain();

    // Switch account 42 -> 777: overrides remain intact.
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle(6);
    await fireEvent.click(container.querySelector('.account[title="Bob"] .account-switch')!);
    await settle(12);
    expect(settings.commandOverrides["privacy.toggle"]).toEqual([
      { kind: "key", code: "KeyP", alt: true, shift: true },
    ]);
    expect(settings.commandOverrides["quick-switcher.toggle"]).toBeNull();

    // Simulate app restart by re-parsing persisted localStorage via loadSettings()
    // without calling vi.resetModules(), which would split the Svelte runtime across
    // statically imported Main and lazily imported SettingsModal.
    const restarted = loadSettings();
    expect(restarted.commandOverrides["privacy.toggle"]).toEqual([
      { kind: "key", code: "KeyP", alt: true, shift: true },
    ]);
    expect(restarted.commandOverrides["quick-switcher.toggle"]).toBeNull();

    // Corrupt commandOverrides fails safely to {}.
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ commandOverrides: { "unknown.cmd": "bad" } }));
    const recovered = loadSettings();
    expect(recovered.commandOverrides).toEqual({});
  });

  it("dispatches rebound shortcuts, ignores disabled defaults, and yields during command capture", async () => {
    saveCommandOverrides({
      "privacy.toggle": [{ kind: "key", code: "KeyP", alt: true, shift: true }],
      "quick-switcher.toggle": null,
    });
    await mountMain();

    // Old default Ctrl+Shift+P must NOT toggle streamer mode once rebound.
    await fireEvent.keyDown(window, { code: "KeyP", key: "P", ctrlKey: true, shiftKey: true });
    await settle(4);
    expect(settings.streamerMode).toBe(false);

    // While capturing a shortcut, even the new binding must NOT fire app actions.
    const marker = document.createElement("div");
    marker.setAttribute("data-command-capturing", "true");
    document.body.append(marker);
    try {
      dispatchKey(window, { code: "KeyP", key: "P", altKey: true, shiftKey: true });
      await settle(4);
      expect(settings.streamerMode).toBe(false);
    } finally {
      marker.remove();
    }

    // Outside capture, new Alt+Shift+P toggles streamer mode.
    dispatchKey(window, { code: "KeyP", key: "P", altKey: true, shiftKey: true });
    await settle(4);
    expect(settings.streamerMode).toBe(true);

    // Disabled quick-switcher.toggle must NOT open on Ctrl+/ or Ctrl+Shift+K.
    await fireEvent.keyDown(window, { code: "Slash", key: "/", ctrlKey: true });
    await fireEvent.keyDown(window, { code: "KeyK", key: "K", ctrlKey: true, shiftKey: true });
    await settle(6);
    expect(document.querySelector(".qs-modal, .quick-switcher")).toBeNull();
  });
});
