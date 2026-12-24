import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { messageElement, messageMenuAction, mountChat, settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import { modalOpen } from "../../lib/overlay";
import { activateAccount } from "../../lib/ipc";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

function mountMain(dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })]) {
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  // App.svelte mounts the one context menu next to Main; mirror that here.
  render(ContextMenu);
  return view;
}

function dialogRow(title: string): HTMLButtonElement {
  const row = [...document.querySelectorAll<HTMLButtonElement>("button.dialog")].find(
    // Compact rows carry the name in the title attribute, not as text.
    (button) => button.textContent?.includes(title) || button.title === title,
  );
  if (!row) throw new Error(`dialog row "${title}" is not rendered`);
  return row;
}

async function openChat(title: string) {
  await fireEvent.click(dialogRow(title));
  await settle();
}

/** Opens the row's context menu and runs one item, as a right-click would. */
async function runRowMenuItem(rowTitle: string, label: string) {
  await fireEvent.contextMenu(dialogRow(rowTitle));
  await settle();
  await fireEvent.click(screen.getByRole("menuitem", { name: label }));
  await settle();
}

function pressKey(init: KeyboardEventInit) {
  fireEvent.keyDown(window, init);
  flushSync();
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }) },
  });
});

// vitest globals are off, so testing-library does not auto-clean: without
// this, earlier tests' window keydown listeners swallow later tests' keys.
afterEach(() => {
  cleanup();
});

describe("chat list motion", () => {
  it.each([["0.72", 202], ["1", 280], ["1.35", 378]] as const)(
    "keeps the compact transition active for the chosen speed %s and cancels a stale timeout",
    async (scale, duration) => {
      localStorage.setItem("project_alpha.sidebarWidth", "76");
      mountMain();
      await settle();
      const root = document.documentElement;
      const grip = screen.getByRole("separator", { name: "Ширина списка чатов" });
      const layout = document.querySelector(".layout")!;
      vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"] });
      try {
        root.style.setProperty("--anim-speed-scale", scale);
        await fireEvent.keyDown(grip, { key: "ArrowRight" });
        expect(layout.classList.contains("compact-mode")).toBe(false);
        expect(layout.classList.contains("morphing")).toBe(true);
        vi.advanceTimersByTime(80);
        await fireEvent.keyDown(grip, { key: "ArrowLeft" });
        expect(layout.classList.contains("compact-mode")).toBe(true);
        vi.advanceTimersToNextFrame();
        vi.advanceTimersByTime(duration - 1);
        flushSync();
        expect(layout.classList.contains("morphing")).toBe(true);
        vi.advanceTimersByTime(1);
        flushSync();
        expect(layout.classList.contains("morphing")).toBe(false);
      } finally {
        root.style.removeProperty("--anim-speed-scale");
        vi.useRealTimers();
      }
    },
  );

  it.each(["reducedMotion", "eco", "bgIdle"])("skips the compact animation when %s turns on", async (flag) => {
    localStorage.setItem("project_alpha.sidebarWidth", "76");
    mountMain();
    await settle();
    const root = document.documentElement;
    const grip = screen.getByRole("separator", { name: "Ширина списка чатов" });
    const layout = document.querySelector(".layout")!;
    const previous = root.dataset[flag];
    try {
      await fireEvent.keyDown(grip, { key: "ArrowRight" });
      expect(layout.classList.contains("morphing")).toBe(true);
      root.dataset[flag] = "true";
      await fireEvent.keyDown(grip, { key: "ArrowLeft" });
      expect(layout.classList.contains("compact-mode")).toBe(true);
      expect(layout.classList.contains("morphing")).toBe(false);
    } finally {
      if (previous === undefined) delete root.dataset[flag];
      else root.dataset[flag] = previous;
    }
  });
});

