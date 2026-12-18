import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { activateAccount } from "../../lib/ipc";
import { closeMenu, contextMenu } from "../../lib/menu.svelte";
import { toastState } from "../../lib/notify.svelte";
import { pluginEngine } from "../../lib/plugins/engine.svelte";
import type { PluginMenuActionResult } from "../../lib/plugins/types";
import {
  click, messageElement, messageMenuAction, mountChat, openContextMenu, runMenuAction, settle, typeDraft,
} from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";

function pendingResult<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const label = "Проверка действия";
const composer = () => document.querySelector<HTMLTextAreaElement>("footer textarea")!;
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

beforeEach(() => {
  vi.useFakeTimers();
  toastState.text = "";
  vi.spyOn(pluginEngine, "getMenuItems").mockImplementation((location) => [
    { location, pluginId: "test-tools", id: "test", label },
  ]);
  vi.spyOn(pluginEngine, "invokeMenuItem").mockResolvedValue({ insertDraft: "Черновик" });
});

afterEach(() => {
  closeMenu();
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

describe("plugin menu integration in Chat", () => {
  it("passes only the saved chat scope from the header and can insert a draft", async () => {
    mountChat({ dialog: { kind: "saved" }, cached: [makeMessage(10)] });
    await settle();
    click(".header-more-btn");
    expect(pluginEngine.getMenuItems).toHaveBeenCalledWith("chat_header", { chatKind: "user" });
    expect(contextMenu.items.find(i => i.label === label)?.separator).toBe(true);
    runMenuAction(label);
    await settle();
    expect(pluginEngine.invokeMenuItem).toHaveBeenCalledWith("test-tools", "test", {
      location: "chat_header", peerId: 7, chatKind: "user", slot: "111",
    });
    expect(composer().value).toBe("Черновик");
  });

  it("passes filters for a message and masks spoilers, leaving destructive actions last", async () => {
    mountChat({ dialog: { kind: "group" }, cached: [makeMessage(10, {
      text: "abc def", entities: [{ kind: "spoiler", offset: 4, length: 3 }],
    })] });
    await settle();
    const entries = openContextMenu(messageElement(10));
    expect(pluginEngine.getMenuItems).toHaveBeenCalledWith("message", {
      chatKind: "group", outgoing: false, kind: "text", hasText: true,
    });
    expect(entries.at(-1)?.label).toBe("Удалить");
    runMenuAction(label);
    await settle();
    expect(pluginEngine.invokeMenuItem).toHaveBeenCalledWith("test-tools", "test", {
      location: "message", peerId: 7, chatKind: "group", slot: "111", messageId: 10,
      senderName: "Alice", text: "abc •••", outgoing: false, kind: "text",
    });
  });

  it.each(["exportProtected", "ephemeral", "deleted"] as const)("skips actions on %s content", async (flag) => {
    mountChat({ cached: [makeMessage(10, { [flag]: true })] });
    await settle();
    const entries = openContextMenu(messageElement(10));
    expect(entries.map(row => row.label)).not.toContain(label);
    expect(pluginEngine.invokeMenuItem).not.toHaveBeenCalled();
  });

  it("does not overwrite a draft edited and then restored during the operation", async () => {
    const later = pendingResult<PluginMenuActionResult>();
    vi.mocked(pluginEngine.invokeMenuItem).mockReturnValueOnce(later.promise);
    mountChat({ cached: [makeMessage(10)] });
    await settle();
    messageMenuAction(10, label);
    typeDraft("abc");
    typeDraft("");
    later.resolve({ insertDraft: "Устарело" });
    await settle();
    expect(composer().value).toBe("");
  });

  it("keeps clipboard failure visible instead of confirming a failed action", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    vi.mocked(pluginEngine.invokeMenuItem).mockResolvedValueOnce({ toast: "Готово", copyText: "Test" });
    mountChat({ cached: [makeMessage(10)] });
    await settle();
    messageMenuAction(10, label);
    await settle();
    expect(writeText).toHaveBeenCalledWith("Test");
    expect(toastState.text).toBe("Не удалось скопировать");
  });

  it("discards a result after returning to the same account during clipboard IO", async () => {
    const pending = pendingResult<void>();
    const writeText = vi.fn(() => pending.promise);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    vi.mocked(pluginEngine.invokeMenuItem).mockResolvedValueOnce({ insertDraft: "Устарело", toast: "Готово", copyText: "A" });
    mountChat({ cached: [makeMessage(10)] });
    await settle();
    messageMenuAction(10, label);
    await settle();
    expect(writeText).toHaveBeenCalledWith("A");
    activateAccount("222");
    activateAccount("111");
    pending.resolve();
    await settle();
    expect(composer().value).toBe("");
    expect(toastState.text).toBe("");
  });
});
