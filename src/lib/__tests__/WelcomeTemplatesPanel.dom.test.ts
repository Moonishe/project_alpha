import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import EphemeralChatOverlay from "../EphemeralChatOverlay.svelte";
import WelcomeTemplatesPanel from "../WelcomeTemplatesPanel.svelte";
import { activateAccount } from "../ipc";
import { callsOf, stubCommand } from "../test-setup/tauri";
import { acceptEphemeralEvent, ephemeralFor } from "../welcomeMessages.svelte";
import { clearSlotWebData } from "../slotWipe";
import type { EphemeralChatMessage, WelcomeTemplate } from "../welcomeMessages";

const peerId = -1000000001234;

describe("welcome templates", () => {
  beforeEach(() => activateAccount("101"));

  it("edits plain templates and reloads the server list after confirmed removal", async () => {
    let rows: WelcomeTemplate[] = [
      { id: 8, text: "Привет", editable: true, hasExtraContent: false },
      { id: 9, text: "Гид", editable: false, hasExtraContent: true },
    ];
    stubCommand("welcome_templates", () => rows);
    stubCommand("welcome_template_save", ([payload]: unknown[]) => {
      const { id, text } = payload as { id: number | null; text: string };
      rows = id === null ? [...rows, { id: 10, text, editable: true, hasExtraContent: false }]
        : rows.map((row) => row.id === id ? { ...row, text } : row);
    });
    stubCommand("welcome_template_delete", ([payload]: unknown[]) => {
      const { id } = payload as { id: number };
      rows = rows.filter((row) => row.id !== id);
    });
    render(WelcomeTemplatesPanel, { props: { slot: "101", peerId } });
    await fireEvent.click(screen.getByRole("button", { name: /Приветственные сообщения/ }));
    expect(await screen.findByText("Привет")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Изменить" })).toHaveLength(1);
    await fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    await fireEvent.input(screen.getByRole("textbox"), { target: { value: "Добро пожаловать!" } });
    await fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(await screen.findByText("Добро пожаловать!")).toBeTruthy();
    expect(callsOf("welcome_template_save")[0].args[0]).toEqual({ slot: "101", peerId, id: 8, text: "Добро пожаловать!" });

    const remove = screen.getAllByRole<HTMLButtonElement>("button", { name: "Удалить" })[0];
    await waitFor(() => expect(remove.disabled).toBe(false));
    await fireEvent.click(remove);
    expect(callsOf("welcome_template_delete")).toHaveLength(0);
    await fireEvent.click(screen.getByRole("button", { name: "Подтвердить удаление" }));
    await waitFor(() => expect(screen.queryByText("Добро пожаловать!")).toBeNull());
    expect(screen.getByText("Гид")).toBeTruthy();
    const add = screen.getByRole<HTMLButtonElement>("button", { name: "Добавить сообщение" });
    await waitFor(() => expect(add.disabled).toBe(false));
    await fireEvent.click(add);
    await fireEvent.input(screen.getByRole("textbox"), { target: { value: "Новое приветствие" } });
    await fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(await screen.findByText("Новое приветствие")).toBeTruthy();
  });

  it("focuses the draft and protects it from an unrelated row action", async () => {
    stubCommand("welcome_templates", [{ id: 8, text: "Привет", editable: true, hasExtraContent: false }]);
    render(WelcomeTemplatesPanel, { props: { slot: "101", peerId } });
    await fireEvent.click(screen.getByRole("button", { name: /Приветственные сообщения/ }));
    await fireEvent.click(await screen.findByRole("button", { name: "Добавить сообщение" }));
    const field = screen.getByRole("textbox");
    expect(document.activeElement).toBe(field);
    await fireEvent.input(field, { target: { value: "Черновик" } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Удалить" }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Изменить" }).disabled).toBe(true);
    await fireEvent.click(screen.getByRole("button", { name: /Приветственные сообщения/ }));
    await fireEvent.click(screen.getByRole("button", { name: /Приветственные сообщения/ }));
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Черновик");
  });

  it("does not save an editor from an earlier account visit", async () => {
    stubCommand("welcome_templates", []);
    render(WelcomeTemplatesPanel, { props: { slot: "101", peerId } });
    await fireEvent.click(screen.getByRole("button", { name: /Приветственные сообщения/ }));
    await fireEvent.click(await screen.findByRole("button", { name: "Добавить сообщение" }));
    await fireEvent.input(screen.getByRole("textbox"), { target: { value: "Черновик" } });
    activateAccount("202");
    activateAccount("101");
    await fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
    expect(callsOf("welcome_template_save")).toHaveLength(0);
  });

  it("shows received private content only in the active account and matching peer", async () => {
    const message: EphemeralChatMessage = {
      id: 21, peerId, senderId: 7, topicId: null, anchorMessageId: null, sentAt: 123,
      text: "Секретное приветствие", hasMedia: false, hasRichContent: false,
    };
    render(EphemeralChatOverlay, { props: { slot: "101", peerId, topicId: null, hideBlocked: false } });
    acceptEphemeralEvent("102", { type: "ephemeralMessage", message, edited: false });
    acceptEphemeralEvent("101", { type: "ephemeralMessage", message: { ...message, peerId: -17 }, edited: false });
    expect(screen.queryByText(message.text)).toBeNull();
    acceptEphemeralEvent("101", { type: "ephemeralMessage", message, edited: false });
    expect(await screen.findByText(message.text)).toBeTruthy();
    expect(ephemeralFor("101", peerId, null)).toHaveLength(1);
    await fireEvent.click(screen.getByRole("button", { name: "Скрыть сообщение" }));
    acceptEphemeralEvent("101", { type: "ephemeralMessage", message: { ...message, id: 23 }, edited: false });
    activateAccount("202");
    acceptEphemeralEvent("202", { type: "ephemeralMessage", message: { ...message, id: 22 }, edited: false });
    activateAccount("101");
    expect(await screen.findByText(message.text)).toBeTruthy();
    expect(clearSlotWebData("101")).toBe(true);
    await waitFor(() => expect(screen.queryByText(message.text)).toBeNull());
    expect(ephemeralFor("101", peerId, null)).toHaveLength(0);
    expect(ephemeralFor("202", peerId, null)).toHaveLength(1);
  });
});
