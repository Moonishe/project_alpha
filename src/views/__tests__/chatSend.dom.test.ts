import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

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
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, deferredOutgoing, lastCallOf, stubCommand } from "../../lib/test-setup/tauri";

describe("Chat outgoing payload preservation", () => {
  it.each(["GIF", "sticker"] as const)("keeps per-file spoiler flags when confirming a %s album", async (kind) => {
    const isGif = kind === "GIF";
    stubCommand("submit_outgoing", () => ({ queued: false, messages: [makeMessage(401, { outgoing: true })] }));
    const view = mountChat({
      slot: "111",
      appSettings: makeSettings({ askBeforeSendingGif: isGif, askBeforeSendingSticker: !isGif }),
    });
    await settle();

    const extension = isGif ? "gif" : "webp";
    const mime = isGif ? "image/gif" : "image/webp";
    const first = new File(["media-a"], `one.${extension}`, { type: mime });
    const second = new File(["media-b"], `two.${extension}`, { type: mime });
    const input = query("input.file-input") as HTMLInputElement;
    Object.defineProperty(input, "files", { configurable: true, value: [first, second] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();

    const spoilerButtons = [...document.querySelectorAll<HTMLButtonElement>("button.spoiler-btn")];
    expect(spoilerButtons).toHaveLength(2);
    await spoilerButtons[0].click();
    await settle();
    await view.target.querySelector<HTMLButtonElement>(".primary")?.click();
    await settle();

    const confirm = document.querySelector<HTMLButtonElement>('.confirm button.primary');
    expect(confirm).not.toBeNull();
    await confirm!.click();
    await settle();

    const payload = lastCallOf("submit_outgoing")?.args[0] as {
      submission?: { files?: Array<{ spoiler?: boolean }> };
    };
    expect(payload.submission?.files?.map((file) => file.spoiler)).toEqual([true, false]);
  });

  it.each(["GIF", "sticker"] as const)("restores per-file spoilers when a %s confirmation is canceled", async (kind) => {
    const isGif = kind === "GIF";
    const view = mountChat({
      slot: "111",
      appSettings: makeSettings({ askBeforeSendingGif: isGif, askBeforeSendingSticker: !isGif }),
    });
    await settle();

    const extension = isGif ? "gif" : "webp";
    const mime = isGif ? "image/gif" : "image/webp";
    const first = new File(["media-a"], `one.${extension}`, { type: mime });
    const second = new File(["media-b"], `two.${extension}`, { type: mime });
    const input = query("input.file-input") as HTMLInputElement;
    Object.defineProperty(input, "files", { configurable: true, value: [first, second] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();

    const spoilerButtons = [...document.querySelectorAll<HTMLButtonElement>("button.spoiler-btn")];
    await spoilerButtons[0].click();
    await settle();
    await view.target.querySelector<HTMLButtonElement>(".primary")?.click();
    await settle();
    await document.querySelector<HTMLButtonElement>(".confirm button.ghost")?.click();
    await settle();

    const restored = [...document.querySelectorAll<HTMLButtonElement>("button.spoiler-btn")];
    expect(restored.map((button) => button.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
  });

  it.each(["sent", "queued", "switched", "rejected"])(
    "keeps one retry across remounts until the outbox answers (%s)",
    async (mode) => {
      const first = deferredOutgoing();
      const retry = deferredInvoke("submit_outgoing");
      const original = mountChat({ slot: "111" });
      await settle();
      typeDraft("one receipt only");
      clickSend();
      await settle();
      first.reject({ code: "STORAGE_BUSY", message: "busy" });
      await settle();
      click(".failed-job button.ghost");
      await settle();
      expect(callsOf("submit_outgoing")).toHaveLength(2);
      original.unmount();
      if (mode === "switched") {
        const other = mountChat({ slot: "222" });
        await settle();
        expect(failedJobs()).toHaveLength(0);
        other.unmount();
      }
      const returned = mountChat({ slot: "111" });
      await settle();
      const button = query(".failed-job button.ghost") as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      button.click();
      await settle();
      expect(callsOf("submit_outgoing")).toHaveLength(2);
      if (mode === "rejected") retry.reject({ code: "STORAGE_BUSY", message: "still busy" });
      else if (mode === "queued") retry.resolve({ queued: true, messages: [] });
      else retry.resolve({ queued: false, messages: [makeMessage(101, { outgoing: true, text: "one receipt only", peerId: 7 })] });
      await settle();
      if (mode === "rejected") {
        expect(failedJob().textContent).toContain("STORAGE_BUSY");
        expect((query(".failed-job button.ghost") as HTMLButtonElement).disabled).toBe(false);
      } else {
        expect(failedJobs()).toHaveLength(0);
      }
      expect(returned.handlers.onsent).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])("isolates a late retry failure across a switch (wipe=%s)", async (wipe) => {
    const first = deferredOutgoing();
    const retry = deferredOutgoing();
    const original = mountChat({ slot: "111" });
    await settle();
    typeDraft("original account");
    clickSend();
    await settle();
    first.reject({ code: "STORAGE_BUSY", message: "first error" });
    await settle();
    click(".failed-job button.ghost");
    await settle();
    original.unmount();
    const other = mountChat({ slot: "222" });
    await settle();
    if (wipe) (await import("../../lib/failedOutgoing.svelte")).clearFailedOutgoing("111");
    retry.reject({ code: "STORAGE_BUSY", message: "second error" });
    await settle();
    expect(failedJobs()).toHaveLength(0);
    expect(other.target.textContent).not.toContain("STORAGE_BUSY");
    other.unmount();
    mountChat({ slot: "111" });
    await settle();
    if (wipe) expect(failedJobs()).toHaveLength(0);
    else expect(failedJob().textContent).toContain("STORAGE_BUSY");
  });

  it("keeps a failed text payload and retries it unchanged", async () => {
    const first = deferredOutgoing();
    const second = deferredOutgoing();
    const view = mountChat({ slot: "111" });
    await settle();

    typeDraft("hello retry");
    clickSend();
    await settle();

    expect(callsOf("submit_outgoing")).toHaveLength(1);
    expect(lastCallOf("submit_outgoing")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      submission: { kind: "text", body: "hello retry", silent: false },
      topicId: null,
      replyTo: null,
    });

    first.reject({ code: "TEST_FAIL", message: "boom" });
    await settle();

    expect(failedJob().textContent).toContain("Не отправлено: hello retry");
    expect(failedJob().textContent).toContain("TEST_FAIL");
    expect(failedJob().textContent).not.toContain("boom");

    click(".failed-job button.ghost");
    await settle();

    expect(callsOf("submit_outgoing")).toHaveLength(2);
    expect(lastCallOf("submit_outgoing")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      submission: { kind: "text", body: "hello retry", silent: false },
      topicId: null,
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
    const first = deferredOutgoing();
    const second = deferredOutgoing();
    mountChat({ slot: "111", cached: [makeMessage(1, { text: "target" })] });
    await settle();

    messageMenuAction(1, "Ответить");
    expect(query(".compose-bar .cb-text")?.textContent).toContain("target");

    typeDraft("with reply");
    clickSend();
    await settle();
    expect(lastCallOf("submit_outgoing")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      submission: { kind: "text", body: "with reply", silent: false },
      topicId: null,
      replyTo: 1,
    });

    first.reject({ code: "TEST_FAIL", message: "boom" });
    await settle();
    expect(failedJob().textContent).toContain("with reply");
    // The reply bar is still there: nothing was sent yet.
    expect(query(".compose-bar .cb-text")?.textContent).toContain("target");

    click(".failed-job button.ghost");
    await settle();
    expect(lastCallOf("submit_outgoing")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      submission: { kind: "text", body: "with reply", silent: false },
      topicId: null,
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
    const send = deferredOutgoing();
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "first target" }), makeMessage(2, { text: "second target" })],
    });
    await settle();

    messageMenuAction(1, "Ответить");
    typeDraft("reply race");
    clickSend();
    await settle();
    expect(lastCallOf("submit_outgoing")?.args[0]).toMatchObject({ replyTo: 1 });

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

  it("preserves File, caption and reply when persisting the outgoing file fails", async () => {
    const first = deferredOutgoing();
    const second = deferredOutgoing();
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

    expect(callsOf("submit_outgoing")).toHaveLength(1);
    const payload = lastCallOf("submit_outgoing")?.args[0];
    expect(payload).toMatchObject({
      slot: "111", replyTo: 1,
      submission: { kind: "files", caption: "caption text", files: [{ name: "note.txt", size: file.size }] },
    });

    first.reject({ code: "TEST_FAIL", message: "upload failed" });
    await settle();

    expect(failedJob().textContent).toContain("note.txt");
    expect(failedJob().textContent).toContain("TEST_FAIL");
    expect(failedJob().textContent).not.toContain("upload failed");

    click(".failed-job button.ghost");
    await settle();

    expect(callsOf("submit_outgoing")).toHaveLength(2);
    expect(lastCallOf("submit_outgoing")?.args[0]).toEqual(payload);
    expect(callsOf("stage_file")).toHaveLength(2);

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

  it("hides an attachment failure from a switched chat/account scope and does not cross-contaminate peer retries", async () => {
    const pending = deferredOutgoing();
    const view = mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();

    const file = new File(["payload"], "report.pdf", { type: "application/pdf" });
    const input = query('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    click(".sendbox .primary");
    await settle();

    expect(callsOf("submit_outgoing")).toHaveLength(1);
    expect(lastCallOf("submit_outgoing")?.args[0]).toMatchObject({ slot: "111", peerId: 7 });

    // Switch account before the failure rejects: the old account's failure must not appear in slot 222.
    const { activateAccount } = await import("../../lib/ipc");
    activateAccount("222");
    pending.reject({ code: "OFFLINE", message: "disconnected" });
    await settle();
    expect(failedJobs()).toHaveLength(0);
    view.unmount();
  });

  it("preserves a failed attachment across Chat unmount/remount for the same scope and clears it on slot wipe", async () => {
    const first = deferredOutgoing();
    const second = deferredOutgoing();
    const view = mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();

    const file = new File(["persist-me"], "brief.pdf", { type: "application/pdf" });
    const input = query('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    click(".sendbox .primary");
    await settle();
    expect(callsOf("submit_outgoing")).toHaveLength(1);

    // User leaves chat 7 (Chat unmounts) before outbox rejects.
    view.unmount();
    first.reject({ code: "STORAGE_BUSY", message: "disk busy" });
    await settle();

    // Opening another peer in the same slot must NOT show chat 7's failed upload.
    const otherPeer = mountChat({ slot: "111", dialog: { id: 8 } });
    await settle();
    expect(failedJobs()).toHaveLength(0);
    otherPeer.unmount();

    // Returning to chat 7 restores the retry banner with original file & scope.
    const returned = mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();
    expect(failedJobs()).toHaveLength(1);
    expect(failedJob().textContent).toContain("brief.pdf");
    expect(failedJob().textContent).toContain("STORAGE_BUSY");

    click(".failed-job button.ghost");
    await settle();
    expect(callsOf("submit_outgoing")).toHaveLength(2);
    expect(lastCallOf("submit_outgoing")?.args[0]).toMatchObject({ slot: "111", peerId: 7 });
    second.resolve(makeMessage(205, { outgoing: true, kind: "document", fileName: "brief.pdf", peerId: 7 }));
    await settle();
    expect(failedJobs()).toHaveLength(0);
    returned.unmount();

    // Slot wipe clears any lingering failures for that slot without touching another slot.
    const { recordFailedOutgoing, failedOutgoingForScope } = await import("../../lib/failedOutgoing.svelte");
    const { clearSlotWebData } = await import("../../lib/slotWipe");
    recordFailedOutgoing({ kind: "text", text: "a", reply: null }, "err", { slot: "111", peerId: 7, topicId: null });
    recordFailedOutgoing({ kind: "text", text: "b", reply: null }, "err", { slot: "222", peerId: 7, topicId: null });
    clearSlotWebData("111");
    expect(failedOutgoingForScope({ slot: "111", peerId: 7, topicId: null })).toHaveLength(0);
    expect(failedOutgoingForScope({ slot: "222", peerId: 7, topicId: null })).toHaveLength(1);
  });
});
