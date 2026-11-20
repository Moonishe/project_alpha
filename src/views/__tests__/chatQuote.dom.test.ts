import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { forgetMediaUrls } from "../../lib/ipc";
import { mountChat, query, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";

// The URL cache is module-level and keyed by slot:peerId:messageId.
beforeEach(() => {
  forgetMediaUrls();
});

describe("quote to a deleted or off-window message", () => {
  it("draws the cached deleted text instead of the generic placeholder", async () => {
    stubCommand("cached_message", () =>
      makeMessage(1, { text: "старая заметка", deleted: true, deletedAt: 1_700_000_100 }),
    );
    mountChat({ slot: "111", cached: [makeMessage(2, { text: "ответ", replyToId: 1 })] });
    await settle();

    const text = query('.message[data-key="2"] .q-text');
    expect(text?.textContent).toContain("старая заметка");
    expect(callsOf("cached_message")).toHaveLength(1);
    expect(callsOf("cached_message")[0].args[0]).toMatchObject({
      slot: "111",
      peerId: 7,
      messageId: 1,
    });
  });

  it("asks the cache once and keeps the placeholder on a miss", async () => {
    stubCommand("cached_message", () => null);
    mountChat({ slot: "111", cached: [makeMessage(2, { text: "ответ", replyToId: 1 })] });
    await settle();

    expect(query('.message[data-key="2"] .q-text')?.textContent).toBe("Сообщение");
    expect(callsOf("cached_message")).toHaveLength(1);
  });

  it("never hits the cache when the target is loaded", async () => {
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "рядом" }), makeMessage(2, { text: "ответ", replyToId: 1 })],
    });
    await settle();

    expect(query('.message[data-key="2"] .q-text')?.textContent).toContain("рядом");
    expect(callsOf("cached_message")).toHaveLength(0);
  });
});