import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync, mount, unmount } from "svelte";
import BirthdaysPill from "../../lib/BirthdaysPill.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import EmojiPicker from "../../lib/EmojiPicker.svelte";
import GroupMentionsModal from "../../lib/GroupMentionsModal.svelte";
import MessageCleanerModal from "../../lib/MessageCleanerModal.svelte";
import { daysUntilBirthday } from "../../lib/birthdays";
import type { Folder, Message } from "../../lib/ipc";
import { foreignLayerOpen } from "../../lib/overlay";
import { allowedLinkHref, groupPieces, type Piece } from "../../lib/richText";
import { saveSettings, settings } from "../../lib/settings.svelte";
import {
  click,
  messageElement,
  messageMenuAction,
  mountChat,
  openContextMenu,
  settle,
} from "../../lib/test-setup/chat";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import DialogList from "../DialogList.svelte";

function makeFolder(id: number, title: string): Folder {
  return {
    id,
    title,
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
    pinnedPeers: [],
    exclude: [],
  };
}

function makeSpamMessage(id: number, text: string, date: number): Message {
  return makeMessage(id, {
    text,
    date,
    outgoing: false,
    senderId: 7,
    senderName: "Максим",
  });
}

function pressEscape(target: EventTarget): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

beforeEach(() => {
  settings.antiSpamCollapse = true;
  settings.folderPosition = "side";
  settings.avatarInDm = true;
  settings.hideDmHeaderAvatar = false;
  settings.showBirthdaysPill = true;
  saveSettings();
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("Wave 5 anti-spam, overlay Escape, side folders, DM avatars, and Groq UI", () => {
  it("collapses 5 identical messages to one bubble with x5, renders text once, and expands/collapses cleanly", async () => {
    const base = 1_700_000_000;
    const spam = [
      makeSpamMessage(101, "Ок, бегу!", base + 1),
      makeSpamMessage(102, "Ок, бегу!", base + 2),
      makeSpamMessage(103, "Ок, бегу!", base + 3),
      makeSpamMessage(104, "Ок, бегу!", base + 4),
      makeSpamMessage(105, "Ок, бегу!", base + 5),
    ];

    mountChat({ slot: "111", cached: spam });
    await settle();

    const badge = document.querySelector<HTMLButtonElement>(".spam-badge");
    expect(badge).not.toBeNull();
    expect(badge?.textContent?.trim()).toBe("×5");

    // Collapsed bubble must render the repeated text strictly ONCE (not 5 times).
    const rows = document.querySelectorAll(".row");
    expect(rows).toHaveLength(1);
    const matches = (rows[0].textContent ?? "").match(/Ок, бегу!/g) ?? [];
    expect(matches).toHaveLength(1);

    // Clicking ×5 expands into all 5 individual rows with a collapse control.
    click(".spam-badge");
    await settle();
    expect(document.querySelectorAll(".row")).toHaveLength(5);
    const collapseBtn = document.querySelector<HTMLButtonElement>(".spam-collapse");
    expect(collapseBtn?.textContent?.trim()).toBe("Свернуть серию");

    // Clicking "Свернуть серию" collapses back to 1 bubble with ×5.
    click(".spam-collapse");
    await settle();
    expect(document.querySelectorAll(".row")).toHaveLength(1);
    expect(document.querySelector(".spam-badge")?.textContent?.trim()).toBe("×5");
  });

  it("handles null chat_receipts without throwing TypeError", async () => {
    stubCommand("chat_receipts", () => null);
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { outgoing: true, text: "Привет" })],
    });
    await settle();
    expect(document.querySelectorAll(".row")).toHaveLength(1);
  });

  it("closes GroupMentionsModal and MessageCleanerModal on Escape even when mounted after Chat", async () => {
    // Chat mounts first (same DOM order as Main.svelte).
    mountChat({ slot: "111", cached: [makeMessage(1, { text: "Ping" })] });
    await settle();

    // 1) GroupMentionsModal
    const gmTarget = document.createElement("div");
    document.body.append(gmTarget);
    let gmInst: ReturnType<typeof mount> | null = null;
    const onGmClose = vi.fn(() => {
      if (gmInst) {
        unmount(gmInst);
        gmInst = null;
      }
    });
    gmInst = mount(GroupMentionsModal, { target: gmTarget, props: { onclose: onGmClose } });
    await settle();

    expect(foreignLayerOpen()).toBe(true);
    pressEscape(document.querySelector(".modal") ?? window);
    await settle();
    expect(onGmClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".modal")).toBeNull();

    // 2) MessageCleanerModal
    const mcTarget = document.createElement("div");
    document.body.append(mcTarget);
    let mcInst: ReturnType<typeof mount> | null = null;
    const onMcClose = vi.fn(() => {
      if (mcInst) {
        unmount(mcInst);
        mcInst = null;
      }
    });
    mcInst = mount(MessageCleanerModal, {
      target: mcTarget,
      props: { dialogs: [makeDialog()], onclose: onMcClose },
    });
    await settle();

    expect(foreignLayerOpen()).toBe(true);
    pressEscape(document.querySelector(".modal") ?? window);
    await settle();
    expect(onMcClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".modal")).toBeNull();
  });

  it("closes BirthdaysPill popover on Escape while leaving the active chat open", async () => {
    const today = new Date();
    stubCommand("upcoming_birthdays", () => [
      {
        peerId: 42,
        name: "Анна",
        photoId: null,
        day: today.getDate(),
        month: today.getMonth() + 1,
        year: 1998,
      },
    ]);

    mountChat({ slot: "111", cached: [makeMessage(1, { text: "Active chat" })] });
    const bdayTarget = document.createElement("div");
    document.body.append(bdayTarget);
    const bdayInst = mount(BirthdaysPill, {
      target: bdayTarget,
      props: { slot: "111", onopenchat: vi.fn() },
    });
    await settle();

    const pill = document.querySelector<HTMLButtonElement>(".bday-pill");
    expect(pill).not.toBeNull();
    pill!.click();
    flushSync();
    await settle();

    expect(document.querySelector(".bday-popover")).not.toBeNull();
    expect(foreignLayerOpen()).toBe(true);

    pressEscape(document.querySelector(".bday-popover") ?? window);
    await settle();

    expect(document.querySelector(".bday-popover")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
    unmount(bdayInst);
  });

  it("separates today and tomorrow birthdays into distinct segments with separate avatars in BirthdaysPill", async () => {
    const today = new Date();
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    stubCommand("upcoming_birthdays", () => [
      {
        peerId: 101,
        name: "Анна",
        photoId: null,
        day: today.getDate(),
        month: today.getMonth() + 1,
        year: 1998,
      },
      {
        peerId: 202,
        name: "Борис",
        photoId: null,
        day: tomorrow.getDate(),
        month: tomorrow.getMonth() + 1,
        year: 1996,
      },
    ]);

    const bdayTarget = document.createElement("div");
    document.body.append(bdayTarget);
    const bdayInst = mount(BirthdaysPill, {
      target: bdayTarget,
      props: { slot: "111", onopenchat: vi.fn() },
    });
    await settle();

    const segs = [...bdayTarget.querySelectorAll<HTMLElement>(".bday-seg")];
    expect(segs).toHaveLength(2);
    expect(bdayTarget.querySelector(".bday-sep")).not.toBeNull();

    expect(segs[0].dataset.daysUntil).toBe("0");
    expect(segs[0].querySelector(".bday-label")?.textContent?.trim()).toBe("Сегодня");
    expect(segs[0].querySelector("svg.ox-icon")?.getAttribute("aria-hidden")).toBe("true");
    expect(segs[0].querySelectorAll(".bday-ava")).toHaveLength(1);
    expect(segs[0].textContent).toContain("А");

    expect(segs[1].dataset.daysUntil).toBe("1");
    expect(segs[1].querySelector(".bday-label")?.textContent?.trim()).toBe("Завтра");
    expect(segs[1].querySelectorAll(".bday-ava")).toHaveLength(1);
    expect(segs[1].textContent).toContain("Б");

    unmount(bdayInst);
  });

  it("renders vertical side folder rail in DialogList and switches folders", async () => {
    const target = document.createElement("div");
    document.body.append(target);
    const inst = mount(DialogList, {
      target,
      props: {
        dialogs: [makeDialog({ id: 1, title: "Личный чат" })],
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
        compact: false,
        slot: "111",
        folders: [
          makeFolder(2, "Личные"),
          makeFolder(3, "Пк/Телефончи"),
          makeFolder(4, "Нейронки"),
          makeFolder(5, "Работа"),
        ],
      },
    });
    await settle();

    const wrap = target.querySelector(".folders-wrap.side");
    expect(wrap).not.toBeNull();
    const tabs = [...target.querySelectorAll<HTMLButtonElement>(".folders.side .tab")];
    expect(tabs.map((t) => t.querySelector(".tab-label")?.textContent?.trim())).toEqual([
      "Все чаты",
      "Личные",
      "Пк/Телефончи",
      "Нейронки",
      "Работа",
    ]);

    tabs[2].click();
    flushSync();
    expect(tabs[2].classList.contains("on")).toBe(true);
    unmount(inst);
  });

  it("renders incoming DM avatars when avatarInDm is enabled and offers Groq transcription on voice messages", async () => {
    const voiceMsg = makeMessage(201, {
      outgoing: false,
      senderId: 9,
      senderName: "Катя",
      text: "",
      kind: "voice",
      playable: true,
      duration: 17,
    });

    mountChat({
      slot: "111",
      dialog: { id: 9, kind: "user", title: "Катя" },
      cached: [voiceMsg],
    });
    await settle();

    expect(document.querySelector(".msg-avatar-btn")).not.toBeNull();
    expect(document.querySelector(".transcript-btn")).not.toBeNull();

    const labels = openContextMenu(messageElement(201)).map((item) => item.label);
    expect(labels).toContain("Расшифровать (Groq)");
  });

  it("closes ContextMenu over MediaViewer on Escape while keeping MediaViewer open", async () => {
    stubCommand("message_image", () => new Uint8Array([1, 2, 3]).buffer);

    mountChat({
      slot: "111",
      cached: [
        makeMessage(301, {
          kind: "photo",
          text: "",
          imageW: 640,
          imageH: 480,
        }),
      ],
    });
    const menuTarget = document.createElement("div");
    document.body.append(menuTarget);
    const menuInst = mount(ContextMenu, { target: menuTarget, props: {} });
    await settle();

    click('.message[data-key="301"] .single button');
    await settle();
    const viewerEl = document.querySelector<HTMLElement>(".viewer");
    expect(viewerEl).not.toBeNull();

    viewerEl!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    flushSync();
    await settle();
    expect(document.querySelector('.menu[role="menu"]')).not.toBeNull();

    pressEscape(window);
    await settle();
    expect(document.querySelector('.menu[role="menu"]')).toBeNull();
    expect(document.querySelector(".viewer")).not.toBeNull();
    unmount(menuInst);
  });

  it("keeps clicked EmojiPicker category tab selected with aria-selected=true", async () => {
    const target = document.createElement("div");
    document.body.append(target);
    const inst = mount(EmojiPicker, {
      target,
      props: { onpick: vi.fn(), onclose: vi.fn() },
    });
    await settle();

    const heartsTab = [...target.querySelectorAll<HTMLButtonElement>('.emoji-cats [role="tab"]')].find(
      (b) => b.getAttribute("aria-label") === "Сердца",
    );
    expect(heartsTab).toBeDefined();
    heartsTab!.click();
    flushSync();
    await settle();

    expect(heartsTab!.getAttribute("aria-selected")).toBe("true");
    unmount(inst);
  });

  it("passes null language to transcribe_media when groqLanguage is auto", async () => {
    settings.groqApiKey = "gsk_test_key";
    settings.groqLanguage = "auto";
    saveSettings();
    stubCommand("transcribe_media", () => "Расшифровка");

    mountChat({
      slot: "111",
      cached: [
        makeMessage(401, {
          outgoing: false,
          text: "",
          kind: "voice",
          playable: true,
          duration: 5,
        }),
      ],
    });
    await settle();

    click(".transcript-btn");
    await settle();

    const calls = callsOf("transcribe_media");
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toMatchObject({ language: null });
  });

  it("renders a single GroupMentionsModal toggle without duplicate DM row", async () => {
    const target = document.createElement("div");
    document.body.append(target);
    const inst = mount(GroupMentionsModal, {
      target,
      props: { onclose: vi.fn() },
    });
    await settle();

    const switches = [...target.querySelectorAll('[role="switch"]')];
    expect(switches).toHaveLength(2);
    expect(switches.map((s) => s.getAttribute("aria-label"))).toEqual([
      "Включить групповые упоминания",
      "Только в группах",
    ]);
    expect(target.textContent).toContain("Только в группах");
    expect(target.textContent).not.toContain("Разрешить в ЛС");
    unmount(inst);
  });
});

