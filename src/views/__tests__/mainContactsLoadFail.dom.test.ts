import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));
vi.mock("../Contacts.svelte", () => {
  throw new Error("chunk load failed");
});

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import Main from "../Main.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import { clearToast, toastState } from "../../lib/notify.svelte";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

afterEach(() => {
  cleanup();
  clearToast();
});

describe("Main lazy overlay load failure (#2)", () => {
  it("resets contactsOpen when ContactsLazy fails so no invisible overlay blocks Escape or chat notifications", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const dialog = makeDialog({ id: 7, title: "Alice" });
      stubCommand("cached_dialogs", () => [dialog]);
      stubCommand("load_dialogs", () => ({ dialogs: [dialog], done: true, start: 0, resync_id: 1 }));
      stubCommand("folders", () => []);
      stubCommand("accounts_list", () => []);
      stubCommand("set_active_chat", () => undefined);
      stubCommand("set_unread", () => undefined);
      stubCommand("history", () => ({ messages: [], nextBeforeId: null }));

      const { container } = render(Main, { props: { me, onstate: vi.fn() } });
      await settle(10);

      // Open Contacts via drawer.
      await fireEvent.click(container.querySelector<HTMLButtonElement>('button[aria-label="Меню"]')!);
      await settle();
      const contactsBtn = [...container.querySelectorAll<HTMLButtonElement>(".drawer-nav-item")].find((b) =>
        b.textContent?.includes("Контакты"),
      )!;
      await fireEvent.click(contactsBtn);
      await waitFor(() => expect(toastState.text).toContain("Не удалось загрузить контакты"));
      await settle(6);

      // Confirm no contacts panel was left stuck open and Escape still works to leave a chat.
      expect(document.querySelector(".contacts-panel")).toBeNull();
      await fireEvent.click(container.querySelector<HTMLButtonElement>('[data-dialog-id="7"]')!);
      await settle(8);
      expect(callsOf("set_active_chat").some((c) => (c.args[0] as { peerId: number | null }).peerId === 7)).toBe(true);
      await fireEvent.keyDown(window, { key: "Escape" });
      await settle(6);
      // Escape must NOT be swallowed by a ghost contactsOpen=true flag.
      expect(callsOf("set_active_chat").at(-1)?.args[0]).toMatchObject({ peerId: null });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
