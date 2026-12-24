import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { fireEvent, render, screen, within } from "@testing-library/svelte";
import Main from "../Main.svelte";
import { makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

function mountMain() {
  stubCommand("cached_dialogs", () => []);
  stubCommand("load_dialogs", () => ({ dialogs: [], done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  return render(Main, { props: { me, onstate: vi.fn() } });
}

async function openSaver() {
  await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
  const drawer = document.querySelector<HTMLElement>(".drawer")!;
  await fireEvent.click(within(drawer).getByRole("button", { name: "Настройки" }));
  const dialog = await screen.findByRole("dialog", { name: "Настройки" }, { timeout: 4000 });
  await fireEvent.click(dialog.querySelector<HTMLButtonElement>("#settings-tab-memory")!);
  return within(dialog).getByRole("checkbox", {
    name: /Неактивные аккаунты/,
  }) as HTMLInputElement;
}

async function openAutostart() {
  await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
  await fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
  const dialog = await screen.findByRole("dialog", { name: "Настройки" }, { timeout: 4000 });
  await fireEvent.click(dialog.querySelector<HTMLButtonElement>("#settings-tab-memory")!);
  const card = dialog.querySelector<HTMLButtonElement>("#acc-trig-memory-launch")!;
  if (card.getAttribute("aria-expanded") !== "true") await fireEvent.click(card);
  return within(dialog).getByRole("checkbox", { name: /Запускать с системой/ }) as HTMLInputElement;
}

async function openPrivacy() {
  await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
  await fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
  const dialog = await screen.findByRole("dialog", { name: "Настройки" }, { timeout: 4000 });
  const get = (name: string) => within(dialog).getByRole("checkbox", { name }) as HTMLInputElement;
  return { read: get("Не отправлять прочтения"), typing: get("Не показывать «печатает…»") };
}

function streamerShortcut() {
  return fireEvent.keyDown(window, { ctrlKey: true, shiftKey: true, key: "P", code: "KeyP" });
}

function toastStatus(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.toast[role="status"]');
}

describe("concurrent settings snapshots", () => {
  it("locks the in-flight field until enable settles, then allows disabling cleanly", async () => {
    stubCommand("get_settings", makeSettings());
    mountMain();
    const { read } = await openPrivacy();
    const enable = deferredInvoke("set_setting");
    // G2: overlapping field lock disables the checkbox while the first write is in flight.
    await fireEvent.click(read);
    expect(read.disabled).toBe(true);
    await fireEvent.click(read);
    expect(callsOf("set_setting")).toHaveLength(1);
    expect(callsOf("set_setting")[0].args[0]).toEqual({ key: "ghostRead", value: true });

    enable.resolve({ ...makeSettings({ ghostRead: true }), revision: 1 });
    await vi.waitFor(() => {
      expect(read.disabled).toBe(false);
      expect(read.checked).toBe(true);
      expect(read.nextElementSibling?.classList.contains("on")).toBe(true);
    });

    const disable = deferredInvoke("set_setting");
    await fireEvent.click(read);
    expect(callsOf("set_setting")).toHaveLength(2);
    expect(callsOf("set_setting")[1].args[0]).toEqual({ key: "ghostRead", value: false });
    disable.resolve({ ...makeSettings(), revision: 2 });
    await vi.waitFor(() => expect(read.nextElementSibling?.classList.contains("on")).toBe(false));
    expect(read.checked).toBe(false);
  });

  it("issues one atomic quick command for every Ghost Mode click, including while a toggle is pending", async () => {
    stubCommand("get_settings", makeSettings());
    mountMain();
    const button = screen.getByRole("button", { name: /Ghost Mode/ });
    await vi.waitFor(() => expect(button.getAttribute("aria-disabled")).not.toBe("true"));
    const enable = deferredInvoke("toggle_account_ghost");
    const disable = deferredInvoke("toggle_account_ghost");
    await fireEvent.click(button);
    await fireEvent.click(button);
    expect(callsOf("get_settings")).toHaveLength(1);
    expect(callsOf("toggle_account_ghost")).toHaveLength(2);
    expect(callsOf("toggle_account_ghost").map((call) => call.args[0])).toEqual([
      { slot: "42" },
      { slot: "42" },
    ]);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect((button as HTMLButtonElement).disabled).toBe(false);

    const account = { ...makeSettings(), spoilerChatIds: [] };

    // Responses may arrive out of order: keep the newer revision and stay busy until both settle.
    disable.resolve({ ...makeSettings({ accountPrivacy: { "42": account } }), revision: 2 });
    await vi.waitFor(() => expect(button.getAttribute("aria-pressed")).toBe("false"));
    expect(button.getAttribute("aria-busy")).toBe("true");

    enable.resolve({ ...makeSettings({ accountPrivacy: { "42": { ...account, ghostRead: true, ghostTyping: true, ghostOnline: true } } }), revision: 1 });
    await vi.waitFor(() => {
      expect(button.getAttribute("aria-pressed")).toBe("false");
      expect(button.getAttribute("aria-busy")).toBeNull();
    });
    expect(toastStatus()?.textContent).toContain("выключен");
  });

  it("clears quick Ghost Mode busy state after rejection and accepts a later click", async () => {
    stubCommand("get_settings", makeSettings());
    mountMain();
    const button = screen.getByRole("button", { name: /Ghost Mode/ }) as HTMLButtonElement;
    await vi.waitFor(() => expect(button.getAttribute("aria-disabled")).not.toBe("true"));

    const failed = deferredInvoke("toggle_account_ghost");
    await fireEvent.click(button);
    expect(callsOf("toggle_account_ghost")).toHaveLength(1);
    expect(button.getAttribute("aria-busy")).toBe("true");

    failed.reject(new Error("offline"));
    await vi.waitFor(() => {
      expect(toastStatus()).toBeTruthy();
      expect(button.getAttribute("aria-busy")).toBeNull();
    });
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).not.toBe("true");

    const retry = deferredInvoke("toggle_account_ghost");
    await fireEvent.click(button);
    expect(callsOf("toggle_account_ghost")).toHaveLength(2);
    expect(button.getAttribute("aria-busy")).toBe("true");

    retry.resolve({
      ...makeSettings({
        accountPrivacy: {
          "42": {
            ghostRead: true,
            ghostTyping: true,
            ghostOnline: true,
            markReadAfterSend: false,
            saveDeleted: false,
            saveTtl: false,
            cacheRemovedChats: false,
            spoilerChatIds: [],
          },
        },
      }),
      revision: 1,
    });
    await vi.waitFor(() => {
      expect(button.getAttribute("aria-pressed")).toBe("true");
      expect(button.getAttribute("aria-busy")).toBeNull();
    });
  });

  it("tracks quick Ghost Mode pending state per slot so Account A never blocks Account B", async () => {
    const alice = { id: 42, name: "Alice", username: null, phone: null, photoId: null };
    const bob = { id: 777, name: "Bob", username: null, phone: null, photoId: null };
    stubCommand("get_settings", makeSettings());
    stubCommand("cached_dialogs", () => []);
    stubCommand("load_dialogs", () => ({ dialogs: [], done: true, start: 0, resync_id: 1 }));
    stubCommand("folders", () => []);
    stubCommand("accounts_list", () => [
      { slot: "42", userId: 42, name: "Alice", username: null, phone: null, photoId: null, unread: 0, online: true },
      { slot: "777", userId: 777, name: "Bob", username: null, phone: null, photoId: null, unread: 0, online: true },
    ]);
    stubCommand("set_active_chat", () => undefined);
    stubCommand("set_unread", () => undefined);
    stubCommand("accounts_switch", (args: unknown[]) => ({
      stage: "ready",
      me: (args[0] as { slot: string }).slot === "42" ? alice : bob,
    }));

    render(Main, { props: { me: alice, onstate: vi.fn() } });
    const btnA = screen.getByRole("button", { name: /Ghost Mode/ }) as HTMLButtonElement;
    await vi.waitFor(() => expect(btnA.getAttribute("aria-disabled")).not.toBe("true"));

    const toggleA = deferredInvoke("toggle_account_ghost");
    await fireEvent.click(btnA);
    expect(callsOf("toggle_account_ghost")).toHaveLength(1);
    expect(callsOf("toggle_account_ghost")[0].args[0]).toEqual({ slot: "42" });
    expect(btnA.getAttribute("aria-busy")).toBe("true");
    expect(btnA.disabled).toBe(false);

    // Switch to Account B via the drawer while Account A's toggle IPC is still pending.
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    const bobRow = await vi.waitFor(() => {
      const el = [...document.querySelectorAll<HTMLElement>(".drawer .account")].find((row) =>
        row.textContent?.includes("Bob"),
      );
      expect(el).toBeTruthy();
      return el!;
    });
    await fireEvent.click(bobRow.querySelector<HTMLButtonElement>(".account-switch")!);
    await vi.waitFor(() => {
      const currentBtn = screen.getByRole("button", { name: /Ghost Mode/ }) as HTMLButtonElement;
      expect(currentBtn).not.toBe(btnA);
    });
    const btnB = screen.getByRole("button", { name: /Ghost Mode/ }) as HTMLButtonElement;
    await vi.waitFor(() => expect(btnB.getAttribute("aria-disabled")).not.toBe("true"));
    expect(btnB.getAttribute("aria-busy")).toBeNull();
    expect(btnB.disabled).toBe(false);

    // Clicking Account B fires immediately without waiting for Account A.
    const toggleB = deferredInvoke("toggle_account_ghost");
    await fireEvent.click(btnB);
    expect(callsOf("toggle_account_ghost")).toHaveLength(2);
    expect(callsOf("toggle_account_ghost")[1].args[0]).toEqual({ slot: "777" });
    expect(btnB.getAttribute("aria-busy")).toBe("true");
    expect(btnB.disabled).toBe(false);

    // Late settlement of Account A must NOT unlock Account B or show a misleading toast for B.
    const toastBeforeA = toastStatus()?.textContent ?? "";
    toggleA.resolve({
      ...makeSettings({
        accountPrivacy: {
          "42": {
            ghostRead: true, ghostTyping: true, ghostOnline: true,
            markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [],
          },
        },
      }),
      revision: 1,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(btnB.getAttribute("aria-busy")).toBe("true");
    expect(btnB.disabled).toBe(false);
    expect(toastStatus()?.textContent ?? "").toBe(toastBeforeA);

    // Settling Account B clears Account B's busy state and updates Account B's button.
    toggleB.resolve({
      ...makeSettings({
        accountPrivacy: {
          "777": {
            ghostRead: true, ghostTyping: true, ghostOnline: true,
            markReadAfterSend: false, saveDeleted: false, saveTtl: false, cacheRemovedChats: false, spoilerChatIds: [],
          },
        },
      }),
      revision: 2,
    });
    await vi.waitFor(() => expect(btnB.getAttribute("aria-pressed")).toBe("true"));
    expect(btnB.getAttribute("aria-busy")).toBeNull();
    expect(btnB.disabled).toBe(false);
  });

  it.each(["proxy", "device"])("keeps a newer %s edit during an earlier save", async (mode) => {
    stubCommand("get_settings", makeSettings());
    mountMain();
    const { read } = await openPrivacy();
    const dialog = read.closest('[role="dialog"]')!;
    const proxy = mode === "proxy";
    const tab = proxy ? "memory" : "account";
    await fireEvent.click(dialog.querySelector<HTMLButtonElement>("#settings-tab-" + tab)!);
    const trigger = dialog.querySelector<HTMLButtonElement>("#acc-trig-" + (proxy ? "memory-network" : "account-device"))!;
    if (trigger.getAttribute("aria-expanded") !== "true") await fireEvent.click(trigger);
    const input = dialog.querySelector<HTMLInputElement>(proxy ? "#proxy-draft-input" : 'input[placeholder="По умолчанию"]')!;
    const write = deferredInvoke(proxy ? "set_proxy" : "set_device_fingerprint");
    const submitted = proxy ? "127.0.0.1:9100" : "First title";
    await fireEvent.input(input, { target: { value: submitted } });
    await fireEvent.click([...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Сохранить")!);
    await fireEvent.input(input, { target: { value: "new draft" } });
    write.resolve({ ...makeSettings(proxy ? { proxyUrl: submitted } : { deviceModel: submitted }), revision: 1 });
    await vi.waitFor(() => expect(toastStatus()?.textContent).toContain("сохран"));
    expect(input.value).toBe("new draft");
  });

  it("shows the committed read switch even if a different write then fails", async () => {
    stubCommand("get_settings", makeSettings());
    mountMain();
    const { read, typing } = await openPrivacy();
    const first = deferredInvoke("set_setting");
    const second = deferredInvoke("set_setting");
    await fireEvent.click(read);
    await fireEvent.click(typing);
    first.resolve({ ...makeSettings({ ghostRead: true }), revision: 1 });
    second.reject({ code: "IO", message: "failed", waitSeconds: null });
    await vi.waitFor(() => expect(typing.checked).toBe(false));
    expect(read.nextElementSibling?.classList.contains("on")).toBe(true);
    expect(screen.getByRole("button", { name: /Ghost Mode/ }).getAttribute("aria-pressed")).toBe("mixed");
  });

  it("uses backend commit order if independent writes execute in reverse order", async () => {
    stubCommand("get_settings", makeSettings());
    mountMain();
    const { read, typing } = await openPrivacy();
    const first = deferredInvoke("set_setting");
    const second = deferredInvoke("set_setting");
    await fireEvent.click(read);
    await fireEvent.click(typing);
    first.resolve({ ...makeSettings({ ghostRead: true, ghostTyping: true }), revision: 2 });
    second.resolve({ ...makeSettings({ ghostTyping: true }), revision: 1 });
    await vi.waitFor(() => expect(typing.nextElementSibling?.classList.contains("on")).toBe(true));
    expect(read.nextElementSibling?.classList.contains("on")).toBe(true);
    expect(read.checked).toBe(true);
  });

  it("keeps privacy in sync when reopening settings while a write is still pending", async () => {
    stubCommand("get_settings", makeSettings());
    mountMain();
    const first = await openPrivacy();
    const write = deferredInvoke("set_setting");
    await fireEvent.click(first.read);
    await fireEvent.click(first.read.closest('[role="dialog"]')!.querySelector<HTMLButtonElement>(".hub-head .sheet-close-btn")!);
    const { read } = await openPrivacy();
    expect(read).not.toBe(first.read);
    write.resolve({ ...makeSettings({ ghostRead: true }), revision: 1 });
    await vi.waitFor(() => expect(read.checked).toBe(true));
  });

  it("keeps the local mask if Windows and the local preference disagree and disable fails", async () => {
    const { settings } = await import("../../lib/settings.svelte");
    const previous = settings.streamerMode;
    settings.streamerMode = true;
    try {
      stubCommand("get_settings", makeSettings({ streamerMode: false }));
      mountMain();
      await vi.waitFor(() => expect(callsOf("get_settings").length).toBeGreaterThan(0));
      const write = deferredInvoke("set_setting");
      await streamerShortcut();
      write.reject(new Error("offline"));
      await vi.waitFor(() => expect(toastStatus()?.textContent).toMatch(/offline|ошиб/i));
      expect(document.documentElement.dataset.streamerMode).toBe("true");
      expect(settings.streamerMode).toBe(true);
    } finally {
      settings.streamerMode = previous;
    }
  });

  it("keeps the saved streamer mask when only the Windows notification cleanup fails", async () => {
    const { settings } = await import("../../lib/settings.svelte");
    const previous = settings.streamerMode;
    settings.streamerMode = false;
    try {
      stubCommand("get_settings", makeSettings());
      mountMain();
      const write = deferredInvoke("set_setting");
      await streamerShortcut();
      expect(document.documentElement.dataset.streamerMode).toBe("true");
      stubCommand("get_settings", { ...makeSettings({ streamerMode: true }), revision: 1 });
      write.reject({ code: "NOTIFICATION_CLEAR_FAILED", message: "failed", waitSeconds: null });
      await vi.waitFor(() => expect(toastStatus()?.textContent).toMatch(/уведомлен|failed/i));
      expect(document.documentElement.dataset.streamerMode).toBe("true");
      expect(settings.streamerMode).toBe(true);
    } finally {
      settings.streamerMode = previous;
    }
  });
});

describe("Windows autostart", () => {
  it.each([true, false])("restores the saved value %s after failure and ignores double clicks", async (initial) => {
    stubCommand("plugin:autostart|is_enabled", () => initial);
    const command = initial ? "plugin:autostart|disable" : "plugin:autostart|enable";
    const write = deferredInvoke<void>(command);
    mountMain();
    const checkbox = await openAutostart();
    expect(checkbox.checked).toBe(initial);
    await fireEvent.click(checkbox);
    checkbox.click();
    expect(callsOf(command)).toHaveLength(1);
    expect(checkbox.disabled).toBe(true);
    expect(checkbox.checked).toBe(!initial);
    expect(checkbox.nextElementSibling?.classList.contains("on")).toBe(!initial);
    write.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await vi.waitFor(() => expect(checkbox.disabled).toBe(false));
    expect(checkbox.checked).toBe(initial);
    expect(checkbox.nextElementSibling?.classList.contains("on")).toBe(initial);
    expect(toastStatus()).toBeTruthy();
  });

  it("keeps a pending write across reopening and rolls back the new checkbox", async () => {
    stubCommand("plugin:autostart|is_enabled", () => false);
    const write = deferredInvoke<void>("plugin:autostart|enable");
    mountMain();
    const first = await openAutostart();
    await fireEvent.click(first);
    await fireEvent.click(first.closest('[role="dialog"]')!.querySelector<HTMLButtonElement>(".hub-head .sheet-close-btn")!);
    expect(first.isConnected).toBe(false);
    const reopened = await openAutostart();
    expect(reopened).not.toBe(first);
    expect(callsOf("plugin:autostart|is_enabled")).toHaveLength(1);
    expect(reopened.disabled).toBe(true);
    expect(reopened.checked).toBe(true);
    write.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await vi.waitFor(() => expect(reopened.disabled).toBe(false));
    expect(reopened.checked).toBe(false);
  });

  it("waits for the Windows value and commits a successful change", async () => {
    const read = deferredInvoke<boolean>("plugin:autostart|is_enabled");
    const write = deferredInvoke<void>("plugin:autostart|disable");
    mountMain();
    const checkbox = await openAutostart();
    expect(checkbox.disabled).toBe(true);
    checkbox.click();
    expect(callsOf("plugin:autostart|enable")).toHaveLength(0);
    read.resolve(true);
    await vi.waitFor(() => expect(checkbox.checked).toBe(true));
    await fireEvent.click(checkbox);
    expect(callsOf("plugin:autostart|disable")).toHaveLength(1);
    write.resolve(undefined);
    await vi.waitFor(() => expect(checkbox.disabled).toBe(false));
    expect(checkbox.checked).toBe(false);
    expect(checkbox.nextElementSibling?.classList.contains("on")).toBe(false);
  });
});

describe("lazy account setting", () => {
  it("shows the saved value when opening the memory saver", async () => {
    stubCommand("get_settings", () => makeSettings({ lazyAccounts: true }));
    mountMain();
    const checkbox = await openSaver();
    expect(checkbox.checked).toBe(true);
    expect(checkbox.closest("label")?.textContent).toContain("сразу");
  });

  it("restores the checkbox after a rejected write", async () => {
    stubCommand("get_settings", () => makeSettings());
    const write = deferredInvoke("set_setting");
    mountMain();
    const checkbox = await openSaver();
    await fireEvent.click(checkbox);
    write.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await vi.waitFor(() => expect(checkbox.checked).toBe(false));
    expect(toastStatus()).toBeTruthy();
  });

  it("restores a privacy checkbox after a rejected write", async () => {
    // Svelte skips `checked` writes when the bound value did not change, and
    // the native box already flipped — the toggle must receive the event so
    // the rejection can put the box back.
    stubCommand("get_settings", () => makeSettings());
    const write = deferredInvoke("set_setting");
    mountMain();
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await fireEvent.click(screen.getByRole("button", { name: "Настройки" }));
    const dialog = await screen.findByRole("dialog", { name: "Настройки" }, { timeout: 4000 });
    const checkbox = within(dialog).getByRole("checkbox", {
      name: "Не отправлять прочтения",
    }) as HTMLInputElement;
    await fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    write.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await vi.waitFor(() => expect(checkbox.checked).toBe(false));
    expect(toastStatus()).toBeTruthy();
  });
});
