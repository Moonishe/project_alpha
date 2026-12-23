import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { closeMenu } from "../../lib/menu.svelte";
import { makeDialog, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

afterEach(() => {
  closeMenu();
  cleanup();
});

describe("Main archive context-menu integration", () => {
  it.each([42, 777])("returns an archived dialog with archived:false and account slot %s", async (userId) => {
    const dialog = makeDialog({ id: 7, title: "Archived conversation", archived: true });
    stubCommand("get_settings", makeSettings());
    stubCommand("cached_dialogs", () => [dialog]);
    stubCommand("load_dialogs", () => ({ dialogs: [dialog], done: true, start: 0, resync_id: 1 }));
    stubCommand("folders", () => []);
    stubCommand("accounts_list", () => []);
    stubCommand("set_active_chat", () => undefined);
    stubCommand("set_unread", () => undefined);
    const archive = deferredInvoke<void>("archive_dialog");
    const view = render(Main, { props: {
      me: { id: userId, name: "Alice", username: null, phone: null, photoId: null },
      onstate: vi.fn(),
    } });
    render(ContextMenu);

    const archiveButton = await vi.waitFor(() => {
      const button = view.container.querySelector<HTMLButtonElement>(".archive-row");
      expect(button).not.toBeNull();
      return button!;
    });
    await fireEvent.click(archiveButton);
    const row = await vi.waitFor(() => {
      const element = view.container.querySelector<HTMLButtonElement>('[data-dialog-id="7"]');
      expect(element).not.toBeNull();
      return element!;
    });
    await fireEvent.contextMenu(row);
    await fireEvent.click(await screen.findByRole("menuitem", { name: "Из архива" }));
    expect(callsOf("archive_dialog")).toHaveLength(1);
    expect(callsOf("archive_dialog")[0].args[0]).toEqual({
      slot: String(userId), peerId: 7, archived: false,
    });
    // The row stays archived until the backend confirms the requested state.
    expect(view.container.querySelector('[data-dialog-id="7"]')).not.toBeNull();
    archive.resolve(undefined);
    await vi.waitFor(() => expect(view.container.querySelector('[data-dialog-id="7"]')).toBeNull());
    expect(callsOf("archive_dialog")).toHaveLength(1);
  });
});
