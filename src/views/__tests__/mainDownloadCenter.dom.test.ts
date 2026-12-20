import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Main from "../Main.svelte";
import { downloadRegistry } from "../../lib/downloadRegistry.svelte";
import { closeMenu } from "../../lib/menu.svelte";
import { clearToast } from "../../lib/notify.svelte";
import { makeDialog, makeSettings } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { stubCommand } from "../../lib/test-setup/tauri";

const alice = { id: 42, name: "Alice", username: null, phone: null, photoId: null };
const bob = { id: 777, name: "Bob", username: null, phone: null, photoId: null };

beforeEach(() => {
  localStorage.clear();
  downloadRegistry.clearSlot("42");
  downloadRegistry.clearSlot("777");
  const dialogs = [makeDialog({ id: 7, title: "Chat Seven" })];
  stubCommand("get_settings", makeSettings());
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () =>
    [alice, bob].map((me) => ({
      ...me,
      slot: String(me.id),
      userId: me.id,
      unread: 0,
      online: true,
    })),
  );
  stubCommand("accounts_switch", ([payload]: any) => ({
    stage: "ready",
    me: payload.slot === "42" ? alice : bob,
  }));
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
});

afterEach(() => {
  clearToast();
  closeMenu();
  cleanup();
  downloadRegistry.clearSlot("42");
  downloadRegistry.clearSlot("777");
});

async function mountMain() {
  const view = render(Main, { props: { me: alice, onstate: vi.fn() } });
  await settle(12);
  return view;
}

describe("Main DownloadCenterModal integration (Wave B)", () => {
  it("shows active count badge in drawer, opens Download Center, switches tabs, and closes on Escape", async () => {
    const active = downloadRegistry.startDownload({
      slot: "42",
      fileKey: "active-1",
      fileName: "design-spec.pdf",
      consumerId: "chat",
      totalBytes: 2048,
    });
    downloadRegistry.updateProgress("42", active.id, 1024);

    const done = downloadRegistry.startDownload({
      slot: "42",
      fileKey: "done-1",
      fileName: "notes.txt",
      consumerId: "chat",
      totalBytes: 512,
    });
    downloadRegistry.markCompleted("42", done.id, "C:/downloads/notes.txt");

    const failed = downloadRegistry.startDownload({
      slot: "42",
      fileKey: "fail-1",
      fileName: "broken.bin",
      consumerId: "chat",
      totalBytes: 128,
    });
    downloadRegistry.markFailed("42", failed.id, "Нет сети");

    await mountMain();
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle(6);

    const drawerEl = document.querySelector(".drawer");
    const downloadsBtn = [...(drawerEl?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) =>
      b.textContent?.includes("Загрузки"),
    );
    expect(downloadsBtn?.textContent?.trim()).toBe("Загрузки (1)");
    await fireEvent.click(downloadsBtn!);
    await vi.dynamicImportSettled();
    await settle(10);

    const dialog = screen.getByRole("dialog", { name: "Центр загрузок" });
    expect(dialog).toBeTruthy();
    expect(screen.getByText("design-spec.pdf")).toBeTruthy();

    await fireEvent.click(screen.getByRole("tab", { name: /Готовые/ }));
    expect(screen.getByText("notes.txt")).toBeTruthy();

    await fireEvent.click(screen.getByRole("tab", { name: /Ошибки/ }));
    expect(screen.getByText("broken.bin")).toBeTruthy();
    expect(screen.getByText("Нет сети")).toBeTruthy();

    await fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    await settle(6);
    expect(screen.queryByRole("dialog", { name: "Центр загрузок" })).toBeNull();
  });

  it("isolates Download Center entries and drawer badge count strictly per account slot", async () => {
    downloadRegistry.startDownload({
      slot: "42",
      fileKey: "a-file",
      fileName: "alice-only.pdf",
      consumerId: "chat",
      totalBytes: 100,
    });
    downloadRegistry.startDownload({
      slot: "777",
      fileKey: "b-file",
      fileName: "bob-only.pdf",
      consumerId: "chat",
      totalBytes: 100,
    });

    const { container } = await mountMain();
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle(6);
    await fireEvent.click(await screen.findByRole("button", { name: /Загрузки \(1\)/ }));
    await vi.dynamicImportSettled();
    await settle(10);

    expect(screen.getByText("alice-only.pdf")).toBeTruthy();
    expect(screen.queryByText("bob-only.pdf")).toBeNull();
    await fireEvent.keyDown(window, { key: "Escape", code: "Escape" });
    await settle(6);

    // Switch to account 777 and reopen Download Center: only Bob's entry appears.
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle(6);
    await fireEvent.click(container.querySelector('.account[title="Bob"] .account-switch')!);
    await settle(12);
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle(6);
    await fireEvent.click(await screen.findByRole("button", { name: /Загрузки \(1\)/ }));
    await vi.dynamicImportSettled();
    await settle(10);

    expect(screen.getByText("bob-only.pdf")).toBeTruthy();
    expect(screen.queryByText("alice-only.pdf")).toBeNull();
  });
});
