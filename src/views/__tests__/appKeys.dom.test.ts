import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import App from "../../App.svelte";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import { makeSettings } from "../../lib/test-setup/fixtures";

afterEach(() => {
  cleanup();
});

describe("App startup API-key change confirmation (N-08)", () => {
  it("confirms before clearing keys, and cancel changes nothing", async () => {
    stubCommand("get_state", () => {
      throw { code: "NETWORK", message: "offline" };
    });
    stubCommand("clear_keys", () => ({ stage: "needKeys" }));
    render(App);
    await settle();

    const change = screen.getByRole("button", { name: "Сменить ключи API" });
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Opening the confirmation must not touch the backend yet.
    await fireEvent.click(change);
    flushSync();
    const dialog = screen.getByRole("alertdialog");
    expect(callsOf("clear_keys")).toHaveLength(0);
    // The warning names the consequence: every local account is erased.
    expect(dialog.textContent).toContain("аккаунты");

    // Cancelling leaves the keys and accounts intact.
    await fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
    flushSync();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsOf("clear_keys")).toHaveLength(0);

    // Confirming runs the destructive command exactly once and lands on Keys.
    await fireEvent.click(change);
    flushSync();
    const confirmDialog = screen.getByRole("alertdialog");
    await fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Сменить ключи" }),
    );
    await vi.waitFor(() => expect(callsOf("clear_keys")).toHaveLength(1));
    await settle();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByPlaceholderText("1234567")).toBeTruthy();
  });
});

describe("App startup proxy fix", () => {
  it("saves a corrected proxy from the startup error screen and retries", async () => {
    let stateCalls = 0;
    stubCommand("get_state", () => {
      stateCalls += 1;
      if (stateCalls === 1) throw { code: "NETWORK", message: "offline" };
      return { stage: "needPhone", phone: "" };
    });
    stubCommand("get_settings", () => makeSettings({ proxyUrl: "bad proxy" }));
    stubCommand("set_proxy", () => makeSettings({ proxyUrl: "socks5://127.0.0.1:9050" }));
    stubCommand("accounts_list", () => []);
    render(App);
    await settle();

    // An invalid saved proxy blocks startup; the field is editable right here.
    const input = screen.getByRole("textbox", { name: "Прокси" }) as HTMLInputElement;
    expect(input.value).toBe("bad proxy");
    await fireEvent.input(input, { target: { value: " 127.0.0.1:9050 " } });
    await fireEvent.click(screen.getByRole("button", { name: "Сохранить прокси" }));
    await settle();

    expect(callsOf("set_proxy")[0].args[0]).toMatchObject({ url: "127.0.0.1:9050" });
    expect(callsOf("get_state").length).toBeGreaterThanOrEqual(2);
    // The retry reached the login screen: the error-only field is gone.
    expect(screen.queryByRole("button", { name: "Сохранить прокси" })).toBeNull();
  });

  it("does not overwrite proxy text typed before the prefill arrives", async () => {
    stubCommand("get_state", () => {
      throw { code: "NETWORK", message: "offline" };
    });
    const settings = deferredInvoke("get_settings");
    render(App);
    await settle();

    const input = screen.getByRole("textbox", { name: "Прокси" }) as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "typed.example:1080" } });
    settings.resolve(makeSettings({ proxyUrl: "saved.example:1080" }));
    await settle();

    expect(input.value).toBe("typed.example:1080");
  });
});