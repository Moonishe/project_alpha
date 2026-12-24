import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { formatDay, formatTime } from "../../lib/ipc";
import chatSource from "../Chat.svelte?raw";
import { contextMenu } from "../../lib/menu.svelte";
import { settings } from "../../lib/settings.svelte";
import {
  click,
  messageElement,
  mountChat,
  openContextMenu,
  runMenuAction,
  settle,
} from "../../lib/test-setup/chat";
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

  async function openKeyboardInfo() {
    mountChat({ slot: "111", dialog: { id: 7, kind: "user", title: "Alice" }, cached: [makeMessage(5)] });
    await settle();
    const input = document.querySelector<HTMLTextAreaElement>("footer textarea")!;
    input.focus();
    openContextMenu(messageElement(5));
    runMenuAction("Информация о сообщении");
    await settle();
    const dialog = document.querySelector<HTMLElement>('.revisions[aria-label="Информация о сообщении"]')!;
    expect(dialog).toBeTruthy();
    return { input, dialog };
  }

  it.each(["repeat", "composing", "prevented", "higher"])("leaves message info open for %s Escape", async (kind) => {
    const { input, dialog } = await openKeyboardInfo();
    const above = document.createElement("button");
    if (kind === "higher") {
      above.className = "modal";
      above.style.zIndex = "9999";
      document.body.appendChild(above);
      above.focus();
    }
    try {
      const esc = new KeyboardEvent("keydown", {
        key: "Escape", bubbles: true, cancelable: true, repeat: kind === "repeat", isComposing: kind === "composing",
      });
      if (kind === "prevented") esc.preventDefault();
      window.dispatchEvent(esc);
      await settle();
      expect(dialog.isConnected).toBe(true);
      if (kind === "higher") expect(document.activeElement).toBe(above);
    } finally {
      above.remove();
    }
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(input);
  });

  it("wraps keyboard focus around visible controls in message info", async () => {
    const { dialog } = await openKeyboardInfo();
    const box = dialog.querySelector<HTMLElement>(".revisions-box")!;
    const first = box.querySelector<HTMLButtonElement>("button")!;
    const last = document.createElement("button");
    const hidden = document.createElement("button");
    hidden.hidden = true;
    box.append(last, hidden);
    first.focus();
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement === last).toBe(true);
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.activeElement === first).toBe(true);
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
    contextMenu.items.find((i) => i.label === "Информация о сообщении")?.action();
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
    contextMenu.items.find((i) => i.label === "Информация о сообщении")?.action();
    await settle();

    const infoText = document.querySelector(".msg-info")?.textContent ?? "";
    expect(infoText).toContain("Не прочитано (хотя был(а) в сети");
  });

  it("#5c shows group read participants and reaction authors in extended Info card", async () => {
    stubCommand("message_read_participants", () => [
      { userId: 42, name: "Alice", photoId: null, date: 1_700_000_300 },
      { userId: 43, name: "Bob", photoId: null, date: 1_700_000_400 },
    ]);
    stubCommand("message_reactions_list", () => ({
      entries: [
        { peerId: 42, name: "Alice", photoId: null, emoji: "👍", date: 1_700_000_350 },
      ],
      total: 1,
      nextOffset: null,
    }));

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
    contextMenu.items.find((i) => i.label === "Информация о сообщении")?.action();
    await settle();

    const infoText = document.querySelector(".msg-info")?.textContent ?? "";
    expect(infoText).toContain("Прочитали (2)");
    expect(infoText).toContain("Alice");
    expect(infoText).toContain("Bob");
    expect(infoText).toContain("Реакции (1)");
  });

  it("only offers Instant View for visible links or standalone webpages", async () => {
    const hidden = "https://example.com/hidden-w4";
    const publicUrl = "https://example.com/public";
    const standalone = "https://example.com/standalone";
    const web = (url: string) => ({ url, title: "", description: "", site: "" });
    stubCommand("load_instant_view", () => null);
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, { text: "Open private", entities: [
          { kind: "textUrl", offset: 5, length: 7, target: hidden },
          { kind: "spoiler", offset: 5, length: 7 },
        ] }),
        makeMessage(2, { text: hidden, web: web(hidden), entities: [
          { kind: "spoiler", offset: 8, length: 7 },
        ] }),
        makeMessage(3, { text: "private public", web: web(hidden), entities: [
          { kind: "textUrl", offset: 0, length: 7, target: hidden },
          { kind: "spoiler", offset: 0, length: 7 },
          { kind: "textUrl", offset: 8, length: 6, target: publicUrl },
        ] }),
        makeMessage(4, { text: "", web: web(standalone) }),
      ],
    });
    await settle();

    for (const id of [1, 2]) {
      openContextMenu(messageElement(id));
      expect(contextMenu.items.some(i => i.label === "Instant View")).toBe(false);
    }
    openContextMenu(messageElement(3));
    runMenuAction("Instant View");
    await vi.waitFor(() => expect(callsOf("load_instant_view").length).toBe(1));
    expect(JSON.stringify(callsOf("load_instant_view"))).toContain(publicUrl);
    expect(JSON.stringify(callsOf("load_instant_view"))).not.toContain(hidden);
    openContextMenu(messageElement(4));
    runMenuAction("Instant View");
    await vi.waitFor(() => expect(JSON.stringify(callsOf("load_instant_view"))).toContain(standalone));
  });

  it("conceals hidden webpage metadata until deliberate reveal, without opening it", async () => {
    const hidden = "https://example.com/hidden-card";
    const publicUrl = "https://example.com/public-card";
    const standalone = "https://example.com/standalone-card";
    const web = (url: string, title: string) => ({
      url, title, description: title + " description", site: title + " site",
    });
    const hiddenRow = makeMessage(1, {
      text: "private public",
      entities: [
        { kind: "textUrl", offset: 0, length: 7, target: hidden },
        { kind: "spoiler", offset: 0, length: 7 },
        { kind: "textUrl", offset: 8, length: 6, target: publicUrl },
      ],
      web: web(hidden, "Private headline"),
    });
    const view = mountChat({
      slot: "111",
      cached: [
        hiddenRow,
        makeMessage(2, {
          text: "private public", entities: hiddenRow.entities,
          web: web(publicUrl, "Public headline"),
        }),
        makeMessage(3, { text: "", web: web(standalone, "Standalone headline") }),
        makeMessage(4, {
          text: hidden, entities: [{ kind: "spoiler", offset: 8, length: 7 }],
          web: web(hidden, "Plain concealed headline"),
        }),
      ],
    });
    await settle();
    const card = (id: number) => messageElement(id).querySelector<HTMLButtonElement>(".web")!;
    expect(card(1).textContent).toContain("Показать скрытое превью");
    expect(card(1).outerHTML).not.toContain("Private headline");
    expect(card(1).outerHTML).not.toContain(hidden);
    expect(card(4).textContent).toContain("Показать скрытое превью");
    expect(card(4).outerHTML).not.toContain("Plain concealed headline");
    expect(card(2).textContent).toContain("Public headline description");
    expect(card(3).textContent).toContain("Standalone headline description");

    card(1).click();
    await settle();
    expect(card(1).textContent).toContain("Private headline description");
    expect(callsOf("open_checked_external_url")).toHaveLength(0);
    expect(callsOf("load_instant_view")).toHaveLength(0);
    expect(card(4).outerHTML).not.toContain("Plain concealed headline");

    view.component.receive({ type: "edited", message: { ...hiddenRow, web: web(hidden, "Revised private headline") } });
    await settle();
    expect(card(1).textContent).toContain("Показать скрытое превью");
    expect(card(1).outerHTML).not.toContain("Revised private headline");
    card(1).click();
    await settle();
    expect(card(1).textContent).toContain("Revised private headline description");
    expect(callsOf("open_checked_external_url")).toHaveLength(0);
    card(1).click();
    await vi.waitFor(() => expect(callsOf("open_checked_external_url")).toHaveLength(1));
    expect(JSON.stringify(callsOf("open_checked_external_url"))).toContain(hidden);
    card(2).click();
    await vi.waitFor(() => expect(callsOf("open_checked_external_url")).toHaveLength(2));
    expect(JSON.stringify(callsOf("open_checked_external_url"))).toContain(publicUrl);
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
    expect(messageElement(2).querySelector(".todo-title")?.textContent).toContain("Список дел");
    expect(messageElement(2).querySelector(".todo-title")?.textContent).not.toContain("Buy milk");
    messageElement(2).querySelector<HTMLButtonElement>(".todo-legacy-reveal")!.click();
    await settle();
    expect(messageElement(2).querySelector(".todo-title")?.textContent).toContain("Buy milk");
    expect(messageElement(2).querySelector(".todo-item")?.textContent).toContain("Write tests");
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

  it("collapses and expands todo cards from their compact header control", async () => {
    mountChat({
      slot: "111",
      cached: [makeMessage(9, { kind: "todo", text: "", fileName: "First item\nSecond item\nThird item" })],
    });
    await settle();

    const message = messageElement(9);
    message.querySelector<HTMLButtonElement>(".todo-legacy-reveal")!.click(); await settle();
    const toggle = message.querySelector<HTMLButtonElement>(".todo-toggle");
    const card = message.querySelector<HTMLElement>(".todo-special");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(toggle?.getAttribute("aria-label")).toBe("Свернуть список дел");
    expect(card?.classList.contains("todo-collapsed")).toBe(false);
    expect(message.querySelectorAll(".todo-item")).toHaveLength(2);

    toggle?.click();
    await settle();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.getAttribute("aria-label")).toBe("Развернуть список дел");
    expect(card?.classList.contains("todo-collapsed")).toBe(true);
    expect(message.querySelector(".todo-body")?.getAttribute("aria-hidden")).toBe("true");

    toggle?.click();
    await settle();
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(card?.classList.contains("todo-collapsed")).toBe(false);
    expect(message.querySelector(".todo-body")?.getAttribute("aria-hidden")).toBe("false");
  });

  it("keeps the first marked task in an untitled list and skips empty controls", async () => {
    mountChat({ slot: "111", cached: [
      makeMessage(11, { kind: "todo", text: "", fileName: "☑ First\n☐ Second" }),
      makeMessage(12, { kind: "todo", text: "", fileName: "Title only" }),
    ] });
    await settle();
    const list = messageElement(11);
    expect(list.querySelector(".todo-title")?.textContent).toContain("Список дел");
    expect(list.querySelectorAll(".todo-item")).toHaveLength(0);
    expect(list.textContent).not.toContain("First");
    list.querySelector<HTMLButtonElement>(".todo-legacy-reveal")!.click();
    messageElement(12).querySelector<HTMLButtonElement>(".todo-legacy-reveal")!.click();
    await settle();
    const items = list.querySelectorAll(".todo-item");
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain("First");
    expect(items[0].querySelector(".todo-done")?.textContent).toBe("✓");
    expect(items[1].querySelector(".todo-done")).toBeNull();
    expect(items[0].querySelector(".todo-item-text")?.textContent).toBe("First");
    expect(items[0].querySelector(".todo-sr-status")?.textContent).toContain("Выполнено");
    expect(items[1].querySelector(".todo-sr-status")?.textContent).toContain("Не выполнено");
    expect(messageElement(12).querySelector(".todo-toggle")).toBeNull();
  });

  it("preserves checkbox-prefixed todo titles encoded with a word joiner", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(13, { kind: "todo", text: "", fileName: "\u2060☐ Release\n☑ Ship\n☐ Tag" }),
      ],
    });
    await settle();
    const list = messageElement(13);
    list.querySelector<HTMLButtonElement>(".todo-legacy-reveal")!.click(); await settle();
    expect(list.querySelector(".todo-title")?.textContent).toContain("☐ Release");
    const items = list.querySelectorAll(".todo-item");
    expect(items).toHaveLength(2);
    expect(items[0].querySelector(".todo-item-text")?.textContent).toBe("Ship");
    expect(items[1].querySelector(".todo-item-text")?.textContent).toBe("Tag");
  });

  it("keeps long todo lists fully expandable without a fixed height cap", async () => {
    const items = Array.from({ length: 100 }, (_, index) => `Item ${index + 1}`).join("\n");
    mountChat({ slot: "111", cached: [makeMessage(10, { kind: "todo", text: "", fileName: `Checklist\n${items}` })] });
    await settle();
    const message = messageElement(10);
    message.querySelector<HTMLButtonElement>(".todo-legacy-reveal")!.click(); await settle();
    expect(message.querySelectorAll(".todo-item")).toHaveLength(100);
    expect(message.querySelector(".todo-item:last-child")?.textContent).toContain("Item 100");
    expect(chatSource).toMatch(/\.todo-body\s*\{[^}]*grid-template-rows:\s*1fr/);
    expect(chatSource).toMatch(/\.todo-collapsed \.todo-body\s*\{[^}]*grid-template-rows:\s*0fr/);
    expect(chatSource).not.toMatch(/\.todo-body\s*\{[^}]*max-height:\s*\d+px/s);
    expect(message.querySelector(".todo-body")?.getAttribute("aria-hidden")).toBe("false");
  });

  it("#14 opens channel comments, loads thread, sends reply with topMsgId, and closes on Escape", async () => {
    stubCommand("get_discussion_message", () => ({
      discussionPeerId: -2002,
      topMsgId: 777,
      readInboxMaxId: null,
      unreadCount: 0,
      post: null,
    }));
    stubCommand("get_replies", () => ({
      rows: [
        makeMessage(801, { peerId: -2002, senderId: 55, senderName: "Commenter", text: "First!" }),
      ],
      total: 4,
      nextOffsetId: null,
      hasMore: false,
    }));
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
    expect(btn?.textContent).toContain("4 комментария");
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
    stubCommand("get_replies", () => ({
      rows: [
        makeMessage(801, { peerId: -2002, senderId: 55, senderName: "Commenter", text: "First!" }),
      ],
      total: 4,
      nextOffsetId: null,
      hasMore: false,
    }));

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
    contextMenu.items.find((i) => i.label === "Информация о сообщении")?.action();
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

  it("#2 channel post context menu does not contain 'Не скрывать рекламу в этом канале'", async () => {
    mountChat({
      slot: "111",
      dialog: { id: -1009, kind: "channel", title: "News Channel" },
      cached: [
        makeMessage(1, {
          peerId: -1009,
          text: "Channel announcement post",
        }),
      ],
    });
    await settle();

    const items = openContextMenu(messageElement(1));
    expect(items.some((item) => item.label === "Не скрывать рекламу в этом канале")).toBe(false);
  });

  it("Stage 1: chatWeekdayMode = 'iso' appends ISO weekday to .day divider without affecting forwards or info", async () => {
    const prevMode = settings.chatWeekdayMode;
    settings.chatWeekdayMode = "iso";
    try {
      const msgDate = 1_700_000_000;
      const fwdDate = msgDate - 86_400;
      const expectedIso = String(new Date(msgDate * 1000).getDay() || 7);

      mountChat({
        slot: "111",
        now: msgDate + 60,
        cached: [
          makeMessage(10, {
            date: msgDate,
            fwdName: "Source Channel",
            fwdDate,
            text: "Forwarded update",
          }),
        ],
      });
      await settle();

      const dayText = document.querySelector(".day span")?.textContent ?? "";
      expect(dayText).toBe(`${formatDay(msgDate)}, ${expectedIso}`);

      const fwdText = messageElement(10).querySelector(".fwd")?.textContent ?? "";
      expect(fwdText).toBe(`Переслано от Source Channel· ${formatDay(fwdDate)} ${formatTime(fwdDate)}`);

      openContextMenu(messageElement(10));
      runMenuAction("Информация о сообщении");
      await settle();

      const infoRows = [...document.querySelectorAll(".msg-info .msg-info-row")].map(
        (row) => row.textContent ?? "",
      );
      const sentRow = infoRows.find((r) => r.startsWith("Отправлено"));
      const origRow = infoRows.find((r) => r.startsWith("Дата оригинала"));
      expect(sentRow).toBe(`Отправлено${formatDay(msgDate)} · ${formatTime(msgDate)}`);
      expect(origRow).toBe(`Дата оригинала${formatDay(fwdDate)} · ${formatTime(fwdDate)}`);
    } finally {
      settings.chatWeekdayMode = prevMode;
    }
  });

  it("Stage 2: 'Технические данные' renders details and 'Скопировать JSON' writes sanitized 64-bit string IDs", async () => {
    const writes: string[] = [];
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          writes.push(text);
        }),
      },
    });

    try {
      stubCommand("message_technical_details", () => ({
        peerId: "9007199254740993",
        messageId: 12,
        senderId: "9007199254740995",
        sentAt: 1_700_000_012,
        dcId: 2,
        mimeType: "image/webp",
        width: 512,
        height: 512,
      }));
      stubCommand("message_details_export", () => ({
        schemaVersion: 1,
        peerId: "9007199254740993",
        messageId: 12,
        senderId: "9007199254740995",
        sentAt: 1_700_000_012,
        text: "secret body that must be stripped",
        mediaPath: "C:\\secret\\local.webp",
        accessHash: "secret-hash",
        media: {
          mimeType: "image/webp",
          stickerSetId: "9007199254740999",
          dcId: 2,
        },
      }));

      mountChat({
        slot: "111",
        cached: [makeMessage(12, { text: "Inspectable message" })],
      });
      await settle();

      openContextMenu(messageElement(12));
      runMenuAction("Информация о сообщении");
      await settle();

      const techBtn = [...document.querySelectorAll<HTMLButtonElement>(".msg-info-actions button")].find(
        (b) => b.textContent?.trim() === "Технические детали",
      );
      expect(techBtn).toBeDefined();
      techBtn!.click();
      await settle();

      expect(callsOf("message_technical_details")).toHaveLength(1);
      expect(callsOf("message_technical_details")[0].args[0]).toEqual({
        slot: "111",
        peerId: 7,
        messageId: 12,
      });

      const techText = document.querySelector(".tech-details-box")?.textContent ?? "";
      expect(techText).toContain("9007199254740993");
      expect(techText).toContain("9007199254740995");
      expect(techText).toContain("image/webp");
      expect(techText).toContain("512×512");
      expect(techText).toContain("DC 2");

      const copyJsonBtn = [...document.querySelectorAll<HTMLButtonElement>(".msg-info-actions button")].find(
        (b) => b.textContent?.trim() === "Скопировать JSON",
      );
      expect(copyJsonBtn).toBeDefined();
      copyJsonBtn!.click();
      await settle();

      expect(callsOf("message_details_export")).toHaveLength(1);
      expect(callsOf("message_details_export")[0].args[0]).toEqual({
        slot: "111",
        peerId: 7,
        messageId: 12,
      });
      expect(writes).toHaveLength(1);

      const exported = JSON.parse(writes[0]) as Record<string, unknown>;
      expect(exported).toEqual({
        schemaVersion: 1,
        peerId: "9007199254740993",
        messageId: 12,
        senderId: "9007199254740995",
        sentAt: 1_700_000_012,
        media: {
          mimeType: "image/webp",
          stickerSetId: "9007199254740999",
          dcId: 2,
        },
      });
      expect(typeof exported.peerId).toBe("string");
      expect(typeof exported.senderId).toBe("string");
      expect(writes[0]).not.toContain("secret body");
      expect(writes[0]).not.toContain("accessHash");
      expect(writes[0]).not.toContain("mediaPath");
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, "clipboard", prevClipboard);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
    }
  });

  it("Stage 3: 'Закрепить у себя' calls set_local_message_pin and pins drawer shows 'Открепить у всех' only when server === true", async () => {
    const localPinMsg = makeMessage(1, { text: "Local pin candidate" });
    const serverPinsPage = Array.from({ length: 20 }, (_, i) =>
      makeMessage(201 + i, { text: `Server pin ${201 + i}` }),
    );

    mountChat({
      slot: "111",
      cached: [localPinMsg, makeMessage(2, { text: "Regular message" })],
    });
    await settle();

    openContextMenu(messageElement(1));
    const sharedPinIndex = contextMenu.items.findIndex((i) => i.label === "Закрепить");
    expect(sharedPinIndex).toBeGreaterThanOrEqual(0);
    const pinItem = contextMenu.items[sharedPinIndex];
    const localPinItem = contextMenu.items[sharedPinIndex + 1];
    expect(pinItem?.icon).toBe("pin-shared");
    expect(localPinItem).toMatchObject({ label: "Закрепить у себя", icon: "pin-personal" });
    expect(pinItem.holdVariant?.action).toBe(localPinItem.action);
    localPinItem.action();
    await settle();

    expect(callsOf("set_local_message_pin")).toHaveLength(1);
    expect(callsOf("set_local_message_pin")[0].args[0]).toEqual({
      slot: "111",
      peerId: 7,
      messageId: 1,
      pinned: true,
    });
    expect(callsOf("pin_message")).toHaveLength(0);

    // Return a full 20-item server page without ID 1 so serverPinnedComplete is false
    // and message 1 resolves with server === "unknown".
    stubCommand("list_local_message_pins", () => [
      { peerId: 7, messageId: 1, pinnedAt: 1_700_000_050, message: localPinMsg },
    ]);
    stubCommand("shared_media", (args: unknown[]) => {
      const payload = args[0] as { kind?: string };
      return payload?.kind === "pinned" ? serverPinsPage : [];
    });

    click(".pin-all");
    await settle();

    const drawer = document.querySelector(".pins-drawer");
    expect(drawer).not.toBeNull();
    expect(
      callsOf("shared_media").some((c) => (c.args[0] as { kind?: string })?.kind === "pinned"),
    ).toBe(true);
    expect(callsOf("list_local_message_pins").length).toBeGreaterThanOrEqual(2);

    const rows = [...drawer!.querySelectorAll<HTMLElement>(".pins-drawer-row")];
    expect(rows).toHaveLength(21);

    const localRow = rows.find((r) => r.textContent?.includes("Local pin candidate"));
    expect(localRow).toBeDefined();
    expect(localRow!.querySelector(".pin-badge.local")?.textContent).toBe("У себя");
    expect(localRow!.querySelector(".pin-badge.server")).toBeNull();
    const localRowButtons = [...localRow!.querySelectorAll(".pins-row-btn")].map((b) =>
      b.textContent?.trim(),
    );
    expect(localRowButtons).toEqual(["Открепить у себя"]);
    expect(localRowButtons).not.toContain("Открепить у всех");

    const serverRow = rows.find((r) => r.textContent?.includes("Server pin 201"));
    expect(serverRow).toBeDefined();
    expect(serverRow!.querySelector(".pin-badge.server")?.textContent?.trim()).toBe("Общий");
    const serverRowButtons = [...serverRow!.querySelectorAll(".pins-row-btn")].map((b) =>
      b.textContent?.trim(),
    );
    expect(serverRowButtons).toEqual(["Открепить у всех"]);
  });

  it("makes Message Info modal draggable and resizable via floatingWindow handles", async () => {
    mountChat({
      slot: "111",
      cached: [makeMessage(5, { text: "Inspect me", senderName: "Alice" })],
    });
    await settle();

    openContextMenu(messageElement(5));
    runMenuAction("Информация о сообщении");
    await settle();

    const box = document.querySelector<HTMLElement>(".revisions-box");
    expect(box).not.toBeNull();
    expect(box!.querySelectorAll(".ox-fw-handle")).toHaveLength(8);
    expect(box!.querySelector("[data-window-drag]")).not.toBeNull();
    expect(box!.querySelector(".ox-fw-zoom")).toBeNull();
  });
});
