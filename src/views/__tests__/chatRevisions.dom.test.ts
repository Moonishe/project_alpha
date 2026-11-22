import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { click, messageMenuAction, mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { stubCommand } from "../../lib/test-setup/tauri";

describe("Chat revisions entry points", () => {
  it("opens the revisions panel from the edited badge", async () => {
    stubCommand("message_revisions", () => [
      { text: "old text", entities: [], date: 1_700_000_000, savedAt: 1_700_000_500 },
    ]);
    mountChat({ slot: "111", cached: [makeMessage(1, { text: "new text", edited: true })] });
    await settle();

    click('.message[data-key="1"] .edited-btn');
    await settle();

    expect(document.querySelector(".revisions h2")?.textContent).toBe("История правок");
    expect(document.body.textContent).toContain("old text");
  });

  it("opens from the badge while selecting, without toggling the row", async () => {
    stubCommand("message_revisions", () => []);
    mountChat({ slot: "111", cached: [makeMessage(1, { text: "hello", edited: true })] });
    await settle();

    messageMenuAction(1, "Выделить");
    await settle();
    expect(document.querySelector(".select-bar")).not.toBeNull();

    click('.message[data-key="1"] .edited-btn');
    await settle();

    // The row's capture handler skips the badge; the click opens the panel
    // instead of deselecting the message underneath it.
    expect(document.querySelector(".revisions")).not.toBeNull();
    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 1");
  });

  it("still opens from the context menu and explains an empty history", async () => {
    stubCommand("message_revisions", () => []);
    mountChat({ slot: "111", cached: [makeMessage(1, { edited: true })] });
    await settle();

    messageMenuAction(1, "История правок");
    await settle();

    const text = document.body.textContent ?? "";
    expect(text).toContain("Сохранённых версий нет");
    // The reason versions can be missing is data, not UI: say so.
    expect(text).toContain("до того, как сообщение попало в локальный кэш");
  });
});