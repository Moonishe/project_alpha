import { expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { fromStore, writable } from "svelte/store";
import { activateAccount } from "../../lib/ipc";
import { contextMenu } from "../../lib/menu.svelte";
import { toastState } from "../../lib/notify.svelte";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke } from "../../lib/test-setup/tauri";

it("replaces a pending translation when the target language changes", async () => {
  const language = writable("ru");
  const target = fromStore(language);
  const appSettings = makeSettings({ autoTranslateChatsBySlot: { "111": [55] } });
  Object.defineProperty(appSettings, "translationTargetLang", { get: () => target.current });
  const old = deferredInvoke("translate_message");
  const cached = [makeMessage(1, { peerId: 55, text: "Hello" })];
  const view = mountChat({ dialog: { id: 55 }, appSettings, cached });
  await settle();
  const next = deferredInvoke("translate_message");
  language.set("es");
  await settle();
  expect(callsOf("translate_message")).toHaveLength(2);
  const translation = { entities: [], provider: "google", fromCache: false };
  next.resolve({ ...translation, targetLang: "es", text: "Hola" });
  await settle();
  old.resolve({ ...translation, targetLang: "ru", text: "Привет" });
  await settle();
  expect(view.target.textContent).toContain("Hola");
  expect(view.target.textContent).not.toContain("Привет");
});

it("discards the old poll translation on edit and keeps the new one on votes", async () => {
  const poll = {
    pollId: 42, question: "Before?", answers: [], totalVoters: 0, closed: false,
    publicVoters: false, multipleChoice: false, quiz: false, hideResultsUntilClose: false,
    creator: false, hasResults: false, solution: "",
  };
  const msg = makeMessage(1, { peerId: 55, kind: "poll", text: "", poll });
  const view = mountChat({ dialog: { id: 55 }, cached: [msg] });
  await settle();
  const button = () => view.target.querySelector<HTMLButtonElement>(".poll-tr-btn")!;
  const old = deferredInvoke("translate_poll");
  button().click();
  await settle();
  const edited = { ...msg, edited: true, poll: { ...poll, question: "After?" } };
  view.component.receive({ type: "edited", message: edited });
  await settle();
  old.resolve({ question: "До?", answers: [] });
  await settle();
  const question = () => view.target.querySelector(".poll-question")?.textContent;
  expect(question()).toBe("After?");
  const next = deferredInvoke("translate_poll");
  button().click();
  await settle();
  next.resolve({ question: "После?", answers: [] });
  await settle();
  view.component.receive({ type: "edited", message: { ...edited, poll: { ...edited.poll, totalVoters: 1 } } });
  await settle();
  expect(question()).toBe("После?");
});

function startChat(count: number) {
  const appSettings = makeSettings({ autoTranslateChatsBySlot: { "111": [55] } });
  const cached = Array.from({ length: count }, (_, i) => makeMessage(i + 1, { peerId: 55, text: "Hello" }));
  return mountChat({ dialog: { id: 55 }, appSettings, cached });
}

it("retries pending translations on re-enable and ignores the earlier result", async () => {
  const old = deferredInvoke("translate_message");
  const view = startChat(1);
  await settle();
  expect(callsOf("translate_message")).toHaveLength(1);
  const toggle = view.target.querySelector<HTMLButtonElement>('[aria-label="Автоперевод чата"]')!;
  const off = deferredInvoke("toggle_chat_auto_translate");
  toggle.click();
  await settle();
  const next = deferredInvoke("translate_message");
  const on = deferredInvoke("toggle_chat_auto_translate");
  toggle.click();
  await settle();
  expect(callsOf("translate_message")).toHaveLength(2);
  on.resolve(makeSettings());
  off.resolve(makeSettings());
  const translation = { entities: [], provider: "google", targetLang: "ru", fromCache: false };
  next.resolve({ ...translation, text: "Свежий перевод" });
  await settle();
  old.resolve({ ...translation, text: "Устаревший перевод" });
  await settle();
  expect(view.target.textContent).toContain("Свежий перевод");
  expect(view.target.textContent).not.toContain("Устаревший перевод");
});

