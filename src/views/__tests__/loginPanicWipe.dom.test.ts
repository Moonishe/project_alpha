import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import type { SecurityStatus, UiState } from "../../lib/ipc";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import Login from "../Login.svelte";

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

const maskedStatus: SecurityStatus = {
  hasPin: true,
  hasPanicPin: true,
  revealed: false,
  hiddenSlots: ["secret-1"],
  safeSlot: null,
  autoHideTimeoutSec: 0,
  hideNotifications: true,
  hideSettingsWhenMasked: false,
};

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Login panic wipe failure visibility", () => {
  it("surfaces a visible warning when backend failedSlots or localStorage wipe fails during panic PIN", async () => {
    localStorage.setItem("project_alpha.drafts", JSON.stringify({ "secret-1:10": "secret", "safe-2:10": "keep" }));
    stubCommand("security_status", () => maskedStatus);
    stubCommand("net_status", () => ({
      active: false,
      mode: "direct",
      label: "Direct",
      lastError: null,
    }));
    stubCommand("security_verify_pin", () => ({
      outcome: "panic",
      wipedSlots: ["secret-1"],
      failedSlots: ["secret-2"],
      status: { ...maskedStatus, revealed: false, hiddenSlots: [] },
    }));
    stubCommand("get_state", () => ({
      stage: "needQr",
      token: "<svg></svg>",
      expires: 60,
    } satisfies UiState));

    const setItemSpy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });

    const view = render(Login, {
      props: {
        state: { stage: "needPhone" },
        onstate: (next: UiState) => {
          if (
            next.stage === "needPhone" ||
            next.stage === "needCode" ||
            next.stage === "needPassword" ||
            next.stage === "needQr"
          ) {
            void view.rerender({ state: next, onstate: () => {} });
          }
        },
      },
    });
    await settle();

    const unlockBtn = screen.getByRole("button", { name: /Скрытые аккаунты|Разблокировать/i });
    await fireEvent.click(unlockBtn);
    await settle();

    const pinInput = screen.getByLabelText("Rust PIN-код") as HTMLInputElement;
    await fireEvent.input(pinInput, { target: { value: "9999" } });
    await fireEvent.submit(pinInput.closest("form")!);
    await settle();

    expect(callsOf("security_verify_pin")).toHaveLength(1);
    expect(setItemSpy).toHaveBeenCalled();
    // Survives stage change (needPhone -> needQr) and distinguishes backend vs local failures.
    expect(document.body.textContent).toContain("аккаунты: secret-2");
    expect(document.body.textContent).toContain("локальные данные (1)");
    // Shared drafts key must NOT have been wiped on quota failure.
    expect(localStorage.getItem("project_alpha.drafts")).toContain("safe-2:10");
  });
});
