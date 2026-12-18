import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import PrivacySecuritySection from "../PrivacySecuritySection.svelte";
import { makeSettings } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";

beforeEach(() => {
  resetTauriMock();
});

afterEach(() => {
  cleanup();
});

describe("PrivacySecuritySection", () => {
  it("saves per-account Ghost Mode profile and configures Rust PIN", async () => {
    const updated = { ...makeSettings(), markReadAfterSend: true };
    stubCommand("set_account_privacy", () => updated);
    stubCommand("security_set_pin", () => ({
      hasPin: true,
      hasPanicPin: false,
      revealed: true,
      hiddenSlots: [],
      safeSlot: null,
      autoHideTimeoutSec: 120,
      hideNotifications: true,
      hideSettingsWhenMasked: true,
    }));

    const onprivacyUpdated = vi.fn();
    const { container, getByText } = render(PrivacySecuritySection, {
      props: {
        privacy: makeSettings(),
        accounts: [
          {
            slot: "101",
            userId: 101,
            name: "Work",
            username: "work",
            phone: null,
            photoId: null,
            unread: 0,
            online: true,
          },
          {
            slot: "202",
            userId: 202,
            name: "Personal",
            username: "personal",
            phone: null,
            photoId: null,
            unread: 0,
            online: true,
          },
        ],
        activeSlot: "101",
        onprivacyUpdated,
      },
    });

    await Promise.resolve();
    const readAfterSend = [...container.querySelectorAll("label.pref-row")].find((el) =>
      el.textContent?.includes("Читать после отправки"),
    )?.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(readAfterSend).toBeTruthy();
    await fireEvent.click(readAfterSend);
    expect(callsOf("set_account_privacy")).toHaveLength(1);
    expect(callsOf("set_account_privacy")[0].args[0]).toMatchObject({
      slot: "101", field: "markReadAfterSend", profile: { markReadAfterSend: true },
    });

    const pinInput = container.querySelector('input[placeholder="4–32 символа"]') as HTMLInputElement;
    await fireEvent.input(pinInput, { target: { value: "2468" } });
    await fireEvent.click(getByText("Сохранить"));
    expect(callsOf("security_set_pin")).toHaveLength(1);
  });

  it("keeps newer account settings when an earlier profile write fails", async () => {
    const request = deferredInvoke("set_account_privacy");
    const view = render(PrivacySecuritySection, {
      props: { privacy: makeSettings({ revision: 1 }), activeSlot: "101", section: "ghost" },
    });
    const read = view.getByLabelText("Не отправлять прочтения") as HTMLInputElement;
    await fireEvent.click(read);
    expect(read.disabled).toBe(true);
    const newer = makeSettings({ revision: 2, ghostTyping: true, spoilerChatsBySlot: { "101": [42] } });
    await view.rerender({ privacy: newer });
    request.reject(new Error("Storage full"));
    await waitFor(() => expect(read.disabled).toBe(false));
    expect(view.getByRole("alert").textContent).toContain("Storage full");
    expect(read.checked).toBe(false);
    const typing = view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1];
    expect(typing.checked).toBe(true);
    expect(view.container.textContent).toContain("Спойлер-чатов: 1");
  });

  it("supports scoped section rendering and cleans up long account pill labels", async () => {
    const view = render(PrivacySecuritySection, {
      props: {
        privacy: makeSettings(),
        accounts: [
          {
            slot: "303",
            userId: 303,
            name: "VeryLongAccountNameThatShouldTruncateCleanly",
            username: "longuser",
            phone: null,
            photoId: null,
            unread: 0,
            online: true,
          },
        ],
        activeSlot: "303",
        section: "security",
        embedded: true,
      },
    });
    await Promise.resolve();
    await tick();
    expect(view.container.textContent).not.toContain("Не отправлять прочтения");
    expect(view.container.querySelector(".sec-check span")?.textContent).toContain("VeryLongAccountName");
  });
});
