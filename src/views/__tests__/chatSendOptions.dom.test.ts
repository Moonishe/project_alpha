import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));

import Chat from "../Chat.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { activateAccount } from "../../lib/ipc";
import { closeMenu } from "../../lib/menu.svelte";
import { acceptKeyOffer, clearP2pKeysForSlot, createKeyOffer, decryptInvisibleInk, parseP2pEnvelope, verifyPeerKey } from "../../lib/p2pCrypto";
import { messageMenuAction, settle } from "../../lib/test-setup/chat";
import { callsOf, resetTauriMock, stubCommand } from "../../lib/test-setup/tauri";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";

describe("Chat silent and scheduled send options", () => {
  beforeEach(() => {
    resetTauriMock();
    activateAccount("1");
    closeMenu();
  });

  afterEach(() => {
    clearP2pKeysForSlot("1");
    clearP2pKeysForSlot("peer-bob");
    closeMenu();
    cleanup();
  });

  it("opens the Markdown editor from the Send menu and keeps the full content in the rich send path", async () => {
    stubCommand("submit_outgoing", () => ({ queued: false, messages: [makeMessage(201, { text: "Заголовок", outgoing: true })] }));
    render(ContextMenu);
    render(Chat, {
      props: {
        dialog: makeDialog({ id: 55, kind: "user" }), slot: "1", now: 1700000000,
        onread: vi.fn(), onsent: vi.fn(), oninfo: vi.fn(), onforward: vi.fn(),
        onopenchat: vi.fn(), ondraft: vi.fn(), onjumped: vi.fn(),
      },
    });
    const composer = screen.getByPlaceholderText("Сообщение");
    await fireEvent.input(composer, { target: { value: "Заголовок" } });
    await fireEvent.contextMenu(screen.getByRole("button", { name: "Отправить" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Форматированное сообщение…" }));
    const editor = await screen.findByRole("textbox", { name: "Текст Markdown" }, { timeout: 4000 });
    await fireEvent.input(editor, { target: { value: "# Заголовок\n\n- Пункт **один**" } });
    const modal = screen.getByRole("dialog", { name: "Редактор сообщения" });
    await fireEvent.submit(modal.querySelector("form")!);

    expect(callsOf("submit_outgoing")[0].args[0]).toMatchObject({
      slot: "1", peerId: 55, replyTo: null, topicId: null,
      submission: { kind: "rich", markdown: "# Заголовок\n\n- Пункт **один**" },
    });
    expect(callsOf("send_message")).toHaveLength(0);
  });

  it("sends silent and scheduled messages via Send context menu", async () => {
    stubCommand("history", () => [makeMessage(1, { text: "Hello", outgoing: false })]);
    stubCommand("send_message", () => makeMessage(100, { text: "Quiet", outgoing: true }));

    render(ContextMenu);
    render(Chat, {
      props: {
        dialog: makeDialog({ id: 55, kind: "user", title: "Bob" }),
        slot: "1",
        now: 1700000000,
        onread: vi.fn(),
        onsent: vi.fn(),
        oninfo: vi.fn(),
        onforward: vi.fn(),
        onopenchat: vi.fn(),
        ondraft: vi.fn(),
        onjumped: vi.fn(),
      },
    });

    await new Promise((r) => setTimeout(r, 30));

    const box = screen.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;
    await fireEvent.input(box, { target: { value: "Quiet" } });

    const sendBtn = screen.getByRole("button", { name: "Отправить" });
    await fireEvent.contextMenu(sendBtn);
    await fireEvent.click(screen.getByRole("menuitem", { name: "Отправить без звука" }));
    await new Promise((r) => setTimeout(r, 20));

    const calls1 = callsOf("submit_outgoing");
    expect(calls1).toHaveLength(1);
    expect(calls1[0].args[0]).toMatchObject({
      peerId: 55,
      submission: { kind: "text", body: "Quiet", silent: true },
    });
    expect(box.value).toBe("");

    await fireEvent.input(box, { target: { value: "Later" } });
    await fireEvent.contextMenu(screen.getByRole("button", { name: "Отправить" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Отложить отправку…" }));
    await fireEvent.click(await screen.findByRole("button", { name: "+1 час" }, { timeout: 4000 }));
    await new Promise((r) => setTimeout(r, 20));

    const calls2 = callsOf("send_message");
    expect(calls2).toHaveLength(1);
    const payload2 = calls2[0].args[0] as { scheduleDate?: number; text?: string };
    expect(payload2.text).toBe("Later");
    expect(typeof payload2.scheduleDate).toBe("number");
    expect((payload2.scheduleDate ?? 0) > Math.floor(Date.now() / 1000)).toBe(true);
    expect(box.value).toBe("");
    // Scheduled message must not appear in live message bubbles
    expect(screen.queryByText("Later")).toBeNull();

    // Opening schedule modal and pressing Escape must close it reliably.
    await fireEvent.input(box, { target: { value: "EscCheck" } });
    await fireEvent.contextMenu(screen.getByRole("button", { name: "Отправить" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Отложить отправку…" }));
    expect(await screen.findByRole("dialog", { name: "Отложить отправку" }, { timeout: 4000 })).toBeTruthy();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Отложить отправку" })).toBeNull();
  });

  it("preserves draft on switchInline button click and protects P2P sealed envelopes on deleted reply & async typing", async () => {
    const bobOffer = parseP2pEnvelope(await createKeyOffer("peer-bob", 1));
    await createKeyOffer("1", 55);
    if (!bobOffer || bobOffer.kind !== "key") throw new Error("expected key offer");
    await acceptKeyOffer("1", 55, bobOffer.pubKey);
    await verifyPeerKey("1", 55);

    const aliceOffer = parseP2pEnvelope(await createKeyOffer("1", 55));
    if (!aliceOffer || aliceOffer.kind !== "key") throw new Error("expected key offer");
    await acceptKeyOffer("peer-bob", 1, aliceOffer.pubKey);
    await verifyPeerKey("peer-bob", 1);

    stubCommand("history", () => [
      makeMessage(10, {
        text: "Deleted secret prompt",
        deleted: true,
        outgoing: false,
      }),
      makeMessage(11, {
        text: "Bot message",
        outgoing: false,
        inlineKeyboard: [[{ text: "Switch", kind: "switchInline", data: "bot_query" }]],
      }),
    ]);
    stubCommand("submit_outgoing", (args: unknown[]) => {
      const body = (args[0] as { submission?: { body?: string } }).submission?.body ?? "";
      return { queued: false, messages: [makeMessage(301, { text: body, outgoing: true })] };
    });

    render(ContextMenu);
    render(Chat, {
      props: {
        dialog: makeDialog({ id: 55, kind: "user", title: "Bob" }),
        slot: "1",
        now: 1700000000,
        onread: vi.fn(),
        onsent: vi.fn(),
        oninfo: vi.fn(),
        onforward: vi.fn(),
        onopenchat: vi.fn(),
        ondraft: vi.fn(),
        onjumped: vi.fn(),
      },
    });

    const box = screen.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;
    await screen.findByText("Bot message");

    // 1. Clicking switchInline must NOT overwrite existing composer draft.
    await fireEvent.input(box, { target: { value: "Не стирать черновик" } });
    await fireEvent.click(screen.getByRole("button", { name: /Switch/ }));
    expect(box.value).toBe("Не стирать черновик");

    // 2. Sending P2P invisible ink while replying to a deleted message must keep valid project_alpha-ink envelope (no plaintext quote prefix).
    messageMenuAction(10, "Ответить").action();
    await settle();
    expect(document.querySelector(".compose-bar")?.textContent).toContain("Deleted secret prompt");

    await fireEvent.click(screen.getByRole("button", { name: "P2P чернила и капсула времени" }));
    await fireEvent.click(await screen.findByRole("button", { name: /Невидимые чернила/ }));
    await waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(1));
    const calls = callsOf("submit_outgoing");
    const callPayload = calls[0].args[0] as { replyTo: number | null; submission: { body: string } };
    expect(callPayload.replyTo).toBeNull();
    expect(callPayload.submission.body.startsWith("project_alpha-ink:v1:")).toBe(true);
    const env = parseP2pEnvelope(callPayload.submission.body);
    expect(env?.kind).toBe("ink");
    if (env && env.kind === "ink") {
      expect(await decryptInvisibleInk("peer-bob", 1, env)).toBe("Не стирать черновик");
    }
  });
});
