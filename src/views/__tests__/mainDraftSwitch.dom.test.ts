import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { settle } from "../../lib/test-setup/chat";
import { stubCommand } from "../../lib/test-setup/tauri";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

const DRAFTS_KEY = "project_alpha.drafts";

function storedDrafts(): Record<string, string> {
  return JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}") as Record<string, string>;
}

function mountMain() {
  const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  return render(Main, { props: { me, onstate: vi.fn() } });
}

function dialogRow(title: string): HTMLButtonElement {
  const row = [...document.querySelectorAll<HTMLButtonElement>("button.dialog")].find((button) =>
    button.textContent?.includes(title),
  );
  if (!row) throw new Error(`dialog row "${title}" is not rendered`);
  return row;
}

function composer(): HTMLTextAreaElement {
  const field = document.querySelector<HTMLTextAreaElement>("footer textarea");
  if (!field) throw new Error("the chat composer is not rendered");
  return field;
}

async function openChat(title: string) {
  await fireEvent.click(dialogRow(title));
  await settle();
}

function typeComposer(text: string) {
  const field = composer();
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

describe("Main draft identity on a fast chat switch", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps chat A's draft under A's key when the switch happens before the debounce", async () => {
    mountMain();
    await settle();

    await openChat("Alice");
    typeComposer("draft a");
    // Still inside the 400 ms debounce: the flush happens on unmount, AFTER
    // open() already pointed the mutable chatSlot/chatPeer at Bob.
    await openChat("Bob");

    expect(storedDrafts()["42:7"]).toBe("draft a");
    expect(storedDrafts()["42:9"]).toBeUndefined();
    // Bob's composer must not inherit Alice's unsent text.
    expect(composer().value).toBe("");
  });

  it("restores the draft when switching back to the original chat", async () => {
    mountMain();
    await settle();

    await openChat("Alice");
    typeComposer("draft a");
    await openChat("Bob");
    await openChat("Alice");

    expect(composer().value).toBe("draft a");
  });
});