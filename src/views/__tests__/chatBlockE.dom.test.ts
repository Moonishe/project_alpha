import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));

import { activateAccount } from "../../lib/ipc";
import { closeMenu, contextMenu } from "../../lib/menu.svelte";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import Chat from "../Chat.svelte";

const peerId = 555;

function renderChat(options: {
  kind?: "user" | "saved" | "group" | "channel";
  messages?: ReturnType<typeof makeMessage>[];
  onforward?: (ids: number[], dropAuthor?: boolean, requireConfirmation?: boolean) => void;
} = {}) {
  activateAccount("1");
  const messages = options.messages ?? [
    makeMessage(10, { peerId, text: "Swipeable hello message" }),
  ];
  stubCommand("cached_history", []);
  stubCommand("history", messages);
  const onforward = options.onforward ?? vi.fn();
  const view = render(Chat, {
    props: {
      dialog: makeDialog({ id: peerId, kind: options.kind ?? "user", title: options.kind === "saved" ? "Избранное" : "Block E Chat" }),
      slot: "1",
      now: 1_700_000_000,
      onread: vi.fn(),
      onsent: vi.fn(),
      oninfo: vi.fn(),
      onforward,
      onopenchat: vi.fn(),
      onjumped: vi.fn(),
      ondraft: vi.fn(),
    },
  });
  return { view, onforward };
}

