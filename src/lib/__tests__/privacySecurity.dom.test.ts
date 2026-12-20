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
    stubCommand("patch_account_privacy", () => updated);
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
    expect(callsOf("patch_account_privacy")).toHaveLength(1);
    expect(callsOf("patch_account_privacy")[0].args[0]).toMatchObject({
      slot: "101", patch: { markReadAfterSend: true },
    });

    const pinInput = container.querySelector('input[placeholder="4–32 символа"]') as HTMLInputElement;
    await fireEvent.input(pinInput, { target: { value: "2468" } });
    await fireEvent.click(getByText("Сохранить"));
    expect(callsOf("security_set_pin")).toHaveLength(1);
  });

  it("keeps newer account settings when an earlier profile write fails", async () => {
    const request = deferredInvoke("patch_account_privacy");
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

  it("shows loading state when privacy is null and previews exact diff before resetting account override", async () => {
    const loading = render(PrivacySecuritySection, {
      props: { privacy: null, activeSlot: "101", section: "ghost" },
    });
    expect(loading.getByRole("status").textContent).toContain("Проверяем…");
    loading.unmount();

    stubCommand("clear_account_privacy", () => makeSettings({ ghostRead: false }));
    const view = render(PrivacySecuritySection, {
      props: {
        privacy: makeSettings({
          ghostRead: false,
          ghostTyping: true,
          accountPrivacy: {
            "101": {
              ghostRead: true,
              ghostTyping: true,
              ghostOnline: false,
              markReadAfterSend: false,
              saveDeleted: true,
              saveTtl: false,
              cacheRemovedChats: false,
              spoilerChatIds: [12, 34],
            },
          },
        }),
        activeSlot: "101",
        section: "ghost",
      },
    });
    await Promise.resolve();
    await fireEvent.click(view.getByRole("button", { name: "Вернуть «По умолчанию»" }));
    expect(callsOf("clear_account_privacy")).toHaveLength(0);
    const confirmRegion = view.getByRole("region", { name: "Подтверждение возврата к настройкам по умолчанию" });
    expect(confirmRegion.textContent).toContain("Скрывать прочтение: вкл → выкл");
    expect(confirmRegion.textContent).toContain("Сохранять удалённые сообщения: вкл → выкл");
    expect(confirmRegion.textContent).toContain("Исключения по спойлер-чатам (2) сохранятся.");

    // Cancel does not call IPC.
    await fireEvent.click(view.getByRole("button", { name: "Отмена" }));
    expect(callsOf("clear_account_privacy")).toHaveLength(0);

    // Confirm calls clear_account_privacy.
    await fireEvent.click(view.getByRole("button", { name: "Вернуть «По умолчанию»" }));
    await fireEvent.click(view.getByRole("button", { name: "Подтвердить возврат" }));
    expect(callsOf("clear_account_privacy")).toHaveLength(1);
    expect(callsOf("clear_account_privacy")[0].args[0]).toEqual({ slot: "101" });
  });

  it("locks all account privacy fields while clear_account_privacy is in flight and delivers onprivacyUpdated after unmount", async () => {
    const request = deferredInvoke<ReturnType<typeof makeSettings>>("clear_account_privacy");
    const onprivacyUpdated = vi.fn();
    const onbusyFieldsChange = vi.fn();
    const onbusySlotChange = vi.fn();

    const view = render(PrivacySecuritySection, {
      props: {
        privacy: makeSettings({
          revision: 1,
          accountPrivacy: {
            "101": {
              ghostRead: true,
              ghostTyping: false,
              ghostOnline: false,
              markReadAfterSend: true,
              saveDeleted: true,
              saveTtl: false,
              cacheRemovedChats: false,
              spoilerChatIds: [],
            },
          },
        }),
        activeSlot: "101",
        section: "ghost",
        onprivacyUpdated,
        onbusyFieldsChange,
        onbusySlotChange,
      },
    });
    await Promise.resolve();

    await fireEvent.click(view.getByRole("button", { name: "Вернуть «По умолчанию»" }));
    await fireEvent.click(view.getByRole("button", { name: "Подтвердить возврат" }));

    expect(onbusySlotChange).toHaveBeenCalledWith("101", true);
    expect(onbusyFieldsChange).toHaveBeenCalledWith(
      "101",
      expect.arrayContaining([
        "ghostRead",
        "ghostTyping",
        "ghostOnline",
        "markReadAfterSend",
        "saveDeleted",
        "saveTtl",
        "cacheRemovedChats",
      ]),
      true,
    );
    const checkboxes = [...view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(checkboxes.length).toBeGreaterThanOrEqual(7);
    expect(checkboxes.every((cb) => cb.disabled)).toBe(true);

    // Unmount mid-flight; confirmed AppSettings must still reach parent callback.
    view.unmount();
    const updated = makeSettings({ revision: 2, accountPrivacy: {} });
    request.resolve(updated);
    await waitFor(() => expect(onprivacyUpdated).toHaveBeenCalledWith(updated));
    expect(onbusySlotChange).toHaveBeenCalledWith("101", false);
  });
});
