import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";
import { tick } from "svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));
const recorder = vi.hoisted(() => vi.fn());
vi.mock("../../lib/VoiceRecorder.svelte", () => ({ default: recorder }));

import { activateAccount } from "../../lib/ipc";
import { settings } from "../../lib/settings.svelte";
import { updater } from "../../lib/updater.svelte";
import { clearFailedOutgoing } from "../../lib/failedOutgoing.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import Chat from "../Chat.svelte";

const initialKey = settings.groqApiKey;
afterEach(() => { settings.groqApiKey = initialKey; recorder.mockClear(); clearFailedOutgoing(); });
function chat(id = 51) {
  activateAccount("1");
  stubCommand("cached_history", []);
  stubCommand("history", []);
  return render(Chat, { props: {
    dialog: makeDialog({ id }), slot: "1", now: 1_700_000_000,
    onread: vi.fn(), onsent: vi.fn(), oninfo: vi.fn(), onforward: vi.fn(),
    onopenchat: vi.fn(), onjumped: vi.fn(), ondraft: vi.fn(),
  } });
}

it("stacks the link preview above the composer", async () => {
  const view = chat();
  const input = view.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;
  await fireEvent.input(input, { target: { value: "https://example.com" } });
  const footer = await view.container.querySelector("footer.has-link-preview");
  expect(footer).not.toBeNull();
  expect(footer?.firstElementChild?.classList.contains("link-preview-bar")).toBe(true);
  expect(footer?.querySelector(".composer-pill")).not.toBeNull();
});
async function wiki() {
  const view = chat();
  const pending = deferredInvoke("lookup_wiki_summary");
  const input = view.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;
  await fireEvent.input(input, { target: { value: ".wiki Atom" } });
  await fireEvent.click(view.getByLabelText("Отправить"));
  expect(callsOf("lookup_wiki_summary")).toHaveLength(1);
  return { view, input, pending };
}
const article = { lang: "ru", title: "Атом", extract: "Пример", url: "" };

it.each(["", "Следующее сообщение"])("only clears the immediately sent card when the next draft is '%s'", async (next) => {
  const { view, input, pending } = await wiki();
  pending.resolve(article);
  await view.findByText("Атом");
  const outgoing = deferredInvoke("submit_outgoing");
  await fireEvent.click(view.getByText("Отправить", { selector: ".lookup-actions button" }));
  expect(callsOf("submit_outgoing")).toHaveLength(1);
  if (next) await fireEvent.input(input, { target: { value: next } });
  outgoing.resolve({ queued: true, messages: [] });
  await waitFor(() => expect(input.value).toBe(next));
});

it("ignores a delayed answer after changing language", async () => {
  const { view, pending } = await wiki();
  const lang = view.getByLabelText("Язык Wikipedia") as HTMLSelectElement;
  await fireEvent.change(lang, { target: { value: "en" } });
  pending.resolve(article);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(lang.value).toBe("en");
  expect(view.queryByText("Атом")).toBeNull();
});

it("drops the previous article when its query changes", async () => {
  const { view, pending } = await wiki();
  pending.resolve(article);
  await view.findByText("Атом");
  await fireEvent.input(view.getByPlaceholderText("Запрос в Wikipedia…"), { target: { value: "Ion" } });
  expect(view.queryByText("Атом")).toBeNull();
});

it("does not replace a draft typed while the article was loading", async () => {
  const { view, input, pending } = await wiki();
  await fireEvent.input(input, { target: { value: "Мой новый текст" } });
  pending.resolve(article);
  await new Promise(resolve => setTimeout(resolve, 0));
  const insert = view.queryByText("Вставить");
  if (insert) await fireEvent.click(insert);
  expect(input.value).toBe("Мой новый текст");
});