describe("modal overlays own the keyboard", () => {
  it.each([true, false])("offers deletion only for a sender with a dialog (known: %s)", async (known) => {
    const dialogs = [makeDialog({ id: -7, title: "Group", kind: "group" })];
    if (known) dialogs.push(makeDialog({ id: 55, title: "Sender" }));
    stubCommand("cached_history", [makeMessage(1, { peerId: -7, outgoing: false, senderId: 55, senderName: "Sender" })]);
    stubCommand("peer_info", {
      id: 55, kind: "user", title: "Sender", photoId: null, username: null, phone: null,
      about: "", members: null, online: null, birthday: null, commonChats: null,
      inviteLink: null, muted: false, media: [], telegramWarnings: null,
    });
    stubCommand("contact_last_seen", null);
    mountMain(dialogs);
    await settle();
    await openChat("Group");
    await fireEvent.click(messageElement(1).querySelector("button.sender")!);
    await settle();
    expect(document.querySelector(".panel .profile-name")?.textContent).toContain("Sender");
    const remove = document.querySelector<HTMLButtonElement>(".panel .delete-chat-action");
    if (known) {
      await fireEvent.click(remove!);
      await settle();
      expect(document.querySelector(".confirm")?.textContent).toContain("«Sender»");
    } else {
      expect(remove).toBeNull();
    }
    expect(callsOf("delete_chat")).toHaveLength(0);
  });

  it.each([false, true])("uses one safe scope checkbox and waits for the selected delete RPC (revoke: %s)", async (revoke) => {
    const pending = deferredInvoke<void>("delete_chat");
    mountMain();
    await settle();
    await runRowMenuItem("Alice", "Удалить чат");
    const modal = screen.getByRole("alertdialog", { name: "Удалить чат" });
    const checkbox = screen.getByRole("checkbox", { name: "Также удалить у собеседника" }) as HTMLInputElement;
    const cancel = screen.getByRole("button", { name: "Отмена" });
    expect(checkbox.checked).toBe(false);
    expect(document.activeElement).toBe(cancel);
    expect(modal.querySelectorAll(".actions button")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Удалить у всех" })).toBeNull();
    if (revoke) await fireEvent.click(checkbox);
    const action = screen.getByRole("button", { name: revoke ? "Удалить у всех" : "Удалить у себя" });
    await fireEvent.click(action);
    await settle();
    expect(callsOf("delete_chat")).toHaveLength(1);
    expect(callsOf("delete_chat")[0].args[0]).toEqual({ slot: "42", peerId: 7, revoke });
    expect(checkbox.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Удаление…" }).hasAttribute("disabled")).toBe(true);
    expect(dialogRow("Alice")).not.toBeNull();
    await fireEvent.click(action);
    pressKey({ key: "Escape" });
    await settle();
    expect(callsOf("delete_chat")).toHaveLength(1);
    expect(screen.queryByRole("alertdialog", { name: "Удалить чат" })).not.toBeNull();
    pending.resolve(undefined);
    await settle();
    expect(screen.queryByRole("alertdialog", { name: "Удалить чат" })).toBeNull();
    expect(document.querySelector('[data-dialog-id="7"]')).toBeNull();
  });

  it("cancels the checked scope and reopens at local-only without calling delete", async () => {
    mountMain();
    await settle();
    await runRowMenuItem("Alice", "Удалить чат");
    await fireEvent.click(screen.getByRole("checkbox", { name: "Также удалить у собеседника" }));
    expect(screen.getByRole("button", { name: "Удалить у всех" })).not.toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    await runRowMenuItem("Bob", "Удалить чат");
    const checkbox = screen.getByRole("checkbox", { name: "Также удалить у собеседника" }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(screen.getByRole("button", { name: "Удалить у себя" })).not.toBeNull();
    expect(callsOf("delete_chat")).toHaveLength(0);
  });

  it("keeps the dialog after a rejected deletion and displays the reason, not success", async () => {
    const failed = deferredInvoke<void>("delete_chat");
    mountMain();
    await settle();
    await runRowMenuItem("Alice", "Удалить чат");
    await fireEvent.click(screen.getByRole("checkbox", { name: "Также удалить у собеседника" }));
    await fireEvent.click(screen.getByRole("button", { name: "Удалить у всех" }));
    failed.reject({ code: "DELETE_REVOKE_UNAVAILABLE", message: "Удаление у собеседника недоступно для этого чата", waitSeconds: null });
    await settle();
    const modal = screen.getByRole("alertdialog", { name: "Удалить чат" });
    expect(modal.querySelector('[role="alert"]')?.textContent).toContain("Удаление у собеседника недоступно");
    expect(dialogRow("Alice")).not.toBeNull();
    expect((screen.getByRole("checkbox", { name: "Также удалить у собеседника" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("button", { name: "Удалить у всех" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    [42, "saved", "Избранное", "Удалить чат", "Удалить"],
    [-7, "group", "Group", "Покинуть группу", "Покинуть"],
    [-1000000000007, "channel", "Channel", "Покинуть канал", "Покинуть"],
  ] as const)("does not offer revoke for %s (%s)", async (id, kind, title, menuLabel, confirmLabel) => {
    stubCommand("delete_chat", () => undefined);
    mountMain([makeDialog({ id, kind, title })]);
    await settle();
    await runRowMenuItem(title, menuLabel);
    const modal = screen.getByRole("alertdialog");
    expect(modal.querySelectorAll(".actions button")).toHaveLength(2);
    expect(modal.querySelector('input[type="checkbox"]')).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: confirmLabel }));
    await settle();
    expect(callsOf("delete_chat")).toHaveLength(1);
    expect(callsOf("delete_chat")[0].args[0]).toEqual({ slot: "42", peerId: id });
  });

  it("never applies a checked delete intent after an account round trip", async () => {
    mountMain();
    await settle();
    await runRowMenuItem("Alice", "Удалить чат");
    await fireEvent.click(screen.getByRole("checkbox", { name: "Также удалить у собеседника" }));
    activateAccount("99");
    activateAccount("42");
    await fireEvent.click(screen.getByRole("button", { name: "Удалить у всех" }));
    await settle();
    expect(callsOf("delete_chat")).toHaveLength(0);
    expect(dialogRow("Alice")).not.toBeNull();
  });

  it("keeps Clear History separate from delete scope selection", async () => {
    stubCommand("clear_history", () => undefined);
    mountMain();
    await settle();
    await runRowMenuItem("Alice", "Очистить историю");
    expect(screen.getByRole("alertdialog", { name: "Очистить историю" }).querySelector('input[type="checkbox"]')).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Очистить" }));
    await settle();
    expect(callsOf("clear_history")[0].args[0]).toEqual({ slot: "42", peerId: 7 });
    expect(callsOf("delete_chat")).toHaveLength(0);
  });

  it("Ctrl+Tab does not switch chats while a Confirm is open", async () => {
    mountMain();
    await settle();
    await openChat("Alice");
    await runRowMenuItem("Alice", "Удалить чат");
    expect(document.querySelector(".confirm")).not.toBeNull();

    pressKey({ key: "Tab", code: "Tab", ctrlKey: true });
    await settle();

    expect(dialogRow("Alice").classList.contains("active")).toBe(true);
    expect(document.querySelector(".confirm")).not.toBeNull();
  });

  it("Ctrl+Tab still switches chats when no modal is open", async () => {
    mountMain();
    await settle();
    await openChat("Alice");

    pressKey({ key: "Tab", code: "Tab", ctrlKey: true });
    await settle();

    expect(dialogRow("Bob").classList.contains("active")).toBe(true);
  });

  it("Ctrl+F does not open chat search while a Confirm is open", async () => {
    mountMain();
    await settle();
    await openChat("Alice");
    await runRowMenuItem("Alice", "Удалить чат");
    expect(document.querySelector(".confirm")).not.toBeNull();

    pressKey({ key: "f", code: "KeyF", ctrlKey: true });
    await settle();

    expect(document.querySelector(".chat-search")).toBeNull();
  });

  it("Escape with the recorder open cancels the recording, not the chat", async () => {
    mountMain();
    await settle();
    await openChat("Alice");
    await fireEvent.click(screen.getByRole("button", { name: "Записать голосовое" }));
    await settle();
    expect(document.querySelector(".recorder")).not.toBeNull();

    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    // One layer peeled: the recorder closed itself, the chat stays open.
    expect(document.querySelector(".recorder")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
    expect(dialogRow("Alice").classList.contains("active")).toBe(true);
  });

  it("Escape with the revisions overlay open closes it, not the chat", async () => {
    const edited = makeMessage(1, { peerId: 7, edited: true });
    stubCommand("cached_history", () => [edited]);
    stubCommand("history", () => [edited]);
    stubCommand("message_revisions", () => []);
    mountMain();
    await settle();
    await openChat("Alice");
    await fireEvent.contextMenu(messageElement(1));
    await settle();
    await fireEvent.click(screen.getByRole("menuitem", { name: "История правок" }));
    await settle();
    expect(document.querySelector(".revisions")).not.toBeNull();

    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    expect(document.querySelector(".revisions")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
  });

  it("clears a full sidebar query without closing the selected chat", async () => {
    mountMain();
    await settle();
    await openChat("Alice");
    const input = document.querySelector<HTMLInputElement>(".pane input.search")!;
    input.focus();
    await fireEvent.input(input, { target: { value: "Bob" } });
    await settle();
    await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(input.value).toBe("Bob");
    await fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    await settle();
    expect(input.value).toBe("");
    expect(document.activeElement === input).toBe(true);
    expect(document.querySelector(".chat")).not.toBeNull();
    await fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    await settle();
    const parkedHost = document.querySelector<HTMLElement>(".primary-chat-host");
    expect(parkedHost?.inert).toBe(true);
    expect(parkedHost?.getAttribute("aria-hidden")).toBe("true");
  });

  it("Escape with the compact search open closes the search, not the chat", async () => {
    localStorage.setItem("project_alpha.sidebarWidth", "76");
    mountMain();
    await settle();
    await openChat("Alice");
    await fireEvent.click(screen.getByRole("button", { name: "Поиск" }));
    await settle();
    const searchInput = document.querySelector(".compact-search input");
    expect(searchInput).not.toBeNull();

    // Escape originates in the focused search input and bubbles to window.
    fireEvent.keyDown(searchInput as Element, { key: "Escape", code: "Escape" });
    flushSync();
    await settle();

    expect(document.querySelector(".compact-search")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
  });

  it("Escape closes the compact search even when focus left its input", async () => {
    localStorage.setItem("project_alpha.sidebarWidth", "76");
    mountMain();
    await settle();
    await openChat("Alice");
    await fireEvent.click(screen.getByRole("button", { name: "Поиск" }));
    await settle();
    expect(document.querySelector(".compact-search")).not.toBeNull();

    // Focus stays on the chat (or anywhere outside the input); the global
    // capture handler must still peel the compact search (LOW-4).
    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    expect(document.querySelector(".compact-search")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
  });

  it("peels a focused dock playlist before the profile, without leaving the open chat", async () => {
    const previous = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
    localStorage.setItem("project_alpha.infoDocked", "1");
    const music = { id: "s1", title: "Берег", artist: "Розовые рассветы", cover: null, duration: 24, position: 0 };
    stubCommand("peer_info", {
      id: 7, kind: "user", title: "Alice", photoId: null, username: "alice", phone: null,
      about: "", members: null, online: null, birthday: null, commonChats: null,
      inviteLink: null, muted: false, media: [], telegramWarnings: null,
      showcase: { music, giftCount: 0, channel: null, accent: null, darkAccent: null },
    });
    stubCommand("contact_last_seen", null);
    stubCommand("profile_music", { tracks: [music], total: 1, nextOffset: null });
    try {
      mountMain();
      await settle();
      await openChat("Alice");
      const summary = screen.getByRole("button", { name: "Открыть плейлист" });
      await fireEvent.click(summary);
      await settle();
      const song = document.querySelector<HTMLElement>(".panel.docked .playlist .song")!;
      song.focus();
      // A confirmation above the focused dock still owns Escape.
      const higher = document.createElement("div");
      higher.className = "confirm";
      document.body.append(higher);
      try {
        pressKey({ key: "Escape", code: "Escape" });
        await settle();
        expect(document.querySelector(".panel.docked .playlist .song")).toBe(song);
      } finally { higher.remove(); }
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(document.querySelector(".playlist")).toBeNull();
      expect(document.querySelector(".panel.docked")).not.toBeNull();
      expect(document.activeElement).toBe(summary);
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(document.querySelector(".panel.docked")).toBeNull();
      expect(dialogRow("Alice").classList.contains("active")).toBe(true);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: previous, configurable: true, writable: true });
    }
  });

  it("peels focused dock common groups before the profile, without leaving the open chat", async () => {
    const previous = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
    localStorage.setItem("project_alpha.infoDocked", "1");
    const shared = { id: -29, title: "Тестовая группа", photoId: null };
    stubCommand("peer_info", {
      id: 7, kind: "user", title: "Alice", photoId: null, username: "alice", phone: null,
      about: "", members: null, online: null, birthday: null, commonChats: 1,
      inviteLink: null, muted: false, media: [], telegramWarnings: null,
    });
    stubCommand("contact_last_seen", null);
    stubCommand("profile_common_groups", { groups: [shared], nextMaxId: null });
    try {
      mountMain();
      await settle();
      await openChat("Alice");
      const summary = screen.getByRole("button", { name: /Общие группы.*1/ });
      await fireEvent.click(summary);
      await settle();
      const group = screen.getByRole("button", { name: shared.title });
      group.focus();
      const higher = document.createElement("div");
      higher.className = "confirm";
      document.body.append(higher);
      try {
        pressKey({ key: "Escape", code: "Escape" });
        await settle();
        expect(screen.getByRole("button", { name: shared.title })).toBe(group);
      } finally { higher.remove(); }
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(screen.queryByRole("button", { name: shared.title })).toBeNull();
      expect(document.querySelector(".panel.docked")).not.toBeNull();
      expect(document.activeElement).toBe(summary);
      expect(dialogRow("Alice").classList.contains("active")).toBe(true);
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(document.querySelector(".panel.docked")).toBeNull();
      expect(dialogRow("Alice").classList.contains("active")).toBe(true);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: previous, configurable: true, writable: true });
    }
  });

  it("peels another open dock disclosure before closing and keeps dock pinned when closing an explicit infoId", async () => {
    const previous = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
    localStorage.setItem("project_alpha.infoDocked", "1");
    const music = { id: "s1", title: "Берег", artist: "Розовые рассветы", cover: null, duration: 24, position: 0 };
    const shared = { id: -29, title: "Тестовая группа", photoId: null };
    stubCommand("peer_info", (args: unknown[]) => {
      const id = (args[0] as { peerId: number }).peerId;
      return {
        id, kind: "user", title: id === 9 ? "Bob" : "Alice", photoId: null, username: id === 9 ? "bob" : "alice",
        phone: null, about: "", members: null, online: null, birthday: null, commonChats: 1,
        inviteLink: null, muted: false, media: [], telegramWarnings: null,
        showcase: { music, giftCount: 0, channel: null, accent: null, darkAccent: null },
      };
    });
    stubCommand("contact_last_seen", null);
    stubCommand("profile_music", { tracks: [music], total: 1, nextOffset: null });
    stubCommand("profile_common_groups", { groups: [shared], nextMaxId: null });
    try {
      mountMain();
      await settle();
      await openChat("Alice");

      // Open Bob's profile explicitly in the pinned dock while Alice's chat stays active.
      await runRowMenuItem("Bob", "Информация");
      await settle();
      expect(document.querySelector(".panel.docked .hero h2")?.textContent).toBe("Bob");

      // Open BOTH common groups and playlist, then focus the playlist song.
      await fireEvent.click(screen.getByRole("button", { name: /Общие группы.*1/ }));
      await settle();
      expect(screen.getByRole("button", { name: shared.title })).not.toBeNull();
      const playlistBtn = screen.getByRole("button", { name: "Открыть плейлист" });
      await fireEvent.click(playlistBtn);
      await settle();
      const song = document.querySelector<HTMLElement>(".panel.docked .playlist .song")!;
      song.focus();

      // 1st Escape peels focused playlist, leaving common groups open.
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(document.querySelector(".playlist")).toBeNull();
      expect(screen.getByRole("button", { name: shared.title })).not.toBeNull();
      expect(document.activeElement).toBe(playlistBtn);

      // 2nd Escape (focus still in closed .profile-music) peels the other open disclosure (common groups) first.
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(screen.queryByRole("button", { name: shared.title })).toBeNull();
      expect(document.querySelector(".panel.docked .hero h2")?.textContent).toBe("Bob");

      // 3rd Escape (all disclosures closed, focus in .common-groups) clears explicit infoId back to Alice WITHOUT unpinning the dock.
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(document.querySelector(".panel.docked .hero h2")?.textContent).toBe("Alice");
      expect(localStorage.getItem("project_alpha.infoDocked")).toBe("1");
      expect(dialogRow("Alice").classList.contains("active")).toBe(true);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: previous, configurable: true, writable: true });
    }
  });

  it("Escape closes the overlay info panel while a chat is open", async () => {
    // final-accept HIGH-1: Chat's new capture handler used to cancel compose
    // and stop the key before InfoPanel's bubble handler could close the panel.
    stubCommand("peer_info", () => ({
      id: 7, kind: "user", title: "Alice", photoId: null, username: null, phone: null,
      about: "", members: null, online: null, birthday: null, commonChats: null,
      inviteLink: null, muted: false, media: [], telegramWarnings: null,
    }));
    stubCommand("contact_last_seen", () => null);
    mountMain();
    await settle();
    await openChat("Alice");
    await runRowMenuItem("Alice", "Информация");
    await settle();
    expect(document.querySelector(".panel:not(.docked)")).not.toBeNull();

    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    expect(document.querySelector(".panel")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
    expect(dialogRow("Alice").classList.contains("active")).toBe(true);
  });

  it.each([true, false])("opens the account profile as a sheet on wide windows and preserves dock preference %s", async (docked) => {
    const previous = window.innerWidth;
    const resize = async (width: number) => {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
      window.dispatchEvent(new Event("resize"));
      await settle();
    };
    localStorage.setItem("project_alpha.infoDocked", docked ? "1" : "0");
    stubCommand("peer_info", (args: unknown[]) => ({
      id: (args[0] as { peerId: number }).peerId, kind: "user", title: "Alice", photoId: null, username: null, phone: null,
      about: "", members: null, online: null, birthday: null, commonChats: null,
      inviteLink: null, muted: false, media: [{ kind: "file", count: 1 }], telegramWarnings: null,
    }));
    stubCommand("contact_last_seen", null);
    stubCommand("shared_media", []);
    try {
      await resize(1440);
      mountMain();
      await settle();
      await openChat("Alice");
      expect(Boolean(document.querySelector(".dock .panel.docked"))).toBe(docked);
      await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
      await settle();
      await fireEvent.click(screen.getByRole("button", { name: /^Мой профиль$/ }));
      await settle();
      const panel = document.querySelector<HTMLElement>(".profile-layer .panel[aria-modal=true]")!;
      expect(panel).not.toBeNull();
      expect(panel.classList.contains("docked")).toBe(false);
      expect(panel.style.getPropertyValue("--info-panel-w")).toBe("560px");
      expect(document.querySelector(".dock-grip")).toBeNull();
      expect(document.querySelectorAll(".panel-resize-grip")).toHaveLength(1);
      const files = panel.querySelector<HTMLButtonElement>(".library [role=tab]")!;
      files.focus();
      await fireEvent.click(files);
      await settle();
      expect(files.getAttribute("aria-selected")).toBe("true");
      await resize(1024);
      await resize(1440);
      expect(document.querySelector(".profile-layer .panel[aria-modal=true]")).toBe(panel);
      expect(document.activeElement).toBe(files);
      expect(files.getAttribute("aria-selected")).toBe("true");
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(panel.querySelector('.profile-home[aria-current="page"]')).not.toBeNull();
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(document.querySelector(".profile-layer")).toBeNull();
      expect(Boolean(document.querySelector(".dock .panel.docked"))).toBe(docked);
      expect(localStorage.getItem("project_alpha.infoDocked")).toBe(docked ? "1" : "0");
      expect(dialogRow("Alice").classList.contains("active")).toBe(true);
    } finally {
      await resize(previous);
    }
  });

  it("retires the account sheet in its own rectangle while the automatic dock becomes interactive", async () => {
    const previous = window.innerWidth;
    const resize = async (width: number) => {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
      window.dispatchEvent(new Event("resize"));
      await settle();
    };
    localStorage.setItem("project_alpha.infoDocked", "1");
    stubCommand("peer_info", (args: unknown[]) => ({
      id: (args[0] as { peerId: number }).peerId, kind: "user", title: "Alice", photoId: null, username: null, phone: null,
      about: "", members: null, online: null, birthday: null, commonChats: null,
      inviteLink: null, muted: false, media: [{ kind: "file", count: 1 }], telegramWarnings: null,
    }));
    stubCommand("contact_last_seen", null);
    stubCommand("shared_media", []);
    let finishOutro: (() => void) | undefined;
    try {
      await resize(1440);
      mountMain();
      await settle();
      await openChat("Alice");
      await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
      await settle();
      await fireEvent.click(screen.getByRole("button", { name: /^Мой профиль$/ }));
      await settle();
      const layer = document.querySelector<HTMLElement>(".profile-layer")!;
      const panel = layer.querySelector<HTMLElement>(".panel")!;
      vi.spyOn(layer, "getBoundingClientRect").mockReturnValue({ left: 378, top: 10, width: 1062, height: 890 } as DOMRect);
      vi.spyOn(layer.parentElement!, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0 } as DOMRect);
      Object.defineProperty(panel, "offsetWidth", { value: 560 });
      Object.defineProperty(panel, "offsetHeight", { value: 820 });
      // Hold the real sheet's nonzero outro open; happy-dom has no layout or
      // animation clock, so ordinary overlay tests remove it immediately.
      vi.spyOn(panel, "animate").mockImplementation((_frames, options) => {
        const duration = typeof options === "number" ? options : Number(options?.duration ?? 0);
        const animation = {
          currentTime: 0, playState: "running", effect: null,
          onfinish: null as Animation["onfinish"], cancel: vi.fn(),
          finish() {
            this.currentTime = duration;
            this.playState = "finished";
            this.onfinish?.call(this as unknown as Animation, new Event("finish") as AnimationPlaybackEvent);
          },
        };
        if (duration === 0) queueMicrotask(() => animation.finish());
        else finishOutro = () => animation.finish();
        return animation as unknown as Animation;
      });
      const close = panel.querySelector<HTMLButtonElement>(".sheet-close-btn")!;
      close.focus();
      await fireEvent.click(close);
      await settle();

      const dock = document.querySelector<HTMLElement>(".dock .panel.docked")!;
      expect(dock).not.toBeNull();
      expect(layer.isConnected).toBe(true);
      expect(layer.classList.contains("profile-layer")).toBe(true);
      expect(layer.classList.contains("dock")).toBe(false);
      expect(panel.style.getPropertyValue("--info-panel-w")).toBe("560px");
      expect(layer.style.gridArea).toBe("auto");
      expect([layer.style.left, layer.style.top, layer.style.width, layer.style.height]).toEqual(["378px", "10px", "1062px", "890px"]);
      expect(layer.style.pointerEvents).toBe("none");
      expect(layer.inert).toBe(true);
      expect(layer.getAttribute("aria-hidden")).toBe("true");
      expect(layer.contains(document.activeElement)).toBe(false);
      expect(modalOpen()).toBe(false);
      const files = dock.querySelector<HTMLButtonElement>(".library [role=tab]")!;
      files.focus();
      await fireEvent.click(files);
      await settle();
      expect(files.getAttribute("aria-selected")).toBe("true");
      expect(finishOutro).toBeDefined();
      finishOutro!();
      await settle();
      expect(layer.isConnected).toBe(false);
      expect(document.activeElement).toBe(files);
      // Destruction of the retiring component must not clear the new dock's
      // bind:this reference or lose its content on a later resize.
      await resize(1024);
      expect(document.querySelector(".profile-layer .panel[aria-modal=true]")).toBe(dock);
      expect(files.getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(files);
    } finally {
      finishOutro?.();
      await resize(previous);
    }
  });

  it("keeps a focused profile section mounted when switching between dock and overlay", async () => {
    const previous = window.innerWidth;
    const resize = async (width: number) => {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
      window.dispatchEvent(new Event("resize"));
      await settle();
    };
    const load = vi.fn(() => ({
      id: 7, kind: "user", title: "Alice", photoId: null, username: null, phone: null,
      about: "", members: null, online: null, birthday: null, commonChats: null,
      inviteLink: null, muted: false, media: [{ kind: "file", count: 1 }], telegramWarnings: null,
    }));
    stubCommand("peer_info", load);
    stubCommand("contact_last_seen", null);
    stubCommand("shared_media", []);
    try {
      await resize(1440);
      mountMain();
      await settle();
      await openChat("Alice");
      const panel = document.querySelector<HTMLElement>(".panel.docked")!;
      const files = panel.querySelector<HTMLButtonElement>(".library [role=tab]")!;
      files.focus();
      await fireEvent.click(files);
      await settle();
      expect(files.getAttribute("aria-selected")).toBe("true");
      await resize(1024);
      expect(document.querySelector(".profile-layer .panel[aria-modal=true]")).toBe(panel);
      expect(document.activeElement).toBe(files);
      expect(document.querySelectorAll(".panel-resize-grip")).toHaveLength(1);
      await resize(1360);
      expect(document.querySelector(".dock .panel.docked")).toBe(panel);
      expect(document.activeElement).toBe(files);
      expect(files.getAttribute("aria-selected")).toBe("true");
      expect(document.querySelector(".panel-resize-grip")).toBeNull();
      expect(load).toHaveBeenCalledTimes(1);
      await resize(1040);
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(panel.querySelector('.profile-home[aria-current="page"]')).not.toBeNull();
      pressKey({ key: "Escape", code: "Escape" });
      await settle();
      expect(document.querySelector(".panel")).toBeNull();
      expect(document.querySelector(".chat")).not.toBeNull();
      expect(localStorage.getItem("project_alpha.infoDocked")).not.toBe("0");
      await resize(1440);
      expect(document.querySelector(".dock .panel.docked")).not.toBeNull();
      // The automatic column was left untouched. It must not cover the chat.
      await resize(900);
      expect(document.querySelector(".panel")).toBeNull();
    } finally {
      await resize(previous);
    }
  });

  it("applies the latest sidebar move once per frame, ignores other pointers and flushes the final move on release", async () => {
    const previous = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
    localStorage.setItem("project_alpha.infoDocked", "0");
    localStorage.setItem("project_alpha.sidebarWidth", "820");
    try {
      mountMain();
      await settle();
      const grip = screen.getByRole("separator", { name: "Ширина списка чатов" });
      const width = () => Number(grip.getAttribute("aria-valuenow"));
      vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
      await fireEvent.pointerDown(grip, { button: 0, pointerId: 11, clientX: 828 });
      await fireEvent.pointerMove(grip, { pointerId: 11, clientX: 868 });
      await fireEvent.pointerMove(grip, { pointerId: 11, clientX: 908 });
      await fireEvent.pointerMove(grip, { pointerId: 22, clientX: 1008 });
      await fireEvent.pointerUp(grip, { pointerId: 22, clientX: 1008 });
      expect(width()).toBe(820);
      expect(localStorage.getItem("project_alpha.sidebarWidth")).toBe("820");
      vi.advanceTimersToNextFrame();
      flushSync();
      expect(width()).toBe(900);
      expect(localStorage.getItem("project_alpha.sidebarWidth")).toBe("820");
      await fireEvent.pointerMove(grip, { pointerId: 11, clientX: 948 });
      expect(width()).toBe(900);
      await fireEvent.pointerUp(grip, { pointerId: 11, clientX: 948 });
      expect(width()).toBe(940);
      expect(localStorage.getItem("project_alpha.sidebarWidth")).toBe("940");
      vi.advanceTimersToNextFrame();
      flushSync();
      expect(width()).toBe(940);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(window, "innerWidth", { value: previous, configurable: true, writable: true });
    }
  });

  it("allows dragging and restoring the chat list sidebar well beyond 460px and preserves preference on no-movement click", async () => {
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
    localStorage.setItem("project_alpha.infoDocked", "0");
    localStorage.setItem("project_alpha.sidebarWidth", "820");
    try {
      mountMain();
      await settle();
      const grip = document.querySelector<HTMLElement>(".grip");
      expect(grip).not.toBeNull();
      expect(Number(grip!.getAttribute("aria-valuenow"))).toBe(820);
      expect(Number(grip!.getAttribute("aria-valuemax"))).toBeGreaterThan(820);

      // Drag grip further right to 900px (floating inset = 8px -> clientX = 908).
      await fireEvent.pointerDown(grip!, { button: 0, pointerId: 1, clientX: 828 });
      await fireEvent.pointerMove(grip!, { pointerId: 1, clientX: 908 });
      await fireEvent.pointerUp(grip!, { pointerId: 1, clientX: 908 });
      await settle();
      expect(Number(grip!.getAttribute("aria-valuenow"))).toBe(900);
      expect(localStorage.getItem("project_alpha.sidebarWidth")).toBe("900");

      // Shrink window so 900px is clamped, then click grip without moving — saved 900px must survive.
      Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true, writable: true });
      window.dispatchEvent(new Event("resize"));
      await settle();
      expect(Number(grip!.getAttribute("aria-valuenow"))).toBeLessThan(900);
      await fireEvent.pointerDown(grip!, { button: 0, pointerId: 2, clientX: 600 });
      await fireEvent.pointerUp(grip!, { pointerId: 2, clientX: 600 });
      await settle();
      expect(localStorage.getItem("project_alpha.sidebarWidth")).toBe("900");
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true, writable: true });
    }
  });
});

describe("Chat layers under an emoji picker", () => {
  it("Escape closes the picker and keeps the pending reply", async () => {
    const view = mountChat({ slot: "111", dialog: { id: 7 }, cached: [makeMessage(1)] });
    await settle();
    // No ContextMenu component here: run the item straight from the menu state.
    messageMenuAction(1, "Ответить");
    await settle();
    expect(document.querySelector(".compose-bar")).not.toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Эмодзи" }));
    await settle();
    expect(document.querySelector(".emoji-panel")).not.toBeNull();

    pressKey({ key: "Escape", code: "Escape" });
    await settle();

    expect(document.querySelector(".emoji-panel")).toBeNull();
    expect(document.querySelector(".compose-bar")).not.toBeNull();
    view.unmount();
  });
});