describe("Chat Block E integrations (E3, E4, E6)", () => {
  afterEach(() => {
    closeMenu();
    cleanup();
  });

  it("E3: left swipe opens reply, right swipe requests forward confirmation, and protected content blocks forward", async () => {
    const { view, onforward } = renderChat({
      messages: [
        makeMessage(10, { peerId, text: "Normal message" }),
        makeMessage(11, { peerId, text: "Protected message", exportProtected: true }),
      ],
    });
    const normalText = await view.findByText("Normal message");
    const normalRow = normalText.closest<HTMLElement>("[data-row-key]")!;
    vi.spyOn(normalRow, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 400, bottom: 60, width: 400, height: 60, x: 0, y: 0, toJSON: () => ({}),
    });

    // Left swipe -> opens reply composer banner
    await fireEvent.pointerDown(normalRow, { pointerId: 1, button: 0, clientX: 250, clientY: 30 });
    await fireEvent.pointerMove(normalRow, { pointerId: 1, clientX: 120, clientY: 30 });
    await fireEvent.pointerUp(normalRow, { pointerId: 1, clientX: 120, clientY: 30 });
    await tick();
    expect(view.container.querySelector(".compose-bar")).toBeTruthy();

    // Right swipe on normal message -> calls onforward with requireConfirmation=true
    await fireEvent.pointerDown(normalRow, { pointerId: 2, button: 0, clientX: 100, clientY: 30 });
    await fireEvent.pointerMove(normalRow, { pointerId: 2, clientX: 260, clientY: 30 });
    await fireEvent.pointerUp(normalRow, { pointerId: 2, clientX: 260, clientY: 30 });
    expect(onforward).toHaveBeenCalledWith([10], false, true);

    // Right swipe on exportProtected message -> blocked, NEVER calls onforward
    vi.mocked(onforward).mockClear();
    const protText = await view.findByText("Protected message");
    const protRow = protText.closest<HTMLElement>("[data-row-key]")!;
    vi.spyOn(protRow, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 400, bottom: 60, width: 400, height: 60, x: 0, y: 0, toJSON: () => ({}),
    });
    await fireEvent.pointerDown(protRow, { pointerId: 3, button: 0, clientX: 100, clientY: 30 });
    await fireEvent.pointerMove(protRow, { pointerId: 3, clientX: 260, clientY: 30 });
    await fireEvent.pointerUp(protRow, { pointerId: 3, clientX: 260, clientY: 30 });
    expect(onforward).not.toHaveBeenCalled();

    // Active text selection prevents swipe hijack
    const selSpy = vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "selected text" } as Selection);
    try {
      await fireEvent.pointerDown(normalRow, { pointerId: 4, button: 0, clientX: 100, clientY: 30 });
      await fireEvent.pointerMove(normalRow, { pointerId: 4, clientX: 260, clientY: 30 });
      await fireEvent.pointerUp(normalRow, { pointerId: 4, clientX: 260, clientY: 30 });
      expect(onforward).not.toHaveBeenCalled();
    } finally {
      selSpy.mockRestore();
    }

    view.unmount();
  });

  it("E4: shows Saved Sources button only in Saved Messages and loads sources via saved_sources_page", async () => {
    const regular = renderChat({ kind: "user" });
    expect(regular.view.queryByRole("button", { name: "Источники Избранного" })).toBeNull();
    regular.view.unmount();

    stubCommand("saved_sources_page", {
      items: [
        {
          peerId: 101,
          title: "Скрытый автор",
          kind: "hidden",
          hiddenAuthor: true,
          topMessageId: 10,
          lastDate: 1_700_000_000,
          lastText: "Forwarded note",
          unreadCount: 0,
          pinned: false,
          tags: ["Важное"],
        },
      ],
      nextCursor: null,
      hasMore: false,
      availableTags: ["Важное"],
    });

    const saved = renderChat({ kind: "saved" });
    const btn = await saved.view.findByRole("button", { name: "Источники Избранного" });
    await fireEvent.click(btn);

    const dialog = await saved.view.findByRole("dialog");
    await waitFor(() => expect(dialog.textContent).toContain("Скрытый автор"));
    expect(callsOf("saved_sources_page")).toHaveLength(1);
    saved.view.unmount();
  });

  it("E6: opens Scheduled Queue modal showing 8 items (>6 cap) and triggers send now", async () => {
    const items = Array.from({ length: 8 }, (_, i) => ({
      id: i + 1,
      peerId,
      date: Math.floor(Date.now() / 1000) + 3600 + i * 600,
      text: `Отложенное сообщение #${i + 1}`,
      kind: "text",
      fileName: null,
    }));
    stubCommand("list_scheduled_messages", items);
    stubCommand("send_scheduled_now", [1]);

    const { view } = renderChat({ kind: "user" });
    const btn = await view.findByRole("button", { name: "Очередь отложенных сообщений" });
    await fireEvent.click(btn);

    const dialog = await view.findByRole("dialog");
    await waitFor(() => expect(dialog.textContent).toContain("Отложенное сообщение #8"));
    expect(dialog.textContent).toContain("Отложенное сообщение #1");
    expect(callsOf("list_scheduled_messages")).toHaveLength(1);

    const sendNowBtn = dialog.querySelector<HTMLButtonElement>("button.sq-send-btn") ??
      [...dialog.querySelectorAll("button")].find((b) => b.textContent?.includes("Отправить сейчас"))!;
    expect(sendNowBtn).toBeTruthy();
    await fireEvent.click(sendNowBtn);
    await waitFor(() => expect(callsOf("send_scheduled_now")).toHaveLength(1));
    view.unmount();
  });

  it("exposes Saved Sources and Scheduled Messages in compact header overflow menu", async () => {
    closeMenu();
    const regular = renderChat({ kind: "user" });
    await fireEvent.click(await regular.view.findByRole("button", { name: "Действия чата" }));
    const regularLabels = contextMenu.items.map((item) => item.label);
    expect(regularLabels).toContain("Отложенные сообщения");
    expect(regularLabels).not.toContain("Источники Избранного");
    closeMenu();
    regular.view.unmount();

    const saved = renderChat({ kind: "saved" });
    await fireEvent.click(await saved.view.findByRole("button", { name: "Действия чата" }));
    const savedLabels = contextMenu.items.map((item) => item.label);
    expect(savedLabels).toContain("Источники Избранного");
    expect(savedLabels).toContain("Отложенные сообщения");
    closeMenu();
    saved.view.unmount();
  });
});