it("discards queued work after leaving a chat", async () => {
  const requests = Array.from({ length: 3 }, () => deferredInvoke("translate_message"));
  const view = startChat(5);
  await settle();
  expect(callsOf("translate_message")).toHaveLength(3);
  view.unmount();
  requests.forEach((request) => request.resolve(null));
  await settle();
  expect(callsOf("translate_message")).toHaveLength(3);
});

it("lets manual translation supersede an in-flight auto-translation and ignores the stale auto result", async () => {
  const autoReq = deferredInvoke("translate_message");
  const view = startChat(1);
  await settle();
  expect(callsOf("translate_message")).toHaveLength(1);

  const manualReq = deferredInvoke("translate_message");
  const bubble = view.target.querySelector<HTMLElement>('[role="article"]')!;
  bubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await settle();
  const translateItem = contextMenu.items.find((item) => item.label === "Перевести")!;
  translateItem.action();
  await settle();
  expect(callsOf("translate_message")).toHaveLength(2);

  const translation = { entities: [], provider: "google", targetLang: "ru", fromCache: false };
  manualReq.resolve({ ...translation, text: "Ручной перевод" });
  await settle();
  autoReq.resolve({ ...translation, text: "Запоздалый автоперевод" });
  await settle();

  expect(view.target.textContent).toContain("Ручной перевод");
  expect(view.target.textContent).not.toContain("Запоздалый автоперевод");
});

