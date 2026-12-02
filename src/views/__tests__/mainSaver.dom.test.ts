import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { fireEvent, render, screen, within } from "@testing-library/svelte";
import Main from "../Main.svelte";
import { makeSettings } from "../../lib/test-setup/fixtures";
import { deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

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
  await fireEvent.click(screen.getByRole("button", { name: "Экономия памяти" }));
  const dialog = await screen.findByRole("dialog", { name: "Экономия памяти" }, { timeout: 4000 });
  return within(dialog).getByRole("checkbox", {
    name: /Неактивные аккаунты/,
  }) as HTMLInputElement;
}

describe("lazy account setting", () => {
  it("shows the saved value when opening the memory saver", async () => {
    stubCommand("get_settings", () => makeSettings({ lazyAccounts: true }));
    mountMain();
    expect((await openSaver()).checked).toBe(true);
  });

  it("restores the checkbox after a rejected write", async () => {
    stubCommand("get_settings", () => makeSettings());
    const write = deferredInvoke("set_setting");
    mountMain();
    const checkbox = await openSaver();
    await fireEvent.click(checkbox);
    write.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await vi.waitFor(() => expect(checkbox.checked).toBe(false));
    expect(screen.getByRole("status")).toBeTruthy();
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
    expect(screen.getByRole("status")).toBeTruthy();
  });
});