it("exposes the lookup tabs as a keyboard-operable tablist with an associated panel", async () => {
  const { view } = await wiki();
  const tablist = view.getByRole("tablist", { name: "Источник поиска" });
  const wikiTab = view.getByRole("tab", { name: "Wikipedia" });
  const githubTab = view.getByRole("tab", { name: "GitHub" });
  const panel = view.getByRole("tabpanel");

  expect(tablist.contains(wikiTab)).toBe(true);
  expect(wikiTab.getAttribute("aria-controls")).toBe(panel.id);
  expect(panel.getAttribute("aria-labelledby")).toBe(wikiTab.id);
  expect(wikiTab.getAttribute("tabindex")).toBe("0");
  expect(githubTab.getAttribute("tabindex")).toBe("-1");

  await fireEvent.keyDown(wikiTab, { key: "ArrowRight" });
  expect(githubTab.getAttribute("aria-selected")).toBe("true");
  expect(wikiTab.getAttribute("tabindex")).toBe("-1");
  expect(githubTab.getAttribute("tabindex")).toBe("0");
  expect(document.activeElement).toBe(githubTab);
  expect(panel.getAttribute("aria-labelledby")).toBe(githubTab.id);

  await fireEvent.keyDown(githubTab, { key: "Home" });
  expect(wikiTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(wikiTab);

  await fireEvent.keyDown(wikiTab, { key: "End" });
  expect(githubTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(githubTab);

  await fireEvent.keyDown(githubTab, { key: "ArrowLeft" });
  expect(wikiTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(wikiTab);
});

it("keeps GitHub selected after a late Wikipedia response", async () => {
  const { view, pending } = await wiki();
  await fireEvent.click(view.getByRole("tab", { name: "GitHub" }));
  pending.resolve(article);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(view.getByPlaceholderText("Логин или owner/repo…")).toBeTruthy();
  expect(view.queryByText("Атом")).toBeNull();
});

async function record(key = "test-only") {
  settings.groqApiKey = key;
  const view = chat();
  await fireEvent.click(view.getByLabelText("Записать голосовое"));
  await waitFor(() => expect(recorder).toHaveBeenCalled());
  const dictate = recorder.mock.calls.at(-1)![1].ondictate as (blob: Blob) => Promise<void>;
  return { view, dictate };
}

it("keeps the updater waiting when a second chat opens or closes during voice recording", async () => {
  const { view } = await record();
  expect(updater.recordingActive).toBe(true);
  const other = chat(55);
  await tick();
  expect(updater.recordingActive).toBe(true);
  other.unmount();
  await tick();
  expect(updater.recordingActive).toBe(true);
  view.unmount();
  await tick();
  expect(updater.recordingActive).toBe(false);
});

it("waits for both recorders when the first one is cancelled", async () => {
  const { view } = await record();
  const other = chat(55);
  await fireEvent.click(other.container.querySelector('[aria-label="Записать голосовое"]')!);
  await waitFor(() => expect(recorder).toHaveBeenCalledTimes(2));
  recorder.mock.calls[0]![1].oncancel();
  await tick();
  expect(updater.recordingActive).toBe(true);
  other.unmount();
  await tick();
  expect(updater.recordingActive).toBe(false);
  view.unmount();
});

it("holds the update until the dictated text reaches the draft", async () => {
  const { view, dictate } = await record();
  const pending = deferredInvoke("transcribe_audio_bytes");
  const blob = new Blob(["audio"]);
  blob.arrayBuffer = async () => new ArrayBuffer(1);
  const result = dictate(blob);
  const input = await view.findByPlaceholderText("Сообщение") as HTMLTextAreaElement;
  const held = updater.recordingActive;
  pending.resolve("Успели записать");
  await result;
  await tick();
  expect(input.value).toBe("Успели записать");
  expect(updater.recordingActive).toBe(false);
  expect(held).toBe(true);
});

it.each([true, false])("waits for the voice outbox receipt even if the chat unmounts (success %s)", async (success) => {
  const { view } = await record();
  const send = recorder.mock.calls.at(-1)![1].onsend as (blob: Blob) => Promise<void>;
  const pending = deferredInvoke("submit_outgoing");
  const result = send(new Blob(["audio"]));
  await waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(1));
  view.unmount();
  await tick();
  expect(updater.recordingActive).toBe(true);
  if (success) pending.resolve({ queued: true, messages: [] });
  else pending.reject(new Error("offline"));
  await result;
  expect(updater.recordingActive).toBe(false);
});

it("appends the transcript to text typed during recognition", async () => {
  const { view, dictate } = await record();
  const pending = deferredInvoke("transcribe_audio_bytes");
  const blob = new Blob(["audio"]);
  blob.arrayBuffer = async () => new ArrayBuffer(1);
  const result = dictate(blob);
  const input = await view.findByPlaceholderText("Сообщение") as HTMLTextAreaElement;
  await fireEvent.input(input, { target: { value: "Мой текст" } });
  pending.resolve(" продолжение ");
  await result;
  expect(input.value).toBe("Мой текст продолжение");
});

it.each(["unconfigured", "empty", "stale"])("pauses a pending installation on %s dictation", async (reason) => {
  const { view, dictate } = await record(reason === "unconfigured" ? "" : "test-only");
  updater.setStateForTest({
    kind: "ready_to_install", attemptId: "voice",
    release: { id: "offline", version: "1.2.3", displayVersion: "1.2.3", sizeBytes: null, notes: [] },
  });
  stubCommand("install_and_relaunch", () => { throw new Error("unexpected restart"); });
  const install = updater.installNow();
  try {
    expect(updater.state.kind).toBe("waiting_recording");
    const blob = new Blob(["audio"]);
    blob.arrayBuffer = async () => new ArrayBuffer(1);
    stubCommand("transcribe_audio_bytes", () => "");
    const task = dictate(blob);
    if (reason === "stale") view.unmount();
    await Promise.all([task, install]);
    expect(callsOf("install_and_relaunch")).toHaveLength(0);
    expect(updater.state).toMatchObject({ kind: "error", stage: "prepare", retryable: true });
    expect(updater.canStartVoiceRecording()).toBe(true);
  } finally {
    updater.setStateForTest({ kind: "idle" });
  }
});

it("restores the composer when transcription is not configured", async () => {
  const { view, dictate } = await record("");
  await dictate(new Blob(["audio"]));
  await tick();
  expect(view.queryByPlaceholderText("Сообщение")).toBeTruthy();
});

it("does not submit audio that finished reading after switching chats", async () => {
  const { view, dictate } = await record();
  const blob = new Blob(["audio"]);
  let finish!: (value: ArrayBuffer) => void;
  blob.arrayBuffer = () => new Promise(resolve => { finish = resolve; });
  const result = dictate(blob);
  view.unmount();
  const next = chat(52);
  expect(updater.recordingActive).toBe(true);
  finish(new ArrayBuffer(1));
  await result;
  expect(updater.recordingActive).toBe(false);
  expect(callsOf("transcribe_audio_bytes")).toHaveLength(0);
  expect((next.getByPlaceholderText("Сообщение") as HTMLTextAreaElement).value).toBe("");
});
