import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { contextMenu } from "../../lib/menu.svelte";
import { click, messageElement, mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";

describe("Chat Stage 2 (Wave C & D)", () => {
  it("#1 mounts MediaViewer for photo and round video with prev/next navigation", async () => {
    stubCommand("message_image", () => new Uint8Array([1, 2, 3]).buffer);
    stubCommand("message_file", () => new Uint8Array([4, 5, 6]).buffer);

    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          kind: "photo",
          text: "",
          imageW: 800,
          imageH: 600,
          playable: false,
        }),
        makeMessage(2, {
          kind: "round",
          text: "",
          imageW: 320,
          imageH: 320,
          playable: true,
          duration: 12,
        }),
      ],
    });
    await settle();

    click('.message[data-key="1"] .single button');
    await settle();

    expect(document.querySelector(".viewer")).not.toBeNull();
    expect(document.querySelector(".viewer .round-frame")).toBeNull();
    expect(document.querySelector(".viewer .viewer-prev")).toBeNull();
    expect(document.querySelector(".viewer .viewer-next")).not.toBeNull();

    click(".viewer .viewer-next");
    await settle();

    expect(document.querySelector(".viewer .round-frame")).not.toBeNull();
    expect(document.querySelector(".viewer .viewer-prev")).not.toBeNull();
    expect(document.querySelector(".viewer .viewer-next")).toBeNull();

    click(".viewer .viewer-prev");
    await settle();

    expect(document.querySelector(".viewer .round-frame")).toBeNull();
  });

  it("#7 renders reaction mini-avatars and hover tooltip from reaction.recent", async () => {
    mountChat({
      slot: "111",
      dialog: { id: 7, kind: "group", title: "Dev Chat" },
      cached: [
        makeMessage(1, {
          senderId: 42,
          senderName: "Alice",
          reactions: [
            {
              emoji: "🔥",
              count: 2,
              mine: false,
              recent: [
                { peerId: 42, date: 1_700_000_100 },
                { peerId: 99, date: 1_700_000_200 },
              ],
            },
          ],
        }),
      ],
    });
    await settle();

    const pill = document.querySelector<HTMLButtonElement>('.message[data-key="1"] .reaction');
    expect(pill).not.toBeNull();
    expect(pill?.querySelectorAll(".react-avatars .avatar").length).toBe(2);
    expect(pill?.title).toContain("Alice");
    expect(pill?.title).toContain("Пользователь 99");
  });

  it("#5a shows read receipt timestamp in extended Info card when message_read_at resolves", async () => {
    stubCommand("message_read_at", () => 1_700_000_500);

    mountChat({
      slot: "111",
      dialog: { id: 7, kind: "user", title: "Alice", readOutbox: 10 },
      cached: [
        makeMessage(5, {
          outgoing: true,
          senderId: 1,
          senderName: "Me",
          date: 1_700_000_100,
        }),
      ],
    });
    await settle();

    messageElement(5).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    contextMenu.items.find((i) => i.label === "Информация")?.action();
    await settle();

    const infoText = document.querySelector(".msg-info")?.textContent ?? "";
    expect(infoText).toContain("Прочитано");
  });

  it("#5b shows unread with later last-seen time when contact_last_seen > message.date", async () => {
    stubCommand("contact_last_seen", () => ({ kind: "offline", at: 1_700_000_900 }));

    mountChat({
      slot: "111",
      dialog: { id: 7, kind: "user", title: "Alice", readOutbox: 1, presence: null },
      cached: [
        makeMessage(5, {
          outgoing: true,
          senderId: 1,
          senderName: "Me",
          date: 1_700_000_100,
        }),
      ],
    });
    await settle();

    messageElement(5).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    contextMenu.items.find((i) => i.label === "Информация")?.action();
    await settle();

    const infoText = document.querySelector(".msg-info")?.textContent ?? "";
    expect(infoText).toContain("Не прочитано (хотя был(а) в сети");
  });

  it("#5c shows group read participants and reaction authors in extended Info card", async () => {
    stubCommand("message_read_participants", () => [
      { userId: 42, name: "Alice", photoId: null, date: 1_700_000_300 },
      { userId: 43, name: "Bob", photoId: null, date: 1_700_000_400 },
    ]);
    stubCommand("message_reactions_list", () => [
      { peerId: 42, name: "Alice", photoId: null, emoji: "👍", date: 1_700_000_350 },
    ]);

    mountChat({
      slot: "111",
      dialog: { id: -1001, kind: "group", title: "Team" },
      cached: [
        makeMessage(10, {
          peerId: -1001,
          outgoing: true,
          senderId: 1,
          senderName: "Me",
          reactions: [{ emoji: "👍", count: 1, mine: false }],
        }),
      ],
    });
    await settle();

    messageElement(10).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    contextMenu.items.find((i) => i.label === "Информация")?.action();
    await settle();

    const infoText = document.querySelector(".msg-info")?.textContent ?? "";
    expect(infoText).toContain("Прочитали (2)");
    expect(infoText).toContain("Alice");
    expect(infoText).toContain("Bob");
    expect(infoText).toContain("Реакции (1)");
  });

  it("#13 renders special media cards and respects invertMedia ordering", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, { kind: "paid_media", text: "", fileName: "100 Stars" }),
        makeMessage(2, { kind: "todo", text: "", fileName: "Buy milk\nWrite tests" }),
        makeMessage(3, { kind: "giveaway", text: "", fileName: "Telegram Premium" }),
        makeMessage(4, {
          kind: "photo",
          text: "Caption above photo",
          imageW: 640,
          imageH: 480,
          invertMedia: true,
        }),
      ],
    });
    await settle();

    expect(messageElement(1).querySelector(".special-media")?.textContent).toContain("Платный контент");
    expect(messageElement(1).querySelector(".special-media")?.textContent).toContain("100 Stars");
    expect(messageElement(2).querySelector(".special-media")?.textContent).toContain("Список дел");
    expect(messageElement(2).querySelector(".special-text")?.textContent).toContain("Buy milk\nWrite tests");
    expect(messageElement(3).querySelector(".special-media")?.textContent).toContain("Розыгрыш");

    const msg4 = messageElement(4);
    const inverted = msg4.querySelector(".inverted-text");
    const single = msg4.querySelector(".single");
    expect(inverted?.textContent).toContain("Caption above photo");
    expect(single).not.toBeNull();
    expect(
      Boolean(inverted && single && inverted.compareDocumentPosition(single) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it("#14 opens channel comments, loads thread, sends reply with topMsgId, and closes on Escape", async () => {
    stubCommand("get_discussion_message", () => ({
      discussionPeerId: -2002,
      topMsgId: 777,
      readInboxMaxId: null,
      unreadCount: 0,
      post: null,
    }));
    stubCommand("get_replies", () => [
      makeMessage(801, { peerId: -2002, senderId: 55, senderName: "Commenter", text: "First!" }),
    ]);
    stubCommand("send_message", (args: unknown) => {
      const a = args as { peerId: number; text: string; replyTo: number | null };
      return makeMessage(802, {
        peerId: a.peerId,
        outgoing: true,
        senderId: 1,
        senderName: "Me",
        text: a.text,
        replyToId: a.replyTo,
      });
    });

    mountChat({
      slot: "111",
      dialog: { id: -1009, kind: "channel", title: "News Channel" },
      cached: [
        makeMessage(50, {
          peerId: -1009,
          text: "Channel announcement",
          comments: true,
          repliesCount: 4,
        }),
      ],
    });
    await settle();

    const btn = document.querySelector<HTMLButtonElement>('.message[data-key="50"] .comments-btn');
    expect(btn?.textContent).toContain("4 комментариев");
    btn?.click();
    await settle();

    const panel = document.querySelector(".comments-panel");
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("First!");

    const textarea = panel?.querySelector<HTMLTextAreaElement>("textarea");
    expect(textarea).not.toBeNull();
    if (textarea) {
      textarea.value = "Nice post";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
    await settle();

    const sendBtn = panel?.querySelector<HTMLButtonElement>(".send-btn");
    sendBtn?.click();
    await settle();

    const sendCalls = callsOf("send_message");
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0].args[0]).toMatchObject({
      peerId: -2002,
      text: "Nice post",
      replyTo: 777,
    });
    expect(document.querySelector('.message[data-key="50"] .comments-btn')?.textContent).toContain("5 комментариев");

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();

    expect(document.querySelector(".comments-panel")).toBeNull();
  });

  it("CommentsPanel Escape cancels replyTarget first, then closes panel on second Escape", async () => {
    stubCommand("get_discussion_message", () => ({
      discussionPeerId: -2002,
      topMsgId: 777,
      readInboxMaxId: null,
      unreadCount: 0,
      post: null,
    }));
    stubCommand("get_replies", () => [
      makeMessage(801, { peerId: -2002, senderId: 55, senderName: "Commenter", text: "First!" }),
    ]);

    mountChat({
      slot: "111",
      dialog: { id: -1009, kind: "channel", title: "News Channel" },
      cached: [
        makeMessage(50, {
          peerId: -1009,
          text: "Channel announcement",
          comments: true,
          repliesCount: 1,
        }),
      ],
    });
    await settle();

    document.querySelector<HTMLButtonElement>('.message[data-key="50"] .comments-btn')?.click();
    await settle();

    const panel = document.querySelector(".comments-panel")!;
    panel.querySelector<HTMLButtonElement>(".reply-btn")?.click();
    await settle();
    expect(panel.querySelector(".reply-chip-label")?.textContent).toContain("Commenter");

    // First Escape cancels replyTarget, keeping panel open.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector(".comments-panel")).not.toBeNull();
    expect(document.querySelector(".comments-panel .reply-chip-label")).toBeNull();

    // Second Escape closes the panel.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector(".comments-panel")).toBeNull();
  });

  it("renders text when invertMedia is true on a document without pictures/web", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(60, {
          kind: "document",
          fileName: "report.pdf",
          fileSize: 1024,
          text: "Document caption must remain visible",
          invertMedia: true,
        }),
      ],
    });
    await settle();

    const msg = messageElement(60);
    expect(msg.querySelector(".inverted-text")).toBeNull();
    expect(msg.querySelector(".body .text")?.textContent).toContain("Document caption must remain visible");
  });

  it("openMessageInfo shows 'Не прочитано (сейчас в сети)' when presence.kind === 'online'", async () => {
    mountChat({
      slot: "111",
      dialog: {
        id: 7,
        kind: "user",
        title: "Alice",
        readOutbox: 1,
        presence: { kind: "online", at: 2_000_000_000 },
      },
      cached: [
        makeMessage(5, {
          outgoing: true,
          senderId: 1,
          senderName: "Me",
          date: 1_700_000_100,
        }),
      ],
    });
    await settle();

    messageElement(5).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    contextMenu.items.find((i) => i.label === "Информация")?.action();
    await settle();

    const infoText = document.querySelector(".msg-info")?.textContent ?? "";
    expect(infoText).toContain("Не прочитано (сейчас в сети)");
  });

  it("view(photoMsg, '') displays loading then error when message_image rejects", async () => {
    let rejectImg!: (err: unknown) => void;
    stubCommand("message_image", () => new Promise((_, reject) => {
      rejectImg = reject;
    }));

    mountChat({
      slot: "111",
      cached: [
        makeMessage(70, {
          kind: "photo",
          text: "",
          imageW: 800,
          imageH: 600,
        }),
      ],
    });
    await settle();

    // First message_image call happens when MessageImage mounts; wait for it to be captured,
    // or click the photo button directly while thumbnail is empty.
    click('.message[data-key="70"] .single button');
    await settle();

    expect(document.querySelector(".viewer .viewer-loading")).not.toBeNull();

    rejectImg(new Error("Image fetch failed"));
    await settle();

    expect(document.querySelector(".viewer .viewer-loading")).toBeNull();
    expect(document.querySelector(".viewer .viewer-state.error")?.textContent).toContain("Image fetch failed");
  });
});
