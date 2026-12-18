import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/svelte";
vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
import { mountChat, query, settle } from "../../lib/test-setup/chat";
import { callsOf } from "../../lib/test-setup/tauri";
import { settings } from "../../lib/settings.svelte";
import { setTrackingSettings } from "../../lib/urlCleaner";
import { activateAccount } from "../../lib/ipc";

const editor = () => query("footer textarea") as HTMLTextAreaElement;
const tracked = "https://example.com/?utm_source=tg&id=7";
const file = () => new File(["hello"], "example.txt", { type: "text/plain" });
const before = settings.streamerMode;

async function transfer(target: Element, type: string, files: File[] = [], text = tracked) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === "paste" ? "clipboardData" : "dataTransfer", {
    value: { files, types: files.length ? ["Files", "text/plain"] : ["text/plain"], getData: () => text },
  });
  await fireEvent(target, event);
  await settle();
  return event.defaultPrevented;
}

beforeEach(() => {
  settings.streamerMode = false;
  setTrackingSettings({ onOpen: true, onPaste: true });
});
afterEach(() => { settings.streamerMode = before; });

describe("clipboard and dropped files", () => {
  it("cleans only the pasted URL and replaces the whole selected emoji", async () => {
    mountChat({ initialDraft: "А👩‍💻Б", appSettings: { stripTrackingOnPaste: true, customTrackingParams: [] } as never });
    await settle();
    const field = editor();
    field.setSelectionRange(2, 3);
    expect(await transfer(field, "paste")).toBe(true);
    expect(field.value).toBe("Аhttps://example.com/?id=7Б");
    expect(field.selectionStart).toBe(field.value.length - 1);
    expect(await transfer(field, "paste", [], "новый текст")).toBe(false);
  });

  it("uses the selected whole character for a plain paste and blocks incomplete replacements", async () => {
    mountChat({ initialDraft: "А👩‍💻Б" });
    await settle();
    const field = editor();
    field.setSelectionRange(2, 3);
    expect(await transfer(field, "paste", [], "Ю")).toBe(true);
    expect(field.value).toBe("АЮБ");
    field.setSelectionRange(1, 2);
    expect(await transfer(field, "paste", [], "а".repeat(4095))).toBe(true);
    expect(field.value).toBe("АЮБ");
  });

  it("opens a file preview before cleaning a URL and preserves the text when cancelled", async () => {
    mountChat({ initialDraft: "черновик", appSettings: { stripTrackingOnPaste: true, customTrackingParams: [] } as never });
    await settle();
    const field = editor();
    field.setSelectionRange(0, 3);
    expect(await transfer(field, "paste", [file()])).toBe(true);
    expect(query(".sendbox")?.textContent).toContain("example.txt");
    expect(field.value).toBe("черновик");
    await fireEvent.keyDown(window, { key: "Escape" });
    await settle();
    expect(document.querySelector(".sendbox")).toBeNull();
    expect(field.value).toBe("черновик");
    expect(callsOf("submit_outgoing")).toHaveLength(0);
  });

  it("preserves native text drops only in editable fields and clears the file overlay", async () => {
    mountChat();
    await settle();
    const chat = query(".chat")!;
    for (const type of ["dragover", "drop"]) {
      expect(await transfer(editor(), type)).toBe(false);
      expect(await transfer(chat, type)).toBe(true);
    }
    expect(await transfer(chat, "dragover", [file()])).toBe(true);
    expect(query(".dropzone")).toBeTruthy();
    expect(await transfer(chat, "drop", [file()])).toBe(true);
    expect(document.querySelector(".dropzone")).toBeNull();
    expect(query(".sendbox")?.textContent).toContain("example.txt");
    expect(callsOf("submit_outgoing")).toHaveLength(0);
  });

  it.each(["mask", "slot", "closed topic"])("does not stage files with a stale or unavailable destination (%s)", async mode => {
    mountChat({ slot: "111", forumTopic: mode === "closed topic" ? {
      id: 12, title: "Тема", iconColor: 0, iconEmojiId: null, topMessageId: 0, lastDate: 0,
      readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0, pinned: false, closed: true, hidden: false, preview: "",
    } : undefined });
    await settle();
    if (mode === "mask") settings.streamerMode = true;
    if (mode === "slot") { activateAccount("222"); activateAccount("111"); }
    await settle();
    const chat = query(".chat")!;
    expect(await transfer(chat, "dragover", [file()])).toBe(true);
    expect(document.querySelector(".dropzone")).toBeNull();
    expect(await transfer(chat, "drop", [file()])).toBe(true);
    if (editor()) expect(await transfer(editor(), "paste", [file()])).toBe(true);
    settings.streamerMode = false;
    await settle();
    expect(document.querySelector(".sendbox")).toBeNull();
    expect(callsOf("submit_outgoing")).toHaveLength(0);
  });
});
