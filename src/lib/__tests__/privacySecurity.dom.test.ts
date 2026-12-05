import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import PrivacySecuritySection from "../PrivacySecuritySection.svelte";
import { makeSettings } from "../test-setup/fixtures";
import { callsOf, resetTauriMock, stubCommand } from "../test-setup/tauri";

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

    const pinInput = container.querySelector('input[placeholder="4–32 символа"]') as HTMLInputElement;
    await fireEvent.input(pinInput, { target: { value: "2468" } });
    await fireEvent.click(getByText("Сохранить"));
    expect(callsOf("security_set_pin")).toHaveLength(1);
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
