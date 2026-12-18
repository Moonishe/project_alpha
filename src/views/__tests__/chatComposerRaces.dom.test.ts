import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { activateAccount } from "../../lib/ipc";
import { click, clickSend, messageMenuAction, mountChat, pressEnter, query, settle, typeDraft } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, deferredOutgoing, lastCallOf } from "../../lib/test-setup/tauri";

function composer() {
  return query("footer textarea") as HTMLTextAreaElement;
}

function startChat() {
  return mountChat({
    initialDraft: "unsent draft",
    cached: [
      makeMessage(1, { outgoing: true, text: "original", edited: true }),
      makeMessage(2, { outgoing: true, text: "other" }),
    ],
  });
}

function submitEdit() {
  messageMenuAction(1, "Изменить");
  typeDraft("submitted edit");
  pressEnter();
  expect(callsOf("edit_message")).toHaveLength(1);
}

describe("Chat composer async ownership", () => {
  it("keeps typing while saving an edit and uses the accepted text as the next comparison", async () => {
    const pending = deferredInvoke("edit_message");
    startChat();
    await settle();
    submitEdit();
    typeDraft("original");
    pending.resolve({ text: "submitted edit", entities: [] });
    await settle();
    expect(query('.message[data-key="1"] .rich')?.textContent).toBe("submitted edit");
    expect(composer().value).toBe("original");
    expect(query(".compose-bar .cb-title")?.textContent).toBe("Редактирование");
    pressEnter();
    await settle();
    expect(callsOf("edit_message")).toHaveLength(2);
    expect(lastCallOf("edit_message")?.args[0]).toMatchObject({ messageId: 1, text: "original" });
    expect(composer().value).toBe("unsent draft");
  });

  it.each(["reply", "edit", "reopen"])("keeps a newer %s context after a late edit", async (action) => {
    const pending = deferredInvoke("edit_message");
    startChat();
    await settle();
    submitEdit();
    click(".compose-bar .cb-x");
    messageMenuAction(action === "reopen" ? 1 : 2, action === "reply" ? "Ответить" : "Изменить");
    typeDraft("submitted edit");
    pending.resolve({ text: "submitted edit", entities: [] });
    await settle();
    expect(query(".compose-bar .cb-title")?.textContent).toContain(action === "reply" ? "Ответ" : "Редактирование");
    expect(composer().value).toBe("submitted edit");
  });

  it("keeps an acknowledged second edit across a late history refresh", async () => {
    const history = deferredInvoke("history");
    const pending = deferredInvoke("edit_message");
    startChat();
    await settle();
    submitEdit();
    pending.resolve({ text: "submitted edit", entities: [] });
    await settle();
    history.resolve([makeMessage(1, { outgoing: true, text: "original", edited: true })]);
    await settle();
    expect(query('.message[data-key="1"] .rich')?.textContent).toBe("submitted edit");
  });

  it("clears the sent draft behind an edit without touching the editing field", async () => {
    const pending = deferredOutgoing();
    startChat();
    await settle();
    clickSend();
    messageMenuAction(1, "Изменить");
    typeDraft("unsent draft");
    pending.resolve(makeMessage(3, { outgoing: true, text: "unsent draft" }));
    await settle();
    expect(composer().value).toBe("unsent draft");
    click(".compose-bar .cb-x");
    expect(composer().value).toBe("");
  });

  it.each(["accepted", "queued", "changed", "retyped"])("owns the original draft on retry (%s)", async (mode) => {
    const first = deferredOutgoing();
    const retry = deferredInvoke("submit_outgoing");
    startChat();
    await settle();
    clickSend();
    first.reject(new Error("outbox busy"));
    await settle();
    expect(composer().value).toBe("unsent draft");
    click(".failed-job button.ghost");
    if (mode === "changed" || mode === "retyped") typeDraft("later");
    if (mode === "retyped") typeDraft("unsent draft");
    retry.resolve(mode === "queued" ? { queued: true, messages: [] } : {
      queued: false, messages: [makeMessage(3, { outgoing: true, text: "unsent draft" })],
    });
    await settle();
    expect(query(".failed-job")).toBeNull();
    expect(composer().value).toBe(mode === "changed" ? "later" : mode === "retyped" ? "unsent draft" : "");
  });

  it("allows new sends after a failed logout and ignores the abandoned send's result", async () => {
    const first = deferredOutgoing();
    const next = deferredOutgoing();
    const view = startChat();
    await settle();
    clickSend();
    activateAccount("");
    activateAccount(view.slot);
    (view.component as typeof view.component & { resumeAfterFailedLogout(): void }).resumeAfterFailedLogout();
    await settle();
    typeDraft("try again");
    clickSend();
    expect(callsOf("submit_outgoing")).toHaveLength(2);
    first.resolve(makeMessage(3, { outgoing: true, text: "unsent draft" }));
    await settle();
    expect(composer().value).toBe("try again");
    expect((query("footer button.send") as HTMLButtonElement).disabled).toBe(true);
    expect(view.handlers.onsent).not.toHaveBeenCalled();
    next.resolve(makeMessage(4, { outgoing: true, text: "try again" }));
    await settle();
    expect(composer().value).toBe("");
    expect(view.handlers.onsent).toHaveBeenCalledTimes(1);
  });
});
