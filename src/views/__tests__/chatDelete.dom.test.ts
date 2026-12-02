import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { activateAccount } from "../../lib/ipc";
import {
  click,
  clickSend,
  failedJobs,
  maybeMessageElement,
  messageMenuAction,
  mountChat,
  query,
  settle,
  typeDraft,
} from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, deferredOutgoing, lastCallOf } from "../../lib/test-setup/tauri";

describe("Chat delete account binding (N-02/N-11)", () => {
  it("carries the captured slot and publishes nothing after a switch", async () => {
    const del = deferredInvoke<void>("delete_messages");
    const view = mountChat({ slot: "111", cached: [makeMessage(1, { text: "delete me" })] });
    await settle();

    messageMenuAction(1, "Удалить");
    expect(query(".confirm h2")?.textContent).toContain("Удалить сообщение?");
    click(".confirm .danger");
    await settle();

    expect(callsOf("delete_messages")).toHaveLength(1);
    expect(callsOf("delete_messages")[0].args[0]).toEqual({
      slot: "111",
      peerId: 7,
      ids: [1],
      forEveryone: false,
    });

    // The account changes while the irreversible RPC is in flight.
    activateAccount("222");
    del.resolve(undefined);
    await settle();

    // The job guard drops the continuation: the row stays, no error leaks.
    expect(maybeMessageElement(1)).not.toBeNull();
    expect(view.target.textContent).toContain("delete me");
    expect(query(".error[role=alert]")).toBeNull();
  });

  it("does not publish a delete error after a switch", async () => {
    const del = deferredInvoke<void>("delete_messages");
    mountChat({ slot: "111", cached: [makeMessage(1)] });
    await settle();

    messageMenuAction(1, "Удалить");
    click(".confirm .danger");
    await settle();
    expect(callsOf("delete_messages")).toHaveLength(1);

    activateAccount("222");
    del.reject({ code: "TEST_FAIL", message: "boom" });
    await settle();

    expect(query(".error[role=alert]")).toBeNull();
    expect(maybeMessageElement(1)).not.toBeNull();
  });

  it("removes the row when no switch happens", async () => {
    const del = deferredInvoke<void>("delete_messages");
    mountChat({ slot: "111", cached: [makeMessage(1)] });
    await settle();

    messageMenuAction(1, "Удалить");
    click(".confirm .danger");
    await settle();

    del.resolve(undefined);
    await settle();

    expect(maybeMessageElement(1)).toBeNull();
    expect(query(".error[role=alert]")).toBeNull();
  });
});

describe("Chat send account binding (N-02/N-11)", () => {
  it("carries the captured slot and drops the result after a switch", async () => {
    const send = deferredOutgoing();
    const view = mountChat({ slot: "111" });
    await settle();

    typeDraft("cross account");
    clickSend();
    await settle();

    expect(callsOf("submit_outgoing")).toHaveLength(1);
    expect(lastCallOf("submit_outgoing")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      topicId: null,
      submission: { kind: "text", body: "cross account", silent: false },
      replyTo: null,
    });

    activateAccount("222");
    send.resolve(makeMessage(100, { outgoing: true, text: "cross account", peerId: 7 }));
    await settle();

    // The sent row belongs to the old account: it must not appear here,
    // neither as a message nor as a failed job, and onsent must stay silent.
    expect(view.handlers.onsent).not.toHaveBeenCalled();
    expect(maybeMessageElement(100)).toBeNull();
    expect(failedJobs()).toHaveLength(0);
    expect(query(".error[role=alert]")).toBeNull();
  });
});

describe("Chat typing and pin account binding", () => {
  it("sends the typing notice with the captured slot", async () => {
    mountChat({ slot: "111" });
    await settle();

    typeDraft("hello");
    await settle();

    expect(callsOf("set_typing")).toHaveLength(1);
    expect(lastCallOf("set_typing")?.args[0]).toEqual({ slot: "111", peerId: 7 });
  });

  it("pins with the captured slot", async () => {
    mountChat({ slot: "111", cached: [makeMessage(1)] });
    await settle();

    messageMenuAction(1, "Закрепить");
    await settle();

    expect(callsOf("pin_message")).toHaveLength(1);
    expect(lastCallOf("pin_message")?.args[0]).toEqual({
      slot: "111",
      peerId: 7,
      messageId: 1,
      pinned: true,
    });
  });
});
