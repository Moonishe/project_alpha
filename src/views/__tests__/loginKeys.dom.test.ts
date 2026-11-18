import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Login from "../Login.svelte";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";

describe("Login API-key change confirmation", () => {
  it("confirms before erasing accounts, and cancel changes nothing", async () => {
    stubCommand("clear_keys", () => ({ stage: "needPhone" }));
    const onstate = vi.fn();
    render(Login, { props: { state: { stage: "needPhone" }, onstate } });

    const change = screen.getByRole("button", { name: "Сменить ключи API" });
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Opening the confirmation must not touch the backend yet.
    await fireEvent.click(change);
    flushSync();
    const dialog = screen.getByRole("alertdialog");
    expect(callsOf("clear_keys")).toHaveLength(0);

    // Cancelling leaves every account intact.
    await fireEvent.click(within(dialog).getByRole("button", { name: "Отмена" }));
    flushSync();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(callsOf("clear_keys")).toHaveLength(0);

    // Confirming runs the destructive command exactly once.
    await fireEvent.click(change);
    flushSync();
    const confirmDialog = screen.getByRole("alertdialog");
    await fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Сменить ключи" }),
    );
    await vi.waitFor(() => expect(callsOf("clear_keys")).toHaveLength(1));
  });
});