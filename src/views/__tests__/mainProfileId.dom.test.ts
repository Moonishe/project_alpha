import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import type { AccountInfo } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { toastState } from "../../lib/notify.svelte";
import { stubCommand } from "../../lib/test-setup/tauri";
import Main from "../Main.svelte";

const accounts: AccountInfo[] = [
  { slot: "1930060042", userId: 1930060042, name: "Alex", username: "alex", phone: null, photoId: null, unread: 0, online: true },
  { slot: "777000", userId: 777000, name: "Bob", username: null, phone: null, photoId: null, unread: 0, online: false },
];

function mountMain(id = 1930060042, name = "Alex") {
  stubCommand("cached_dialogs", () => []);
  stubCommand("load_dialogs", () => ({ dialogs: [], done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => accounts);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  return render(Main, {
    props: {
      me: { id, name, username: "alex", phone: null, photoId: null },
      onstate: vi.fn(),
    },
  });
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("Main drawer profile ID pill", () => {
  it("renders numeric ID pill next to profile name, copies it, hides invalid IDs, and suppresses stale toast on account switch", async () => {
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let resolveCopy = () => {};
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve;
        }),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    try {
      const view = mountMain(1930060042, "Alex");
      await settle();
      await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
      await settle();

      const pill = document.querySelector<HTMLButtonElement>(".drawer-id-pill");
      expect(pill).not.toBeNull();
      expect(pill?.textContent?.trim()).toBe("Копировать ID");
      expect(pill?.textContent).not.toContain("1930060042");
      expect(pill?.getAttribute("aria-label")).toBe("Копировать ID");

      const seqBefore = toastState.seq;
      await fireEvent.click(pill!);
      expect(writeText).toHaveBeenCalledWith("1930060042");

      // Account changes while clipboard promise is still pending: stale toast must not fire.
      await view.rerender({
        me: { id: 777000, name: "Bob", username: null, phone: null, photoId: null },
        onstate: vi.fn(),
      });
      await settle();
      resolveCopy();
      await settle();
      expect(toastState.seq).toBe(seqBefore);

      const nextPill = document.querySelector<HTMLButtonElement>(".drawer-id-pill");
      expect(nextPill?.textContent?.trim()).toBe("Копировать ID");
      expect(nextPill?.textContent).not.toContain("777000");

      // Clipboard rejection surfaces error toast for the current account.
      writeText.mockRejectedValueOnce(new Error("denied"));
      await fireEvent.click(nextPill!);
      await settle();
      expect(toastState.seq).toBeGreaterThan(seqBefore);
      expect(toastState.kind).toBe("error");
      expect(toastState.text).toContain("Не удалось скопировать ID");

      // Invalid/non-positive ID must not render a broken pill.
      await view.rerender({
        me: { id: 0, name: "Broken", username: null, phone: null, photoId: null },
        onstate: vi.fn(),
      });
      await settle();
      expect(document.querySelector(".drawer-id-pill")).toBeNull();
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, "clipboard", prevClipboard);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });
});
