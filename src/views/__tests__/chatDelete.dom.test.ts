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
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, deferredOutgoing, lastCallOf } from "../../lib/test-setup/tauri";

describe("Chat delete account binding (N-02/N-11)", () => {
  it.each([false, true])("sends the confirmed keepLocally=%s even when it matches the default", async (saveDeleted) => {
    const del = deferredInvoke<void>("delete_messages");
    const view = mountChat({ slot: "111", appSettings: makeSettings({ saveDeleted }),
      cached: [makeMessage(1, { text: "delete me" })] });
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
      keepLocally: saveDeleted,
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

  it("drops a selection confirmed after returning to the same account", async () => {
    mountChat({ slot: "111", cached: [makeMessage(1), makeMessage(2)] });
    await settle();
    messageMenuAction(1, "Выделить");
    click('.row[data-row-key="2"] .row-check');
    click(".select-bar .danger-text");
    activateAccount("222");
    activateAccount("111");
    click(".confirm .danger");
    await settle();
    expect(callsOf("delete_messages")).toHaveLength(0);
    expect(maybeMessageElement(1)).not.toBeNull();
    expect(maybeMessageElement(2)).not.toBeNull();
  });

  it.each([true, false])("removes only a confirmed batch when the error arrives first=%s", async (errorFirst) => {
    const del = deferredInvoke<void>("delete_messages");
    const ids = Array.from({ length: 101 }, (_, i) => i + 1);
    // Ten albums and one text row keep both endpoints in the mounted window.
    const cached = ids.map(id => id === 101 ? makeMessage(id) : makeMessage(id, {
      groupedId: String(Math.ceil(id / 10)), kind: "photo", text: "",
    }));
    const view = mountChat({ slot: "111", cached });
    await settle();
    messageMenuAction(101, "Выделить");
    click('.row[data-row-key="1"] .row-check');
    click(".select-bar .sb-action");
    click(".select-bar .danger-text");
    click(".confirm .danger");
    await settle();
    expect(callsOf("delete_messages")[0].args[0]).toMatchObject({ slot: "111", peerId: 7, ids });
    const reject = () => del.reject({ code: "PARTIAL_DELETE", message: "Удалено 100 из 101 сообщений" });
    const deliver = () => view.component.receive({ type: "deleted", peerId: 7, ids: ids.slice(0, 100), keepLocally: false });
    if (errorFirst) reject();
    else deliver();
    await settle();
    if (errorFirst) deliver();
    else reject();
    await settle();
    expect(view.target.textContent).toContain(
      "Удалено 100 из 101 сообщений. Некоторые сообщения не удалось удалить.",
    );
    expect(view.target.querySelectorAll(".message[data-key]")).toHaveLength(1);
    expect(maybeMessageElement(101)).not.toBeNull();
  });

  it("blocks overlapping deletes until the original request has failed or succeeded", async () => {
    const del = deferredInvoke<void>("delete_messages");
    mountChat({ slot: "111", cached: [makeMessage(1), makeMessage(2)] });
    await settle();
    messageMenuAction(1, "Удалить");
    click(".confirm .danger");
    await settle();
    messageMenuAction(1, "Выделить");
    click('.row[data-row-key="2"] .row-check');
    click(".select-bar .danger-text");
    expect(query(".confirm .danger")).toBeNull();
    expect(callsOf("delete_messages")).toHaveLength(1);
    del.reject(new Error("retry"));
    await settle();
    click(".select-bar .danger-text");
    expect(query(".confirm h2")?.textContent).toContain("Удалить 2 сообщ.");
  });

  it("keeps the bulk selection when the delete confirmation is cancelled or fails", async () => {
    const del = deferredInvoke<void>("delete_messages");
    mountChat({ slot: "111", cached: [makeMessage(1), makeMessage(2)] });
    await settle();

    messageMenuAction(1, "Выделить");
    await settle();
    click('.row[data-row-key="2"] .row-check');
    await settle();
    click(".select-bar .danger-text");
    expect(query(".sb-count")?.textContent).toContain("2");
    click(".confirm .ghost");
    expect(query(".confirm")).toBeNull();
    expect(query(".sb-count")?.textContent).toContain("2");

    click(".select-bar .danger-text");
    click(".confirm .danger");
    await settle();
    del.reject(new Error("temporary failure"));
    await settle();

    expect(query(".error[role=alert]")?.textContent).toContain("temporary failure");
    expect(query(".sb-count")?.textContent).toContain("2");
    expect(document.querySelectorAll(".row.selected")).toHaveLength(2);
  });

  it("rekeys a partially deleted selected album to its surviving message", async () => {
    const del = deferredInvoke<void>("delete_messages");
    const view = mountChat({ slot: "111", cached: [
      makeMessage(1, { groupedId: "album", kind: "photo", text: "" }),
      makeMessage(2, { groupedId: "album", kind: "photo", text: "" }),
    ] });
    await settle();

    messageMenuAction(1, "Выделить");
    await settle();
    click(".select-bar .danger-text");
    click(".confirm .danger");
    await settle();
    expect(callsOf("delete_messages")[0].args[0]).toMatchObject({ ids: [1, 2] });

    view.component.receive({ type: "deleted", peerId: 7, ids: [1], keepLocally: false });
    del.reject({ code: "PARTIAL_DELETE", message: "удалилось не всё" });
    await settle();

    expect(query(".sb-count")?.textContent).toContain("1");
    expect(document.querySelector('.row[data-row-key="2"]')?.classList.contains("selected")).toBe(true);
  });

  it("clears the selected rows after a successful bulk delete", async () => {
    const del = deferredInvoke<void>("delete_messages");
    mountChat({ slot: "111", cached: [makeMessage(1)] });
    await settle();

    messageMenuAction(1, "Выделить");
    await settle();
    click(".select-bar .danger-text");
    click(".confirm .danger");
    await settle();

    del.resolve(undefined);
    await settle();

    expect(maybeMessageElement(1)).toBeNull();
    expect(query(".select-bar")).toBeNull();
    expect(query(".error[role=alert]")).toBeNull();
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
