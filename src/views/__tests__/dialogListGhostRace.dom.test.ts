import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { settle } from "../../lib/test-setup/chat";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke } from "../../lib/test-setup/tauri";
import ContextMenu from "../../lib/ContextMenu.svelte";
import DialogList from "../DialogList.svelte";

function mountList() {
  // The initial backend answer stays in flight until the test resolves it:
  // the user's toggle happens first, exactly the race the merge guards.
  const pending = deferredInvoke<number[]>("ghost_exceptions");
  deferredInvoke<number[]>("ghost_typing_exceptions").resolve([]);
  const view = render(DialogList, {
    props: {
      dialogs: [makeDialog({ id: 7, title: "Alice" })],
      activeId: null,
      now: 1_700_000_000,
      loading: false,
      error: "",
      online: true,
      onopen: vi.fn(),
      onend: vi.fn(),
      onmenu: vi.fn(),
      onmarkread: vi.fn(),
      oninfo: vi.fn(),
      onpin: vi.fn(),
      onunread: vi.fn(),
      onarchive: vi.fn(),
      onmute: vi.fn(),
      onopenmessage: vi.fn(),
      onclear: vi.fn(),
      ondelete: vi.fn(),
      slot: "111",
    },
  });
  render(ContextMenu);
  return { view, pending };
}

function row(): HTMLElement {
  const element = document.querySelector<HTMLElement>("button.dialog");
  if (!element) throw new Error("dialog row is not rendered");
  return element;
}

async function openRowMenu(): Promise<void> {
  await fireEvent.contextMenu(row());
  await settle();
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("DialogList ghost-exception load race", () => {
  it("keeps an optimistic toggle that resolved before the initial list arrived", async () => {
    const { pending } = mountList();
    await settle();

    await openRowMenu();
    await fireEvent.click(
      screen.getByRole("menuitem", { name: "Отправлять прочтения здесь" }),
    );
    await settle();
    expect(callsOf("ghost_exception")).toHaveLength(1);
    expect(callsOf("ghost_exception")[0].args[0]).toEqual({
      slot: "111",
      peerId: 7,
      on: true,
    });

    // The stale load says "no exceptions"; it must not undo the toggle the
    // user just made, because that peer was touched before the answer landed.
    pending.resolve([]);
    await settle();

    await openRowMenu();
    expect(
      screen.getByRole("menuitem", { name: "Не отправлять прочтение здесь" }),
    ).toBeTruthy();
  });
});