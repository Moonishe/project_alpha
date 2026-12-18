import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeDialog, makeMessage, makePeer, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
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
  const openGhostChat = (slot = "111", id = 7) => mountChat({
    slot, appSettings: makeSettings({ ghostRead: true }), dialog: { id, unread: 1 },
    cached: [makeMessage(1, { peerId: id, outgoing: false })],
  });
  const toggle = async (enable: boolean) => {
    await openRowMenu();
    await fireEvent.click(screen.getByRole("menuitem", {
      name: enable ? "Отправлять прочтения здесь" : "Не отправлять прочтение здесь",
    }));
    await settle();
  };

  it("waits for the persisted list and rechecks the pending visible read in both panes", async () => {
    const { pending } = mountList();
    const first = openGhostChat();
    const second = openGhostChat("111", 8);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(0);
    pending.resolve([7]);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(1);
    expect(first.handlers.onread).toHaveBeenCalledWith(7);
    expect(second.handlers.onread).not.toHaveBeenCalled();
    expect(callsOf("ghost_exceptions")).toHaveLength(1);
  });

  it("does not enable reads during an optimistic change or an old list response", async () => {
    const { pending } = mountList();
    const first = openGhostChat();
    const save = deferredInvoke<void>("ghost_exception");
    await settle();
    await toggle(true);
    pending.resolve([7]);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(0);
    save.resolve(undefined);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(1);
    const remove = deferredInvoke<void>("ghost_exception");
    await toggle(false);
    first.component.receive({ type: "message", message: makeMessage(2, { outgoing: false }), peer: makePeer() });
    await settle();
    expect(callsOf("mark_read")).toHaveLength(1);
    remove.resolve(undefined);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(1);
  });

  it("never grants permission when the save fails or a queued revocation supersedes it", async () => {
    const { pending } = mountList();
    openGhostChat();
    pending.resolve([]);
    const failed = deferredInvoke<void>("ghost_exception");
    await settle();
    await toggle(true);
    failed.reject(new Error("offline"));
    await settle();
    const save = deferredInvoke<void>("ghost_exception");
    const remove = deferredInvoke<void>("ghost_exception");
    await toggle(true);
    await toggle(false);
    save.resolve(undefined);
    await settle();
    expect(callsOf("ghost_exception")).toHaveLength(3);
    expect(callsOf("mark_read")).toHaveLength(0);
    remove.resolve(undefined);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(0);
  });

  it("drops stale list and write results after a round-trip between account slots", async () => {
    const { view, pending } = mountList();
    const oldSave = deferredInvoke<void>("ghost_exception");
    await settle();
    await toggle(true);
    const secondLoad = deferredInvoke<number[]>("ghost_exceptions");
    await view.rerender({ slot: "222" });
    const second = openGhostChat("222");
    await settle();
    pending.resolve([7]);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(0);
    secondLoad.resolve([7]);
    await settle();
    expect(second.handlers.onread).toHaveBeenCalledTimes(1);
    second.unmount();
    const back = deferredInvoke<number[]>("ghost_exceptions");
    await view.rerender({ slot: "111" });
    const first = openGhostChat();
    back.reject(new Error("offline"));
    oldSave.resolve(undefined);
    await settle();
    expect(first.handlers.onread).not.toHaveBeenCalled();
    expect(callsOf("mark_read")).toHaveLength(1);
  });

  it("waits for an uncovered pane when a late confirmed exception arrives", async () => {
    const { pending } = mountList();
    const chat = openGhostChat();
    await settle();
    const cover = document.createElement("div");
    cover.setAttribute("aria-modal", "true");
    document.body.append(cover);
    try {
      pending.resolve([7]);
      await settle();
      expect(callsOf("mark_read")).toHaveLength(0);
      cover.remove();
      await vi.waitFor(() => expect(callsOf("mark_read")).toHaveLength(1));
      expect(chat.handlers.onread).toHaveBeenCalledTimes(1);
    } finally {
      cover.remove();
    }
  });

  it("discards the deferred read when the server reports the chat already read", async () => {
    const { pending } = mountList();
    const chat = openGhostChat();
    await settle();
    chat.component.receive({ type: "readInbox", peerId: 7, stillUnread: 0 });
    pending.resolve([7]);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(0);
  });

  it("does not clear the unread count on a late completion after revoking the exception", async () => {
    const { pending } = mountList();
    const receipt = deferredInvoke<void>("mark_read");
    const chat = openGhostChat();
    pending.resolve([7]);
    await settle();
    expect(callsOf("mark_read")).toHaveLength(1);
    await toggle(false);
    receipt.resolve(undefined);
    await settle();
    expect(chat.handlers.onread).not.toHaveBeenCalled();
  });

  it("rechecks a forum topic using its own latest id when the exception loads", async () => {
    const { pending } = mountList();
    stubCommand("forum_topic_history", { messages: [makeMessage(13)], nextBeforeId: null });
    stubCommand("forum_topic_mark_read", null);
    mountChat({
      appSettings: makeSettings({ ghostRead: true }),
      forumTopic: {
        id: 3, title: "Thread", iconColor: 0, iconEmojiId: null, topMessageId: 13, lastDate: 0,
        readInboxMaxId: 0, readOutboxMaxId: 0, unread: 1, pinned: false, closed: false,
        hidden: false, preview: "",
      },
    });
    await settle();
    expect(callsOf("forum_topic_mark_read")).toHaveLength(0);
    pending.resolve([7]);
    await settle();
    expect(callsOf("forum_topic_mark_read")).toHaveLength(1);
    expect(callsOf("forum_topic_mark_read")[0].args[0]).toMatchObject({ slot: "111", peerId: 7, topicId: 3, maxId: 13 });
    expect(callsOf("mark_read")).toHaveLength(0);
  });

  it("honours the same confirmed peer exception for voice playback", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    try {
      const { pending } = mountList();
      stubCommand("message_file", "C:/fake/test.ogg");
      stubCommand("mark_voice_read", null);
      const { target } = mountChat({
        appSettings: makeSettings({ ghostRead: true, ghostReadOnVoice: false }),
        cached: [makeMessage(502, { kind: "voice", playable: true, outgoing: false })],
      });
      await settle();
      target.querySelector<HTMLButtonElement>(".voice-play")!.click();
      await settle();
      const audio = target.querySelector("audio")!;
      Object.defineProperty(audio, "paused", { value: false });
      audio.dispatchEvent(new Event("playing"));
      expect(callsOf("mark_voice_read")).toHaveLength(0);
      pending.resolve([7]);
      await settle();
      audio.dispatchEvent(new Event("playing"));
      await settle();
      expect(callsOf("mark_voice_read")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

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