it("runs deferred queued auto-translation if manual translation fails, and suppresses toast after unmount", async () => {
  const autoReqs = Array.from({ length: 3 }, () => deferredInvoke("translate_message"));
  const appSettings = makeSettings({ autoTranslateChatsBySlot: { "111": [55] } });
  const cached = Array.from({ length: 4 }, (_, i) => makeMessage(i + 1, { peerId: 55, text: `Hello ${i + 1}` }));
  const view = mountChat({
    dialog: { id: 55 },
    appSettings,
    cached,
  });
  await settle();
  // First 3 messages are in-flight; message 4 is still queued in autoTranslateQueue.
  expect(callsOf("translate_message")).toHaveLength(3);

  // Trigger manual translation on queued message 4.
  const manualReq = deferredInvoke("translate_message");
  const bubbles = view.target.querySelectorAll<HTMLElement>('[role="article"]');
  bubbles[3].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await settle();
  const translateItem = contextMenu.items.find((item) => item.label === "Перевести")!;
  translateItem.action();
  await settle();
  expect(callsOf("translate_message")).toHaveLength(4);

  // Resolve one auto request while manual 4 is still running -> message 4 must stay deferred, not dropped.
  const translation = { entities: [], provider: "google", targetLang: "ru", fromCache: false };
  autoReqs[0].resolve({ ...translation, text: "Один" });
  await settle();
  expect(callsOf("translate_message")).toHaveLength(4);

  // Now reject manual 4 -> deferred auto job for message 4 runs automatically.
  const deferredAutoReq = deferredInvoke("translate_message");
  manualReq.reject(new Error("manual failed"));
  await settle();
  expect(callsOf("translate_message")).toHaveLength(5);
  deferredAutoReq.resolve({ ...translation, text: "Авто после отказа" });
  await settle();
  expect(view.target.textContent).toContain("Авто после отказа");

  // Unmount during a pending manual failure -> no leaked error toast.
  const lateManual = deferredInvoke("translate_message");
  bubbles[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  await settle();
  const translateItem2 = contextMenu.items.find((item) => item.label === "Перевести")!;
  translateItem2.action();
  await settle();
  const seqBeforeUnmount = toastState.seq;
  view.unmount();
  lateManual.reject(new Error("after unmount"));
  await settle();
  expect(toastState.seq).toBe(seqBeforeUnmount);
});

const messageTranslation = { entities: [], provider: "google", targetLang: "ru", fromCache: false };

it.each([true, false])("uses the fresh head even when a cached translation completed = %s", async (done) => {
  const history = deferredInvoke("history");
  const old = deferredInvoke("translate_message");
  const view = startChat(1);
  await settle();
  if (done) {
    old.resolve({ ...messageTranslation, text: "Устаревший вариант" });
    await settle();
    expect(view.target.textContent).toContain("Устаревший вариант");
  }
  const fresh = deferredInvoke("translate_message");
  const updated = makeMessage(1, { peerId: 55, text: "Goodbye", edited: true });
  history.resolve([updated]);
  await settle();
  expect(view.target.textContent).toContain("Goodbye");
  expect(view.target.textContent).not.toContain("Устаревший вариант");
  expect(callsOf("translate_message")).toHaveLength(2);
  fresh.resolve({ ...messageTranslation, text: "До свидания" });
  if (!done) old.resolve({ ...messageTranslation, text: "Устаревший вариант" });
  await settle();
  expect(view.target.textContent).toContain("До свидания");
  expect(view.target.textContent).not.toContain("Устаревший вариант");
});

it.each([true, false])("keeps an in-flight translation on a metadata-only edit, auto = %s", async (auto) => {
  const request = deferredInvoke("translate_message");
  const msg = makeMessage(1, { peerId: 55, text: "Hello" });
  const view = auto ? startChat(1) : mountChat({ dialog: { id: 55 }, cached: [msg] });
  await settle();
  if (!auto) {
    view.target.querySelector<HTMLElement>('[role="article"]')!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
    await settle();
    contextMenu.items.find((item) => item.label === "Перевести")!.action();
    await settle();
  }
  expect(callsOf("translate_message")).toHaveLength(1);
  view.component.receive({ type: "edited", message: { ...msg, forwards: 42 } });
  await settle();
  request.resolve({ ...messageTranslation, text: "Привет" });
  await settle();
  expect(callsOf("translate_message")).toHaveLength(1);
  expect(view.target.textContent).toContain("Привет");
});

it("preserves a cached translation when the fresh page only changes metadata", async () => {
  const history = deferredInvoke("history");
  const old = deferredInvoke("translate_message");
  const view = startChat(1);
  await settle();
  old.resolve({ ...messageTranslation, text: "Привет" });
  history.resolve([makeMessage(1, { peerId: 55, text: "Hello", forwards: 12 })]);
  await settle();
  expect(view.target.textContent).toContain("Привет");
  expect(callsOf("translate_message")).toHaveLength(1);
});

it.each([true, false])("does not start queued translation for a deleted message, keep locally = %s", async (keepLocally) => {
  const requests = Array.from({ length: 3 }, () => deferredInvoke("translate_message"));
  const view = startChat(5);
  await settle();
  view.component.receive({ type: "deleted", peerId: 55, ids: [4], keepLocally });
  await settle();
  const left = deferredInvoke("translate_message");
  requests[0].resolve({ ...messageTranslation, text: "Первое" });
  await settle();
  expect(callsOf("translate_message").map((c) => (c.args[0] as { messageId: number }).messageId)).toEqual([1, 2, 3, 5]);
  left.resolve({ ...messageTranslation, text: "Пятое" });
  requests.slice(1).forEach((req) => req.resolve(messageTranslation));
  await settle();
  expect(callsOf("translate_message")).toHaveLength(4);
});

it("drops pending automatic work from an earlier visit even if the active slot is the same", async () => {
  const requests = Array.from({ length: 3 }, () => deferredInvoke("translate_message"));
  const view = startChat(4);
  await settle();
  activateAccount("222");
  activateAccount("111");
  requests[0].resolve({ ...messageTranslation, text: "Ранее открытая сессия" });
  await settle();
  expect(callsOf("translate_message")).toHaveLength(3);
  expect(view.target.textContent).not.toContain("Ранее открытая сессия");
});

it("replaces the in-flight LLM translation when the saved instruction changes", async () => {
  const instruction = writable("Переведи официально");
  const prompt = fromStore(instruction);
  const appSettings = makeSettings({ translationProvider: "llm", autoTranslateChatsBySlot: { "111": [55] } });
  Object.defineProperty(appSettings, "llmSystemPrompt", { get: () => prompt.current });
  const first = deferredInvoke("translate_message");
  const view = mountChat({ dialog: { id: 55 }, appSettings, cached: [makeMessage(1, { peerId: 55, text: "Hello" })] });
  await settle();
  const second = deferredInvoke("translate_message");
  instruction.set("Переведи неформально");
  await settle();
  expect(callsOf("translate_message")).toHaveLength(2);
  first.resolve({ ...messageTranslation, text: "Здравствуйте" });
  second.resolve({ ...messageTranslation, text: "Привет" });
  await settle();
  expect(view.target.textContent).toContain("Привет");
  expect(view.target.textContent).not.toContain("Здравствуйте");
});