describe("Round 2 UX & data-logic regressions", () => {
  it("handles leap-year Feb 29 and invalid calendar birthdays safely", () => {
    expect(daysUntilBirthday(29, 2, new Date(2025, 1, 28))).toBe(0);
    expect(daysUntilBirthday(31, 4, new Date(2025, 3, 30))).toBe(Number.POSITIVE_INFINITY);
  });

  it("keeps groupPieces idempotent and rejects whitespace-only hrefs", () => {
    const pieces: Piece[] = [
      { text: "Цитата", styles: new Set(["quote", "bold"]), spoiler: 0 },
    ];
    expect(groupPieces(pieces)[0].quote).toBe(true);
    expect(groupPieces(pieces)[0].quote).toBe(true);
    expect(pieces[0].styles.has("quote")).toBe(true);
    expect(allowedLinkHref("   ")).toBeNull();
  });

  it("opens compact search flyout cleanly and closes on outside pointerdown", async () => {
    const target = document.createElement("div");
    document.body.append(target);
    const dialogs = [makeDialog({ id: 1, title: "Максим Котов", lastText: "Привет" })];
    const inst = mount(DialogList, {
      target,
      props: {
        dialogs,
        activeId: null,
        now: 1_700_000_000,
        loading: false,
        error: "",
        online: true,
        compact: true,
        slot: "111",
        folders: [],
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
      },
    });
    await settle();

    const searchBtn = target.querySelector<HTMLButtonElement>('button[aria-label="Поиск"]');
    expect(searchBtn).not.toBeNull();
    searchBtn!.click();
    flushSync();
    await settle();

    const pane = target.querySelector(".pane.compact");
    expect(pane?.classList.contains("searching")).toBe(true);
    expect(target.querySelector(".compact-search")).not.toBeNull();
    expect(target.querySelector(".title")?.textContent).toContain("Максим Котов");

    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    flushSync();
    await settle();

    expect(pane?.classList.contains("searching")).toBe(false);
    expect(target.querySelector(".compact-search")).toBeNull();
    unmount(inst);
  });

  it("preserves unsent draft when unmounting Chat while editing a message", async () => {
    const view = mountChat({
      slot: "111",
      initialDraft: "Неотправленный черновик",
      cached: [
        makeMessage(501, {
          outgoing: true,
          text: "Старый текст сообщения",
          kind: "text",
        }),
      ],
    });
    await settle();

    messageMenuAction(501, "Изменить");
    await settle();

    view.handlers.ondraft.mockClear();
    view.unmount();

    const lastCall = view.handlers.ondraft.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe("Неотправленный черновик");
  });
});
