import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { settings } from "../../lib/settings.svelte";
import { mountChat, settle, typeDraft } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke } from "../../lib/test-setup/tauri";

const previous = settings.sendWithCtrlEnter;
afterEach(() => { settings.sendWithCtrlEnter = previous; });

describe("Message send shortcut", () => {
  it.each([
    { shortcut: "Enter", ctrlMode: false, modifiers: {} },
    { shortcut: "Ctrl+Enter", ctrlMode: true, modifiers: { ctrlKey: true } },
    { shortcut: "Cmd+Enter", ctrlMode: true, modifiers: { metaKey: true } },
  ])("submits once on $shortcut", async ({ ctrlMode, modifiers }) => {
    settings.sendWithCtrlEnter = ctrlMode;
    mountChat();
    await settle();
    const box = typeDraft("Привет");
    const sent = deferredInvoke("submit_outgoing");
    const event = { key: "Enter", code: "Enter", ...modifiers };
    expect(await fireEvent.keyDown(box, event)).toBe(false);
    await fireEvent.keyDown(box, { ...event, repeat: true });
    await settle();
    expect(callsOf("submit_outgoing")).toHaveLength(1);
    sent.resolve({ queued: true, messages: [] });
    await settle();
  });

  it.each([false, true])("respects Shift, Alt, IME, autocomplete and native newlines (Ctrl mode %s)", async (ctrlMode) => {
    settings.sendWithCtrlEnter = ctrlMode;
    mountChat({ dialog: { kind: "group" }, initialDraft: "Альфа @al" });
    await settle();
    const box = typeDraft("Альфа @al");
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
    await fireEvent.keyDown(box, { key: "Tab" });
    expect(box.value).toBe("Альфа @all ");
    const modifiers = [
      { shiftKey: true }, { shiftKey: true, ctrlKey: true }, { altKey: true },
      { ctrlKey: ctrlMode, isComposing: true }, { ctrlKey: ctrlMode, keyCode: 229 },
      ...(ctrlMode ? [{}, { repeat: true }] : []),
    ];
    for (const modifier of modifiers) {
      // No preventDefault here. The textarea owns text input and line breaks.
      expect(await fireEvent.keyDown(box, { key: "Enter", ...modifier })).toBe(true);
    }
    expect(callsOf("submit_outgoing")).toHaveLength(0);
    expect(box.value).toBe("Альфа @all ");
  });
});
