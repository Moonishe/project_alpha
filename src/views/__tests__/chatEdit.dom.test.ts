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
import { callsOf, deferredInvoke, lastCallOf } from "../../lib/test-setup/tauri";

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

  it.each(["before", "after"] as const)(
    "renders the canonical quote and link when the edit event arrives %s the response",
    async (eventOrder) => {
      const response = deferredInvoke<void>("edit_message");
      const { component } = mountChat({
        slot: "111",
        cached: [makeMessage(1, { outgoing: true, text: "original" })],
      });
      await settle();

      messageMenuAction(1, "Изменить");
      await settle();
      typeDraft("> new [link](https://example.com)");
      pressEnter();
      await settle();
      expect(callsOf("edit_message")).toHaveLength(1);

      const selector = '.message[data-key="1"] .rich';
      const receiveEdit = () => component.receive({
        type: "edited",
        message: makeMessage(1, {
          outgoing: true,
          edited: true,
          text: "new link",
          entities: [
            { kind: "quote", offset: 0, length: 8 },
            { kind: "textUrl", offset: 4, length: 4, target: "https://example.com" },
          ],
        }),
      });

      if (eventOrder === "before") {
        receiveEdit();
        await settle();
        expect(query(selector)?.textContent).toBe("new link");
      }
      response.resolve(undefined);
      await settle();
      if (eventOrder === "after") {
        expect(query(selector)?.textContent).toBe("original");
        receiveEdit();
        await settle();
      }

      expect(query(selector)?.textContent).toBe("new link");
      const link = query(`${selector} .quote a`);
      expect(link?.textContent).toBe("link");
      expect(link?.getAttribute("href")).toBe("https://example.com");
      expect(query(".compose-bar")).toBeNull();
    },
  );

  it("applies the server-accepted row from edit_message when no live edited event arrives", async () => {
    const response = deferredInvoke<{ text: string; entities: Array<{ kind: string; offset: number; length: number; target?: string }> }>("edit_message");
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { outgoing: true, text: "original" })],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();
    typeDraft("new [link](https://example.com)");
    pressEnter();
    await settle();
    expect(callsOf("edit_message")).toHaveLength(1);

    response.resolve({
      text: "new link",
      entities: [{ kind: "textUrl", offset: 4, length: 4, target: "https://example.com" }],
    });
    await settle();

    const selector = '.message[data-key="1"] .rich';
    expect(query(selector)?.textContent).toBe("new link");
    const link = query(`${selector} a`);
    expect(link?.textContent).toBe("link");
    expect(link?.getAttribute("href")).toBe("https://example.com");
    expect(query('.message[data-key="1"] .edited-btn')?.textContent).toContain("изменено");
    expect(query(".compose-bar")).toBeNull();
  });

  it("preserves a live edited event when edit_message resolves later with stale data", async () => {
    const response = deferredInvoke<{ text: string; entities: Array<{ kind: string; offset: number; length: number; target?: string }> }>("edit_message");
    const { component } = mountChat({
      slot: "111",
      cached: [makeMessage(1, { outgoing: true, text: "original" })],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();
    typeDraft("new [link](https://example.com)");
    pressEnter();
    await settle();
    expect(callsOf("edit_message")).toHaveLength(1);

    component.receive({
      type: "edited",
      message: makeMessage(1, {
        outgoing: true,
        edited: true,
        text: "canonical live",
        entities: [{ kind: "bold", offset: 10, length: 4 }],
      }),
    });
    await settle();

    response.resolve({ text: "stale", entities: [] });
    await settle();

    const selector = '.message[data-key="1"] .rich';
    expect(query(selector)?.textContent).toBe("canonical live");
    expect(query(`${selector} .bold`)?.textContent).toBe("live");
    expect(query(".compose-bar")).toBeNull();
  });
});

describe("Chat edit formatting-loss warning (N-07)", () => {
  it("edits a hidden-link message without a warning", async () => {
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

    // The [текст](target) form carries a hidden link into the draft, so the
    // edit starts right away.
    expect(query(".confirm")).toBeNull();
    expect(query(".compose-bar .cb-title")?.textContent).toBe("Редактирование");
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe(
      "secret [link](https://example.com)",
    );
  });

  it("edits an underlined message without a warning", async () => {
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

    // The ++typing marker carries underline into the draft, so the edit
    // starts right away.
    expect(query(".confirm")).toBeNull();
    expect(query(".compose-bar .cb-title")?.textContent).toBe("Редактирование");
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe("++underlined++");
  });

  it("opens a representable quote without warning and skips an unchanged edit", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          outgoing: true,
          text: "quoted words",
          entities: [{ kind: "quote", offset: 0, length: 12 }],
        }),
      ],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();

    expect(query(".confirm")).toBeNull();
    expect(query(".compose-bar .cb-title")?.textContent).toBe("Редактирование");
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe("> quoted words");

    pressEnter();
    await settle();

    expect(callsOf("edit_message")).toHaveLength(0);
    expect(query(".compose-bar")).toBeNull();
  });

  it("warns before dropping a quote that covers only part of a line", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          outgoing: true,
          text: "some quoted words",
          entities: [{ kind: "quote", offset: 5, length: 12 }],
        }),
      ],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();

    expect(query(".confirm")?.textContent).toContain("цитата");
    expect(query(".compose-bar")).toBeNull();
    expect(callsOf("edit_message")).toHaveLength(0);

    click(".confirm .danger");
    await settle();
    expect(query(".confirm")).toBeNull();
    expect(query(".compose-bar .cb-title")?.textContent).toBe("Редактирование");
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe("some quoted words");

    pressEnter();
    await settle();

    expect(callsOf("edit_message")).toHaveLength(0);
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
