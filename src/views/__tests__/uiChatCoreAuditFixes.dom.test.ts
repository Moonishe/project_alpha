import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { fireEvent, waitFor } from "@testing-library/svelte";
import { closeMenu, contextMenu } from "../../lib/menu.svelte";
import { settings } from "../../lib/settings.svelte";
import {
  click,
  clickSend,
  failedJobs,
  mountChat,
  openContextMenu,
  query,
  settle,
  typeDraft,
} from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, deferredOutgoing, stubCommand } from "../../lib/test-setup/tauri";

describe("ui-chat-core Chat.svelte audit fixes", () => {
  const prevCustomEmoji = settings.customEmoji;

  afterEach(() => {
    closeMenu();
    settings.customEmoji = prevCustomEmoji;
  });

  it("R03-1: gives custom, paid, and standard reaction buttons accessible names, fallback titles, and aria-pressed", async () => {
    settings.customEmoji = true;
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          text: "React test",
          reactions: [
            { emoji: "custom:987654", count: 1, mine: false, recent: [] },
            { emoji: "custom:111222", count: 3, mine: true, recent: [] },
            { emoji: "paid", count: 1, mine: false, recent: [] },
            { emoji: "👍", count: 1, mine: true, recent: [] },
          ],
        }),
      ],
    });
    await settle();

    const pills = [...document.querySelectorAll<HTMLButtonElement>('.message[data-key="1"] .reaction')];
    expect(pills).toHaveLength(4);

    expect(pills[0].getAttribute("aria-label")).toBe("Пользовательская реакция: 1");
    expect(pills[0].getAttribute("title")).toBe("Пользовательская реакция");
    expect(pills[0].getAttribute("aria-pressed")).toBe("false");

    expect(pills[1].getAttribute("aria-label")).toBe("Пользовательская реакция: 3");
    expect(pills[1].getAttribute("aria-pressed")).toBe("true");

    expect(pills[2].getAttribute("aria-label")).toBe("Звёздная реакция: 1");
    expect(pills[2].getAttribute("title")).toBe("Звёздная реакция");

    expect(pills[3].getAttribute("aria-label")).toBe("Реакция 👍: 1");
    expect(pills[3].getAttribute("aria-pressed")).toBe("true");
  });

  it("R03-3: dismissing a pre-outbox failed send removes it permanently from failedOutgoing", async () => {
    const first = deferredOutgoing();
    const view = mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();

    typeDraft("discard me");
    clickSend();
    await settle();
    first.reject({ code: "STORAGE_BUSY", message: "disk busy" });
    await settle();

    expect(failedJobs()).toHaveLength(1);
    click('.failed-job button[aria-label="Отменить попытку отправки"]');
    await settle();
    expect(failedJobs()).toHaveLength(0);

    view.unmount();
    mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();
    expect(failedJobs()).toHaveLength(0);
  });

  it("R08-3: ignores Enter and Escape during IME composition in in-chat search", async () => {
    stubCommand("search_chat", { messages: [makeMessage(10, { text: "hello world" })], nextCursor: null, hasMore: false });
    mountChat({
      slot: "111",
      cached: [makeMessage(10, { text: "hello world" })],
    });
    await settle();

    await fireEvent.keyDown(window, { ctrlKey: true, code: "KeyF" });
    await settle();

    const input = document.querySelector<HTMLInputElement>(".chat-search input[type=search]")!;
    expect(input).not.toBeNull();
    input.value = "hello";
    await fireEvent.input(input);
    await waitFor(() => expect(document.querySelector(".cs-hit")).not.toBeNull());

    // IME Escape (isComposing and keyCode 229) must NOT close search.
    await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    await settle();
    expect(document.querySelector(".chat-search")).not.toBeNull();

    await fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    await settle();
    expect(document.querySelector(".chat-search")).not.toBeNull();

    // IME Enter must NOT collapse search results by jumping.
    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    await settle();
    expect(document.querySelector(".cs-hit")).not.toBeNull();

    // Non-composing Escape closes search.
    await fireEvent.keyDown(input, { key: "Escape" });
    await settle();
    expect(document.querySelector(".chat-search")).toBeNull();
  });

  it("R22-2: surfaces pinned-message load failure with Retry instead of empty state, and preserves rows on refresh error", async () => {
    const pinnedMsg = makeMessage(50, { text: "Important pin" });
    let failPinned = true;
    stubCommand("pinned_summary", () => ({ total: 1, latest: pinnedMsg }));
    stubCommand("list_local_message_pins", () => []);
    stubCommand("shared_media", (args: unknown[]) => {
      const payload = args[0] as { kind?: string };
      if (payload?.kind === "pinned" && failPinned) {
        return Promise.reject({ code: "NETWORK", message: "pins timeout" });
      }
      return payload?.kind === "pinned" ? [pinnedMsg] : [];
    });

    mountChat({ slot: "111", cached: [pinnedMsg] });
    await settle();

    // Open pins drawer while shared_media fails: existing summary pin stays visible + alert + Retry.
    click(".pin-all");
    await settle();

    expect(document.querySelector('.pins-drawer-alert[role="alert"]')?.textContent).toContain("Нет связи с Telegram");
    expect(document.querySelector(".pins-drawer-row")?.textContent).toContain("Important pin");

    // Clicking Retry recovers and clears the alert.
    failPinned = false;
    click(".pins-retry-btn");
    await settle();
    expect(document.querySelector('.pins-drawer-alert[role="alert"]')).toBeNull();
    expect(document.querySelector(".pins-drawer-row")?.textContent).toContain("Important pin");
  });

  it("R22-2 (empty cache): shows error + Retry instead of 'Нет закреплённых сообщений' when initial pins load fails with 0 rows", async () => {
    const localMsg = makeMessage(60, { text: "Cached pin" });
    let failLocal = false;
    stubCommand("pinned_summary", () => Promise.reject({ code: "NETWORK", message: "offline" }));
    stubCommand("list_local_message_pins", () => {
      if (failLocal) return Promise.reject({ code: "STORAGE", message: "db error" });
      return [{ peerId: 7, messageId: 60, pinnedAt: 1_700_000_000, message: localMsg }];
    });
    stubCommand("shared_media", () => Promise.reject({ code: "NETWORK", message: "pins unreachable" }));

    mountChat({ slot: "111", cached: [localMsg] });
    await settle();

    // Now fail both local & server loads and remove local pin from state by failing drawer load.
    failLocal = true;
    // Open drawer with 0 server rows and local load failing: existing local pin preserved + alert shown.
    click(".pin-all");
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("локальным данным");
    expect(document.querySelector(".pins-retry-btn")).not.toBeNull();
  });

  it("R31-1 & R31-2: hides enabled admin commands from ordinary members and requires confirmation before kicking", async () => {
    // 1. Ordinary group member: no creator/restrictMembers flags.
    stubCommand("peer_info", () => ({
      id: -10055,
      kind: "group",
      title: "Group",
      photoId: null,
      username: null,
      phone: null,
      about: "",
      members: 10,
      online: 2,
      birthday: null,
      commonChats: null,
      inviteLink: null,
      muted: false,
      media: [],
      telegramWarnings: null,
      technical: { rawId: "55", peerType: "channel", flags: ["megagroup"] },
    }));

    const ordinaryView = mountChat({
      slot: "111",
      dialog: { id: -10055, kind: "group", title: "Group" },
      cached: [makeMessage(1, { peerId: -10055, senderId: 222, senderName: "Bob", text: "hi" })],
    });
    await settle();

    const avatarBtn = ordinaryView.target.querySelector<HTMLButtonElement>(".msg-avatar-btn")!;
    openContextMenu(avatarBtn);
    await settle();

    const ordinaryEnabled = contextMenu.items.filter((i) => !i.disabled).map((i) => i.label);
    expect(ordinaryEnabled).toEqual(["Профиль Bob"]);
    expect(contextMenu.items.some((i) => i.label.includes("Замутить") || i.label.includes("Исключить") || i.label.includes("Забанить"))).toBe(false);
    expect(contextMenu.items.some((i) => i.disabled && i.label === "Нет прав модерации")).toBe(true);
    closeMenu();
    ordinaryView.unmount();

    // 2. Supergroup admin with restrictMembers: kick requires confirmation before calling kick_member.
    stubCommand("peer_info", () => ({
      id: -10056,
      kind: "group",
      title: "AdminGroup",
      photoId: null,
      username: null,
      phone: null,
      about: "",
      members: 10,
      online: 2,
      birthday: null,
      commonChats: null,
      inviteLink: null,
      muted: false,
      media: [],
      telegramWarnings: null,
      technical: { rawId: "56", peerType: "channel", flags: ["megagroup", "restrictMembers"] },
    }));

    const adminView = mountChat({
      slot: "111",
      dialog: { id: -10056, kind: "group", title: "AdminGroup" },
      cached: [makeMessage(2, { peerId: -10056, senderId: 333, senderName: "Eve", text: "hey" })],
    });
    await settle();

    openContextMenu(adminView.target.querySelector<HTMLButtonElement>(".msg-avatar-btn")!);
    await settle();

    const kickItem = contextMenu.items.find((i) => i.label === "Исключить (кик)");
    expect(kickItem).toBeDefined();
    expect(kickItem!.danger).toBe(true);
    kickItem!.action();
    closeMenu();
    await settle();

    // Confirmation modal is shown and kick_member has NOT been called yet.
    expect(callsOf("kick_member")).toHaveLength(0);
    const confirmBox = document.querySelector<HTMLElement>(".confirm");
    expect(confirmBox).not.toBeNull();
    expect(confirmBox!.textContent).toContain("Исключить Eve?");

    // Confirming executes kick_member.
    const confirmBtn = confirmBox!.querySelector<HTMLButtonElement>("button.danger")!;
    confirmBtn.click();
    await settle();
    expect(callsOf("kick_member")).toHaveLength(1);
    expect(callsOf("kick_member")[0].args[0]).toMatchObject({ peerId: -10056, userId: 333 });
  });

  it("R32-1 (Chat): sets dir=auto on ordinary message text and separates LTR translation metadata", async () => {
    stubCommand("translate_message", () => ({
      text: "مرحبا بالعالم",
      entities: [],
      provider: "google",
      targetLang: "ar",
      fromCache: false,
    }));
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "שלום עולם" })],
    });
    await settle();

    const textEl = document.querySelector<HTMLElement>('.message[data-key="1"] .text');
    expect(textEl?.getAttribute("dir")).toBe("auto");

    openContextMenu(document.querySelector<HTMLElement>('.message[data-key="1"]')!);
    const trItem = contextMenu.items.find((i) => i.label === "Перевести")!;
    trItem.action();
    closeMenu();
    await settle();

    expect(document.querySelector(".translation-box .tr-meta")?.getAttribute("dir")).toBe("ltr");
    expect(document.querySelector(".translation-box .tr-body")?.getAttribute("dir")).toBe("auto");
  });

  it("R35-1: send and edit completion do not steal focus when the user moved focus elsewhere", async () => {
    const pendingSend = deferredOutgoing();
    const pendingEdit = deferredInvoke("edit_message");
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { outgoing: true, text: "original" })],
    });
    await settle();

    const composer = query("footer textarea") as HTMLTextAreaElement;
    composer.focus();
    typeDraft("hello async");
    clickSend();
    await settle();

    // User moves focus to an external input (e.g. another pane or search) while send is in flight.
    const otherInput = document.createElement("input");
    document.body.append(otherInput);
    try {
      otherInput.focus();
      expect(document.activeElement).toBe(otherInput);

      pendingSend.resolve(makeMessage(100, { outgoing: true, text: "hello async", peerId: 7 }));
      await settle();

      // Focus must remain on otherInput, not stolen back to composer.
      expect(document.activeElement).toBe(otherInput);

      // Same invariant for edit completion.
      openContextMenu(document.querySelector<HTMLElement>('.message[data-key="1"]')!);
      contextMenu.items.find((i) => i.label === "Изменить")!.action();
      closeMenu();
      await settle();

      composer.focus();
      typeDraft("edited text");
      clickSend();
      await settle();

      otherInput.focus();
      pendingEdit.resolve(makeMessage(1, { outgoing: true, text: "edited text", edited: true, peerId: 7 }));
      await settle();

      expect(document.activeElement).toBe(otherInput);
    } finally {
      otherInput.remove();
    }
  });
});
