import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, screen } from "@testing-library/svelte";
import chatSource from "../Chat.svelte?raw";
import { saveSettings, settings } from "../../lib/settings.svelte";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { contextMenu } from "../../lib/menu.svelte";
import { toastState } from "../../lib/notify.svelte";
import { messageElement, mountChat, settle } from "../../lib/test-setup/chat";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";

beforeEach(() => {
  localStorage.clear();
  settings.antiSpamCollapse = true;
  settings.undoSendEnabled = false;
  settings.undoSendMode = "delayed";
  settings.undoSendSeconds = 5;
  saveSettings();
});

afterEach(() => {
  cleanup();
});

describe("Wave 7 chat polish", () => {
  it("enables pointer-events on UndoSendBar and wires Send Now & Cancel clicks", async () => {
    expect(chatSource).toContain(".chat-bottom-chrome > :global(.undo-bar)");
    expect(chatSource).toContain("pointer-events: auto;");

    settings.undoSendEnabled = true;
    settings.undoSendMode = "delayed";
    settings.undoSendSeconds = 5;
    saveSettings();

    const sentMsg = makeMessage(901, { outgoing: true, text: "Delayed hello" });
    stubCommand("submit_outgoing", () => ({ queued: false, messages: [sentMsg] }));

    mountChat({
      cached: [makeMessage(1, { text: "hi" })],
    });
    await settle(12);

    const textarea = document.querySelector("textarea")!;
    await fireEvent.input(textarea, { target: { value: "Delayed hello" } });
    await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await settle();

    expect(document.querySelector(".undo-bar")).not.toBeNull();
    expect(callsOf("submit_outgoing")).toHaveLength(0);

    await fireEvent.click(screen.getByRole("button", { name: "Отправить сейчас" }));
    await settle(12);
    expect(callsOf("submit_outgoing")).toHaveLength(1);
    expect(document.querySelector(".undo-bar")).toBeNull();

    // Now test Cancel restoring draft
    await fireEvent.input(textarea, { target: { value: "Restore me" } });
    await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await settle();
    expect(document.querySelector(".undo-bar")).not.toBeNull();

    await fireEvent.input(textarea, { target: { value: "New text" } });
    await fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    await settle();
    expect(document.querySelector(".undo-bar")).toBeNull();
    expect(textarea.value).toBe("Restore me\n\nNew text");
    expect(callsOf("submit_outgoing")).toHaveLength(1);
  });

  it("keeps the queued text and a newer draft when leaving the chat", async () => {
    settings.undoSendEnabled = true;
    const chat = mountChat({ cached: [makeMessage(1)] });
    await settle(12);

    const textarea = document.querySelector("textarea")!;
    await fireEvent.input(textarea, { target: { value: "Queued text" } });
    await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await fireEvent.input(textarea, { target: { value: "New draft" } });
    await settle();
    chat.unmount();

    expect(chat.handlers.ondraft).toHaveBeenLastCalledWith("Queued text\n\nNew draft", expect.anything());
    expect(callsOf("submit_outgoing")).toHaveLength(0);
  });

  it("revokes the sent message for everyone in the originating account", async () => {
    settings.undoSendEnabled = true;
    settings.undoSendMode = "revoke";
    stubCommand("submit_outgoing", () => ({ queued: false, messages: [makeMessage(901, { outgoing: true, text: "Revoke me" })] }));
    stubCommand("delete_messages", () => undefined);

    const chat = mountChat({ cached: [makeMessage(1)] });
    await settle(12);

    await fireEvent.input(document.querySelector("textarea")!, { target: { value: "Revoke me" } });
    await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await settle(12);
    expect(callsOf("submit_outgoing")).toHaveLength(1);

    await fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    await settle();
    expect(callsOf("delete_messages").map((call) => call.args[0])).toEqual([
      { slot: chat.slot, peerId: chat.dialog.id, ids: [901], forEveryone: true },
    ]);
  });

  it("queues a second delayed message without leaving a duplicate in the composer", async () => {
    settings.undoSendEnabled = true;
    stubCommand("submit_outgoing", () => ({ queued: false, messages: [makeMessage(901, { outgoing: true, text: "First" })] }));
    mountChat({ cached: [makeMessage(1)] });
    await settle(12);

    const textarea = document.querySelector("textarea")!;
    for (const value of ["First", "Second"]) {
      await fireEvent.input(textarea, { target: { value } });
      await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
      await settle(12);
    }

    expect(callsOf("submit_outgoing")).toHaveLength(1);
    expect(document.querySelector(".undo-bar")?.textContent).toContain("Second");
    expect(textarea.value).toBe("");
    await fireEvent.click(screen.getByRole("button", { name: "Отменить" }));
    expect(textarea.value).toBe("Second");
  });

  it("shows compact anchored .spam-confirm-pop for 33-sticker run", async () => {
    const stickers = Array.from({ length: 33 }, (_, i) =>
      makeMessage(100 + i, {
        kind: "sticker",
        outgoing: false,
        senderId: 7,
        senderName: "Alice",
        imageW: 512,
        imageH: 512,
        fileName: "cat.webp",
        fileSize: 2048,
        text: "",
        date: 1_700_000_000 + i,
      }),
    );

    mountChat({ cached: stickers });
    await settle(12);

    const badge = document.querySelector<HTMLButtonElement>(".spam-badge")!;
    expect(badge.textContent?.trim()).toBe("×33");

    await fireEvent.click(badge);
    await settle();

    const pop = document.querySelector(".spam-confirm-pop");
    expect(pop).not.toBeNull();
    expect(pop?.textContent).toContain("Раскрыть 33 стикеров?");
    expect(document.querySelector(".confirm")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Раскрыть" }));
    await settle();

    expect(document.querySelector(".spam-confirm-pop")).toBeNull();
    expect(document.querySelectorAll(".sticker").length).toBeGreaterThanOrEqual(25);
    expect(document.querySelector(".spam-collapse")).not.toBeNull();
  });

  it("renders SVG .read-eye in .read-sub and never 'прочитано' in <header>", async () => {
    stubCommand("chat_receipts", () => [{ maxId: 5, at: 1_700_000_100 }]);
    mountChat({
      cached: [makeMessage(5, { outgoing: true, date: 1_700_000_000 })],
      dialog: { kind: "user", readOutbox: 5 },
    });
    await settle(12);

    const headerText = document.querySelector(".chat header")?.textContent ?? "";
    expect(headerText).not.toContain("прочитано");

    const readSub = messageElement(5).querySelector(".read-sub");
    expect(readSub).not.toBeNull();
    expect(readSub?.querySelector("svg.read-eye")).not.toBeNull();
    expect(readSub?.textContent).not.toContain("проч.");
  });

  it("shows approximate activity timestamp next to 'был(а) недавно'", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    stubCommand("user_approx_activity", () => ({
      at: nowSec - 120,
      source: "group",
      chatTitle: "Dev Chat",
    }));

    mountChat({
      now: nowSec,
      cached: [makeMessage(1, { text: "hello" })],
      dialog: {
        kind: "user",
        presence: { kind: "recently", at: 0 },
      },
    });
    await settle(12);

    const status = document.querySelector(".chat header .status");
    expect(status?.textContent).toContain("был(а) недавно");
    const approx = status?.querySelector(".approx-time");
    expect(approx).not.toBeNull();
    expect(approx?.textContent).toMatch(/\(~\d{2}:\d{2}\)/);
    expect(approx?.getAttribute("title")).toContain("Dev Chat");
  });

  it("renders .album[data-count='10'] for a 10-photo album", async () => {
    const album = Array.from({ length: 10 }, (_, i) =>
      makeMessage(200 + i, {
        kind: "photo",
        groupedId: "alb-10",
        imageW: 800,
        imageH: 600,
        date: 1_700_000_000,
      }),
    );

    mountChat({ cached: album });
    await settle(12);

    const albumEl = document.querySelector(".album");
    expect(albumEl).not.toBeNull();
    expect(albumEl?.getAttribute("data-count")).toBe("10");
    expect(albumEl?.querySelectorAll(".cell")).toHaveLength(10);
  });

  it.each(["error", "empty", "bot-only"])("keeps the @all draft when recipients are unavailable (%s)", async (mode) => {
    stubCommand("group_members", () => {
      if (mode === "error") throw new Error("offline");
      return mode === "empty" ? [] : [{ id: 1, isBot: true, isSelf: false }];
    });
    mountChat({
      cached: [makeMessage(1, { peerId: -100, text: "hi" })],
      dialog: { id: -100, kind: "group", title: "Team" },
    });
    await settle(12);
    const input = document.querySelector("textarea")!;
    await fireEvent.input(input, { target: { value: "Hello @all" } });
    await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await settle(12);
    expect(callsOf("group_members")).toHaveLength(1);
    expect(callsOf("submit_outgoing")).toHaveLength(0);
    expect(callsOf("group_members")[0].args[0]).toMatchObject({ verifiedOnly: true });
    expect(input.value).toBe("Hello @all");
  });

  it("submits all mention batches when the outbox queues the first one", async () => {
    stubCommand("group_members", () => Array.from({ length: 36 }, (_, i) => ({
      id: i + 1, username: "testuser" + i, firstName: "", lastName: "", isSelf: false, isBot: false,
    })));
    stubCommand("submit_outgoing", () => ({ queued: true, messages: [] }));
    mountChat({ dialog: { id: -100, kind: "group", title: "Team" } });
    await settle(12);
    const input = document.querySelector("textarea")!;
    await fireEvent.input(input, { target: { value: "Hello @all" } });
    await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await settle(12);
    await vi.waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(2), { timeout: 2500 });
    const calls = callsOf("submit_outgoing");
    expect(calls[1].args[0]).toMatchObject({ submission: { body: "@testuser35" } });
    expect(input.value).toBe("");
  });

  it("reports partial @all send count when batch 2 fails after batch 1 is queued", async () => {
    stubCommand("group_members", () => Array.from({ length: 36 }, (_, i) => ({
      id: i + 1, username: "partuser" + i, firstName: "", lastName: "", isSelf: false, isBot: false,
    })));
    let attempt = 0;
    stubCommand("submit_outgoing", () => {
      attempt += 1;
      if (attempt === 1) return { queued: true, messages: [] };
      throw new Error("batch2 failed");
    });
    mountChat({ dialog: { id: -100, kind: "group", title: "Team" } });
    await settle(12);
    const input = document.querySelector("textarea")!;
    await fireEvent.input(input, { target: { value: "Hello @all" } });
    await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await vi.waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(2), { timeout: 2500 });
    await settle(12);
    expect(toastState.text).toBe("Принято частей @all: 1 из 2");
    expect(toastState.kind).toBe("error");
  });

  it("expands @all across batches while preserving silent and scheduled send options", async () => {
    stubCommand("group_members", () => Array.from({ length: 36 }, (_, i) => ({
      id: i + 1, username: "optuser" + i, firstName: "", lastName: "", isSelf: false, isBot: false,
    })));
    stubCommand("submit_outgoing", () => ({ queued: false, messages: [makeMessage(601, { outgoing: true, text: "sent" })] }));
    stubCommand("send_message", () => makeMessage(602, { outgoing: true, text: "scheduled" }));
    mountChat({ dialog: { id: -100, kind: "group", title: "Team" } });
    await settle(12);

    const input = document.querySelector("textarea")!;
    await fireEvent.input(input, { target: { value: "Ping @all" } });
    await fireEvent.contextMenu(screen.getByRole("button", { name: "Отправить" }));
    await settle();
    const silentItem = contextMenu.items.find((item) => item.label === "Отправить без звука")!;
    silentItem.action();
    await vi.waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(2), { timeout: 2500 });
    for (const call of callsOf("submit_outgoing")) {
      expect(call.args[0]).toMatchObject({ submission: { silent: true } });
    }
    expect((callsOf("submit_outgoing")[0].args[0] as { submission: { body: string } }).submission.body).toContain("@optuser0");
    expect((callsOf("submit_outgoing")[1].args[0] as { submission: { body: string } }).submission.body).toBe("@optuser35");

    await fireEvent.input(input, { target: { value: "Later @all" } });
    await fireEvent.contextMenu(screen.getByRole("button", { name: "Отправить" }));
    await settle();
    const scheduleItem = contextMenu.items.find((item) => item.label === "Отложить отправку…")!;
    scheduleItem.action();
    await settle(12);
    await fireEvent.click(screen.getByRole("button", { name: "Запланировать" }));
    await vi.waitFor(() => expect(callsOf("send_message")).toHaveLength(2), { timeout: 2500 });
    for (const call of callsOf("send_message")) {
      expect((call.args[0] as { scheduleDate?: number }).scheduleDate).toBeTypeOf("number");
    }
    expect((callsOf("send_message")[0].args[0] as { text: string }).text).toContain("@optuser0");
    expect((callsOf("send_message")[1].args[0] as { text: string }).text).toBe("@optuser35");
  });

  it("suggests and expands @all via group_members in group chats", async () => {
    stubCommand("group_members", () => [
      { id: 1, username: "alice", firstName: "Alice", lastName: "", isBot: false, isSelf: false },
      { id: 2, username: null, firstName: "Bob", lastName: "S", isBot: false, isSelf: false },
      { id: 3, username: "helper_bot", firstName: "Bot", lastName: "", isBot: true, isSelf: false },
      { id: 42, username: "me", firstName: "Me", lastName: "", isBot: false, isSelf: true },
    ]);
    stubCommand("submit_outgoing", () => ({ queued: false, messages: [makeMessage(501, { outgoing: true, text: "sent" })] }));

    mountChat({
      cached: [makeMessage(1, { peerId: -100, text: "hi" })],
      dialog: { id: -100, kind: "group", title: "Team" },
    });
    await settle(12);

    const textarea = document.querySelector("textarea")!;
    await fireEvent.input(textarea, { target: { value: "Hey @al" } });
    await settle();

    const suggest = document.querySelector(".mention-suggest");
    expect(suggest).not.toBeNull();
    await fireEvent.click(suggest!);
    await settle();
    expect((document.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Hey @all ");

    await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await settle(12);

    expect(callsOf("group_members")).toHaveLength(1);
    const sendCalls = callsOf("submit_outgoing");
    expect(sendCalls).toHaveLength(1);
    const sentText = (sendCalls[0].args[0] as { submission: { body: string } }).submission.body;
    expect(sentText).toContain("@alice");
    expect(sentText).toContain("[Bob S](tg://user?id=2)");
    expect(sentText).not.toContain("helper_bot");
    expect(sentText).not.toContain("@me");
  });
});
