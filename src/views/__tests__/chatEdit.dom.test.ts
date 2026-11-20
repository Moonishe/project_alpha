import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import {
  click,
  messageMenuAction,
  mountChat,
  pressEnter,
  query,
  settle,
  typeDraft,
} from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, lastCallOf } from "../../lib/test-setup/tauri";

describe("Chat edit no-op detection (N-23)", () => {
  it("Enter without changes does not send an edit for a formatted message", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          outgoing: true,
          text: "hello bold",
          entities: [{ kind: "bold", offset: 6, length: 4 }],
        }),
      ],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();
    // The draft carries the typing markers, the stored text does not.
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe("hello **bold**");

    pressEnter();
    await settle();

    expect(callsOf("edit_message")).toHaveLength(0);
    // The edit still completes: the compose bar closes without an RPC.
    expect(query(".compose-bar")).toBeNull();
  });

  it("Enter without changes does not send an edit for a plain message", async () => {
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { outgoing: true, text: "just text" })],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();
    pressEnter();
    await settle();

    expect(callsOf("edit_message")).toHaveLength(0);
    expect(query(".compose-bar")).toBeNull();
  });

  it("treats edge whitespace trimmed by the composer as no change", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          outgoing: true,
          text: "hi ",
          entities: [{ kind: "bold", offset: 0, length: 2 }],
        }),
      ],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe("**hi** ");
    pressEnter();
    await settle();

    expect(callsOf("edit_message")).toHaveLength(0);
  });

  it("a changed draft still sends the edit with its markers", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          outgoing: true,
          text: "hello bold",
          entities: [{ kind: "bold", offset: 6, length: 4 }],
        }),
      ],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();
    typeDraft("hello **bold** again");
    pressEnter();
    await settle();

    expect(callsOf("edit_message")).toHaveLength(1);
    expect(lastCallOf("edit_message")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      messageId: 1,
      text: "hello **bold** again",
    });
  });
});

describe("Chat edit formatting-loss warning (N-07)", () => {
  it("warns before editing a message with a hidden link target", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          outgoing: true,
          text: "secret link",
          entities: [{ kind: "textUrl", offset: 7, length: 4, target: "https://example.com" }],
        }),
      ],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();

    // The warning is up; edit mode has not started and nothing was sent.
    expect(query(".confirm")).not.toBeNull();
    expect(query(".confirm")?.textContent).toContain("ссылка");
    expect(query(".compose-bar")).toBeNull();
    expect(callsOf("edit_message")).toHaveLength(0);

    // Cancelling leaves the message and the composer untouched.
    click(".confirm .ghost");
    await settle();
    expect(query(".confirm")).toBeNull();
    expect(query(".compose-bar")).toBeNull();
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe("");

    // Accepting the loss starts the edit with the plain-text draft.
    messageMenuAction(1, "Изменить");
    await settle();
    click(".confirm .danger");
    await settle();
    expect(query(".confirm")).toBeNull();
    expect(query(".compose-bar .cb-title")?.textContent).toBe("Редактирование");
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe("secret link");
  });

  it("warns before editing a message with underline formatting", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          outgoing: true,
          text: "underlined",
          entities: [{ kind: "underline", offset: 0, length: 10 }],
        }),
      ],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();

    expect(query(".confirm")).not.toBeNull();
    expect(query(".confirm")?.textContent).toContain("подчёркивание");
    expect(query(".compose-bar")).toBeNull();
  });

  it("edits a message with only supported marks without a warning", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          outgoing: true,
          text: "bold",
          entities: [{ kind: "bold", offset: 0, length: 4 }],
        }),
      ],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();

    expect(query(".confirm")).toBeNull();
    expect(query(".compose-bar .cb-title")?.textContent).toBe("Редактирование");
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe("**bold**");
  });

  it("does not warn for links Telegram re-derives from the text itself", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          outgoing: true,
          text: "see https://example.com",
          entities: [{ kind: "url", offset: 4, length: 19 }],
        }),
      ],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();

    expect(query(".confirm")).toBeNull();
    expect(query(".compose-bar .cb-title")?.textContent).toBe("Редактирование");
  });
});