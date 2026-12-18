import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
import ContextMenu from "../../lib/ContextMenu.svelte";
import { closeMenu } from "../../lib/menu.svelte";
import { activateAccount } from "../../lib/ipc";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke } from "../../lib/test-setup/tauri";
import { settings } from "../../lib/settings.svelte";

const composer = () => screen.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;
const input = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } });
const openRich = async () => {
  render(ContextMenu);
  await fireEvent.contextMenu(screen.getByRole("button", { name: "Отправить" }));
  await fireEvent.click(screen.getByRole("menuitem", { name: "Форматированное сообщение…" }));
  await settle();
  return screen.getByLabelText("Текст Markdown") as HTMLTextAreaElement;
};
const link = async (url: string, start = 0, end = 5) => {
  const box = composer();
  box.focus();
  box.setSelectionRange(start, end);
  await fireEvent.keyDown(box, { key: "л", code: "KeyK", ctrlKey: true });
  await input(screen.getByPlaceholderText("https://example.com"), url);
  return document.querySelector<HTMLFormElement>(".link-modal form")!;
};

afterEach(() => {
  closeMenu();
  cleanup();
});

describe("poll delivery from the attachment menu", () => {
  async function openPoll() {
    const view = mountChat({
      slot: "111", initialDraft: "keep this draft",
      forumTopic: {
        id: 12, title: "Тема", iconColor: 0, iconEmojiId: null, topMessageId: 0, lastDate: 0,
        readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false, hidden: false, preview: "",
      },
    });
    render(ContextMenu);
    await settle();
    await fireEvent.contextMenu(screen.getByRole("button", { name: "Прикрепить файл" }));
    await fireEvent.click(screen.getByRole("menuitem", { name: "Создать опрос" }));
    await settle();
    const question = screen.getByPlaceholderText("Задайте вопрос…") as HTMLInputElement;
    await input(question, "  Когда?  ");
    await input(screen.getByPlaceholderText("Вариант 1"), " Сейчас ");
    await input(screen.getByPlaceholderText("Вариант 2"), "Завтра");
    return { view, question, form: question.form! };
  }

  it("keeps the question and draft through failure, then retries once in the same topic", async () => {
    const { view, question, form } = await openPoll();
    const first = deferredInvoke("send_poll");
    await fireEvent.submit(form);
    await fireEvent.submit(form);
    expect(callsOf("send_poll")).toHaveLength(1);
    expect(form.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(true);
    first.reject({ code: "NETWORK" });
    await settle();
    expect(question.isConnected).toBe(true);
    expect(form.querySelector('[role="alert"]')?.textContent?.trim()).toBeTruthy();
    expect(question.value.trim()).toBe("Когда?");
    expect(composer().value).toBe("keep this draft");
    expect(view.handlers.onsent).not.toHaveBeenCalled();
    const retry = deferredInvoke("send_poll");
    await fireEvent.submit(form);
    const payload = {
      slot: "111", peerId: view.dialog.id, topicId: 12, replyTo: null, question: "Когда?",
      options: ["Сейчас", "Завтра"], anonymous: true, multipleChoice: false, quiz: false, correctOption: null,
    };
    expect(callsOf("send_poll").map(call => call.args[0])).toEqual([payload, payload]);
    const sent = makeMessage(145, { peerId: view.dialog.id, outgoing: true });
    retry.resolve(sent);
    await settle();
    expect(view.handlers.onsent).toHaveBeenCalledExactlyOnceWith(sent);
    expect(question.isConnected).toBe(false);
    expect(composer().value).toBe("keep this draft");
  });

  it("ignores a late poll response after leaving and reactivating a slot", async () => {
    const { view, form } = await openPoll();
    const pending = deferredInvoke("send_poll");
    await fireEvent.submit(form);
    expect(callsOf("send_poll")).toHaveLength(1);
    activateAccount("222");
    activateAccount("111");
    pending.resolve(makeMessage(146, { text: "stale result" }));
    await settle();
    expect(view.handlers.onsent).not.toHaveBeenCalled();
    expect(screen.queryByText("stale result")).toBeNull();
  });
});

describe("rich draft lifecycle", () => {
  it("persists the latest editor change on pagehide and physical unmount", async () => {
    const view = mountChat({ initialDraft: "first" });
    await settle();
    const editor = await openRich();
    await input(editor, "## second");
    window.dispatchEvent(new Event("pagehide"));
    expect.soft(view.handlers.ondraft.mock.calls.at(-1)?.[0]).toBe("## second");
    await input(editor, "**third**");
    view.unmount();
    expect(view.handlers.ondraft.mock.calls.at(-1)?.[0]).toBe("**third**");
  });

  it("clears the submitted rich draft only after acceptance and preserves it on failure", async () => {
    const view = mountChat({ initialDraft: "first" });
    await settle();
    const editor = await openRich();
    const fail = deferredInvoke("submit_outgoing");
    await input(editor, "**retry**");
    await fireEvent.submit(editor.form!);
    fail.reject({ code: "NETWORK" });
    await settle();
    expect(editor.isConnected).toBe(true);
    window.dispatchEvent(new Event("pagehide"));
    expect.soft(view.handlers.ondraft.mock.calls.at(-1)?.[0]).toBe("**retry**");
    const success = deferredInvoke("submit_outgoing");
    await fireEvent.submit(editor.form!);
    success.resolve({ queued: true, messages: [] });
    await settle();
    expect(editor.isConnected).toBe(false);
    expect(composer().value).toBe("");
    window.dispatchEvent(new Event("pagehide"));
    expect(view.handlers.ondraft.mock.calls.at(-1)?.[0]).toBe("");
    expect(callsOf("submit_outgoing")).toHaveLength(2);
  });

  it("does not send from a stale editor following a switch away and back", async () => {
    mountChat({ initialDraft: "first" });
    await settle();
    const editor = await openRich();
    activateAccount("222");
    activateAccount("111");
    await fireEvent.submit(editor.form!);
    await settle();
    expect(callsOf("submit_outgoing")).toHaveLength(0);
  });
});

describe("composer edits", () => {
  it("wraps a complete combined emoji even with a partial UTF-16 selection", async () => {
    mountChat({ initialDraft: "А👩‍💻Б" });
    await settle();
    const box = composer();
    box.focus();
    box.setSelectionRange(2, 3);
    await fireEvent.keyDown(box, { code: "KeyB", ctrlKey: true });
    expect(box.value).toBe("А**👩‍💻**Б");
    expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe("👩‍💻");
  });

  it.each(["https://", "http://:8443", "mailto:"])("keeps a missing destination open for repair (%s)", async url => {
    mountChat({ initialDraft: "Альфа Бета" });
    await settle();
    await fireEvent.submit(await link(url));
    expect(composer().value).toBe("Альфа Бета");
    expect(document.querySelector(".link-modal [role=alert]")).toBeTruthy();
  });

  it("supports bare host names with a port, and escapes parentheses for Telegram markup", async () => {
    mountChat({ initialDraft: "Альфа Бета" });
    await settle();
    await fireEvent.submit(await link("example.org:8080/path_(entry)"));
    expect(composer().value).toBe("[Альфа](https://example.org:8080/path_%28entry%29) Бета");
  });

  it("refuses to write into a draft that changed behind the link prompt", async () => {
    mountChat({ initialDraft: "Альфа Бета" });
    await settle();
    const form = await link("example.org");
    await input(composer(), "Новый текст");
    await fireEvent.submit(form);
    expect(composer().value).toBe("Новый текст");
    expect(document.querySelector(".link-modal [role=alert]")).toBeTruthy();
  });

  it.each(["selection", "revision", "account"])("rejects a link after a change of %s", async change => {
    const initialDraft = "Альфа Бета";
    mountChat({ slot: "111", initialDraft });
    await settle();
    const form = await link("example.org");
    const box = composer();
    if (change === "selection") box.setSelectionRange(6, 10);
    if (change === "revision") {
      await input(box, "Промежуточный текст");
      await input(box, initialDraft);
      box.setSelectionRange(0, 5);
    }
    if (change === "account") {
      activateAccount("222");
      activateAccount("111");
    }
    await fireEvent.submit(form);
    expect(box.value).toBe(initialDraft);
    expect(document.querySelector(".link-modal [role=alert]")?.textContent).toMatch(/изменились/);
  });

  it("keeps the message intact when the escaped link would exceed the composer limit", async () => {
    const initialDraft = "[Это]" + "я".repeat(4091);
    mountChat({ initialDraft });
    await settle();
    const box = composer();
    box.setSelectionRange(0, 5);
    await fireEvent.keyDown(box, { code: "KeyB", ctrlKey: true });
    expect(box.value).toBe(initialDraft);
    await fireEvent.submit(await link("example.org"));
    expect(box.value).toBe(initialDraft);
    expect(document.querySelector(".link-modal [role=alert]")?.textContent).toMatch(/не помещается/);
  });

  it("returns focus to the insertion point when the picker closes", async () => {
    const keep = settings.emojiKeepOpen;
    try {
      settings.emojiKeepOpen = false;
      mountChat({ initialDraft: "АБ" });
      await settle();
      const field = composer();
      field.setSelectionRange(1, 1);
      await fireEvent.click(screen.getByRole("button", { name: "Эмодзи" }));
      await settle();
      const emoji = document.querySelector<HTMLButtonElement>("button[data-emoji]")!;
      emoji.focus();
      await fireEvent.click(emoji);
      await settle();
      expect(field.value).toBe("А" + emoji.dataset.emoji + "Б");
      expect(field.selectionStart).toBe(1 + emoji.dataset.emoji!.length);
      expect(document.activeElement).toBe(field);
      expect(document.querySelector(".emoji-panel")).toBeNull();
    } finally { settings.emojiKeepOpen = keep; }
  });

  it("keeps keyboard focus inside a pinned picker after a pick", async () => {
    const keep = settings.emojiKeepOpen;
    try {
      settings.emojiKeepOpen = true;
      mountChat({ initialDraft: "Начало" });
      await settle();
      composer().setSelectionRange(6, 6);
      await fireEvent.click(screen.getByRole("button", { name: "Эмодзи" }));
      await settle();
      const emoji = document.querySelector<HTMLButtonElement>("button[data-emoji]")!;
      emoji.focus();
      await fireEvent.click(emoji);
      await settle();
      expect(composer().value).toBe("Начало" + emoji.dataset.emoji);
      expect(document.activeElement?.closest(".emoji-panel")).toBeTruthy();
    } finally { settings.emojiKeepOpen = keep; }
  });

  it("allows shortening a restored rich draft without growing it or dropping the selection", async () => {
    mountChat({ initialDraft: "start" });
    await settle();
    const editor = await openRich();
    const long = "**пример**" + "й".repeat(4300);
    await input(editor, long);
    await fireEvent.keyDown(editor, { key: "Escape" });
    await settle();
    const box = composer();
    expect(box.value).toBe(long);
    expect(box.maxLength).toBe(long.length);
    box.setSelectionRange(2, 8);
    await fireEvent.keyDown(box, { code: "KeyB", ctrlKey: true });
    expect(box.value).toBe("пример" + "й".repeat(4300));
    expect(box.maxLength).toBe(long.length - 4);
    await fireEvent.keyDown(box, { code: "KeyI", ctrlKey: true });
    expect(box.value).toBe("пример" + "й".repeat(4300));
    await input(box, "короче");
    expect(box.maxLength).toBe(4096);
  });

  it("does not overflow the field when completing an @all suffix", async () => {
    const initialDraft = "я".repeat(4092) + " @al";
    mountChat({ dialog: { kind: "group" }, initialDraft });
    await settle();
    const box = composer();
    box.setSelectionRange(4096, 4096);
    await fireEvent.keyDown(box, { key: "Tab" });
    expect(box.value.length).toBe(4096);
    expect(box.value).toBe(initialDraft);
  });

  it("replaces only the trailing math expression and not text around a moved caret", async () => {
    const previous = settings.inlineMathEnabled;
    try {
      settings.inlineMathEnabled = true;
      mountChat({ initialDraft: "Итого 2+2=" });
      await settle();
      const box = composer();
      box.focus();
      box.setSelectionRange(1, 1);
      await fireEvent.keyDown(box, { key: "Tab" });
      expect(box.value).toBe("Итого 2+2=");
      box.setSelectionRange(box.value.length, box.value.length);
      await fireEvent.keyDown(box, { key: " " });
      expect(box.value).toBe("Итого 4 ");
      expect(box.selectionEnd).toBe(box.value.length);
    } finally { settings.inlineMathEnabled = previous; }
  });

  it("does not accept @all with the caret away from the typed suffix", async () => {
    mountChat({ dialog: { kind: "group" }, initialDraft: "Альфа @al" });
    await settle();
    const box = composer();
    box.focus();
    box.setSelectionRange(0, 0);
    await fireEvent.keyDown(box, { key: "Tab" });
    expect(box.value).toBe("Альфа @al");
    box.setSelectionRange(box.value.length, box.value.length);
    await fireEvent.keyDown(box, { key: "Tab" });
    expect(box.value).toBe("Альфа @all ");
  });
});
