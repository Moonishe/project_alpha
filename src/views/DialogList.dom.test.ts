import { flushSync, mount, tick, unmount } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import type { Dialog, Folder, FoundMessage } from "../lib/ipc";
import { makeDialog, makeMessage, makePeer } from "../lib/test-setup/fixtures";
import { callsOf, deferredInvoke } from "../lib/test-setup/tauri";
import DialogList from "./DialogList.svelte";

function makeFolder(id: number): Folder {
  return {
    id,
    title: `Folder ${id}`,
    emoticon: null,
    contacts: true,
    nonContacts: true,
    groups: true,
    channels: true,
    bots: true,
    excludeMuted: false,
    excludeRead: false,
    excludeArchived: false,
    include: [],
    exclude: [],
  };
}

function mountList(
  options: { compact?: boolean; slot?: string; folders?: Folder[]; dialogs?: Dialog[] } = {},
) {
  const target = document.createElement("div");
  document.body.append(target);
  const component = mount(DialogList, {
    target,
    props: {
      dialogs: options.dialogs ?? [],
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
      compact: options.compact ?? false,
      slot: options.slot,
      folders: options.folders ?? [],
    },
  });
  flushSync();
  return { target, unmount: () => unmount(component) };
}

async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function search(target: HTMLElement, value: string): void {
  const input = target.querySelector<HTMLInputElement>("input.search");
  if (!input) throw new Error("search input is not rendered");
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

function buttonNamed(target: HTMLElement, name: string): HTMLButtonElement {
  const button = [...target.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name,
  );
  if (!button) throw new Error(`button ${name} is not rendered`);
  return button as HTMLButtonElement;
}

/** Tabs carry a badge, so an exact-text lookup would miss: match the prefix. */
function tabNamed(target: HTMLElement, name: string): HTMLButtonElement {
  const tab = [...target.querySelectorAll<HTMLButtonElement>("button.tab")].find((candidate) =>
    candidate.textContent?.trim().startsWith(name),
  );
  if (!tab) throw new Error(`tab ${name} is not rendered`);
  return tab;
}

beforeEach(() => {
  localStorage.clear();
});

describe("DialogList global search states", () => {
  it("shows an error with Retry instead of the empty-result message", async () => {
    vi.useFakeTimers();
    const failed = deferredInvoke<FoundMessage[]>("search_global");
    const view = mountList();
    search(view.target, "missing");
    await vi.advanceTimersByTimeAsync(450);
    expect(callsOf("search_global")).toHaveLength(1);

    failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await settle();
    expect(view.target.textContent).toContain("Нет связи с Telegram");
    expect(view.target.textContent).not.toContain("Ничего не найдено");

    const retried = deferredInvoke<FoundMessage[]>("search_global");
    buttonNamed(view.target, "Повторить").click();
    await vi.advanceTimersByTimeAsync(450);
    retried.resolve([]);
    await settle();

    expect(callsOf("search_global")).toHaveLength(2);
    expect(view.target.textContent).toContain("Ничего не найдено");
    expect(view.target.textContent).not.toContain("Нет связи с Telegram");
    view.unmount();
  });

  it("renders global results after the loading state", async () => {
    vi.useFakeTimers();
    const pending = deferredInvoke<FoundMessage[]>("search_global");
    const view = mountList();
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    await settle();
    expect(view.target.textContent).toContain("Поиск сообщений…");

    pending.resolve([
      {
        message: makeMessage(11, { peerId: 7, text: "needle in a message" }),
        peer: makePeer({ title: "Alice" }),
      },
    ]);
    await settle();

    expect(view.target.textContent).toContain("needle in a message");
    expect(view.target.textContent).not.toContain("Поиск сообщений…");
    expect(view.target.textContent).not.toContain("Ничего не найдено");
    view.unmount();
  });

  it("opens a search input from compact mode", async () => {
    const view = mountList({ compact: true });
    expect(view.target.querySelector("input.search")).toBeNull();

    const openSearch = view.target.querySelector<HTMLButtonElement>('button[aria-label="Поиск"]');
    expect(openSearch).not.toBeNull();
    openSearch!.click();
    flushSync();
    await tick();

    expect(view.target.querySelector("input.search")).not.toBeNull();
    view.unmount();
  });
});

describe("DialogList account folder preference", () => {
  it("uses only the current slot's stored folder", () => {
    localStorage.setItem("oxigram.folder", "34");
    localStorage.setItem("123:folder", "12");
    localStorage.setItem("456:folder", "34");
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });

    expect(buttonNamed(view.target, "Folder 12").classList.contains("on")).toBe(true);
    expect(buttonNamed(view.target, "Folder 34").classList.contains("on")).toBe(false);
    view.unmount();
  });

  it("starts with all chats when no slot identity is available", () => {
    localStorage.setItem("oxigram.folder", "12");
    const view = mountList({ folders: [makeFolder(12)] });

    expect(buttonNamed(view.target, "Все чаты").classList.contains("on")).toBe(true);
    expect(buttonNamed(view.target, "Folder 12").classList.contains("on")).toBe(false);
    view.unmount();
  });

  it("writes a chosen folder under the slot key", () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12)] });
    buttonNamed(view.target, "Folder 12").click();
    flushSync();

    expect(localStorage.getItem("123:folder")).toBe("12");
    expect(localStorage.getItem("oxigram.folder")).toBeNull();
    view.unmount();
  });
});

describe("DialogList folder filtering", () => {
  it("shows only the chats of the selected folder, badge and rows agreeing", () => {
    const dialogs = [
      makeDialog({ id: 1, title: "Contact", unread: 2 }),
      makeDialog({ id: 2, title: "Stranger", contact: false }),
      makeDialog({ id: 3, title: "Group", kind: "group" }),
    ];
    const onlyContacts = {
      ...makeFolder(12),
      nonContacts: false,
      groups: false,
      channels: false,
      bots: false,
    };
    const view = mountList({ slot: "123", folders: [onlyContacts], dialogs });
    tabNamed(view.target, "Folder 12").click();
    flushSync();

    const rows = [...view.target.querySelectorAll(".dialog .title")].map((node) => node.textContent);
    expect(rows).toEqual(["Contact"]);
    // The badge counts through the same matcher, so it cannot disagree.
    expect(view.target.querySelector(".tab-badge")?.textContent).toBe("1");
    view.unmount();
  });
});
