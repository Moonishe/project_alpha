import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import type { Message } from "../../lib/ipc";
import {
  click,
  clickSend,
  failedJob,
  failedJobs,
  messageMenuAction,
  mountChat,
  query,
  settle,
  typeDraft,
  typeInto,
} from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, lastCallOf } from "../../lib/test-setup/tauri";

describe("Chat outgoing payload preservation", () => {
  it("keeps a failed text payload and retries it unchanged", async () => {
    const first = deferredInvoke<Message>("send_message");
    const second = deferredInvoke<Message>("send_message");
    const view = mountChat({ slot: "111" });
    await settle();

    typeDraft("hello retry");
    clickSend();
    await settle();

    expect(callsOf("send_message")).toHaveLength(1);
    expect(lastCallOf("send_message")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      text: "hello retry",
      replyTo: null,
    });

    first.reject({ code: "TEST_FAIL", message: "boom" });
    await settle();

    expect(failedJob().textContent).toContain("Не отправлено: hello retry");
    expect(failedJob().textContent).toContain("boom");

    click(".failed-job button.ghost");
    await settle();

    expect(callsOf("send_message")).toHaveLength(2);
    expect(lastCallOf("send_message")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      text: "hello retry",
      replyTo: null,
    });

    second.resolve(
      makeMessage(100, { outgoing: true, text: "hello retry", peerId: 7 }),
    );
    await settle();

    expect(failedJobs()).toHaveLength(0);
    expect(view.handlers.onsent).toHaveBeenCalledTimes(1);
    expect(view.handlers.onsent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 100, text: "hello retry" }),
    );
    expect(document.body.textContent).toContain("hello retry");
  });

  it("keeps the reply in the failed payload and clears it after a successful retry", async () => {
    const first = deferredInvoke<Message>("send_message");
    const second = deferredInvoke<Message>("send_message");
    mountChat({ slot: "111", cached: [makeMessage(1, { text: "target" })] });
    await settle();

    messageMenuAction(1, "Ответить");
    expect(query(".compose-bar .cb-text")?.textContent).toContain("target");

    typeDraft("with reply");
    clickSend();
    await settle();
    expect(lastCallOf("send_message")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      text: "with reply",
      replyTo: 1,
    });

    first.reject({ code: "TEST_FAIL", message: "boom" });
    await settle();
    expect(failedJob().textContent).toContain("with reply");
    // The reply bar is still there: nothing was sent yet.
    expect(query(".compose-bar .cb-text")?.textContent).toContain("target");

    click(".failed-job button.ghost");
    await settle();
    expect(lastCallOf("send_message")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      text: "with reply",
      replyTo: 1,
    });

    second.resolve(
      makeMessage(101, { outgoing: true, text: "with reply", peerId: 7 }),
    );
    await settle();

    expect(failedJobs()).toHaveLength(0);
    // The successful retry targeted this reply, so the quote is cleared.
    expect(query(".compose-bar")).toBeNull();
  });

  it("does not clear a reply the user changed while the send was in flight", async () => {
    const send = deferredInvoke<Message>("send_message");
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "first target" }), makeMessage(2, { text: "second target" })],
    });
    await settle();

    messageMenuAction(1, "Ответить");
    typeDraft("reply race");
    clickSend();
    await settle();
    expect(lastCallOf("send_message")?.args[0]).toMatchObject({ replyTo: 1 });

    // While the RPC is pending the user replies to another message instead.
    messageMenuAction(2, "Ответить");
    expect(query(".compose-bar .cb-text")?.textContent).toContain("second target");

    send.resolve(
      makeMessage(102, { outgoing: true, text: "reply race", peerId: 7 }),
    );
    await settle();

    // Identity check: the newer reply survives the stale send continuation.
    expect(query(".compose-bar .cb-text")?.textContent).toContain("second target");
  });

  it("preserves File, caption and reply through a failed send_file and its retry", async () => {
    const first = deferredInvoke<Message>("send_file");
    const second = deferredInvoke<Message>("send_file");
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "reply target" })],
    });
    await settle();

    messageMenuAction(1, "Ответить");

    const file = new File(["hello file"], "note.txt", { type: "text/plain" });
    const input = query("input.file-input") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [file],
    });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();

    expect(query(".sendbox")).not.toBeNull();
    typeInto(".sendbox textarea", "caption text");
    click(".sendbox .primary");
    await settle();

    expect(callsOf("send_file")).toHaveLength(1);
    const headers = (
      lastCallOf("send_file")?.args[1] as { headers: Record<string, string> }
    ).headers;
    expect(headers["x-caption"]).toBe("caption%20text");
    expect(headers["x-reply-to"]).toBe("1");
    expect(headers["x-name"]).toBe("note.txt");
    expect(headers["x-slot"]).toBe("111");

    first.reject({ code: "TEST_FAIL", message: "upload failed" });
    await settle();

    expect(failedJob().textContent).toContain("note.txt");
    expect(failedJob().textContent).toContain("upload failed");

    click(".failed-job button.ghost");
    await settle();

    expect(callsOf("send_file")).toHaveLength(2);
    const retryHeaders = (
      lastCallOf("send_file")?.args[1] as { headers: Record<string, string> }
    ).headers;
    expect(retryHeaders["x-caption"]).toBe("caption%20text");
    expect(retryHeaders["x-reply-to"]).toBe("1");
    expect(retryHeaders["x-name"]).toBe("note.txt");
    expect(retryHeaders["x-slot"]).toBe("111");

    second.resolve(
      makeMessage(103, {
        outgoing: true,
        kind: "document",
        fileName: "note.txt",
        peerId: 7,
      }),
    );
    await settle();

    expect(failedJobs()).toHaveLength(0);
    expect(view.handlers.onsent).toHaveBeenCalledTimes(1);
    expect(view.handlers.onsent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 103, fileName: "note.txt" }),
    );
  });
});