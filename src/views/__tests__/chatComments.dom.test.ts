import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { activateAccount } from "../../lib/ipc";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

const info = { discussionPeerId: 9001, topMsgId: 100 };
const empty = { rows: [], total: 0, nextOffsetId: null, hasMore: false };

async function openThread() {
  const view = mountChat({ dialog: { kind: "channel" }, cached: [makeMessage(1, { comments: true, repliesCount: 0 })] });
  await settle();
  view.target.querySelector<HTMLButtonElement>(".comments-btn")!.click();
  await settle();
  return view;
}

describe("comments scoped to the active post", () => {
  it.each(["close", "account", "reopen"])("does not follow a stale discussion with a replies request after %s", async (action) => {
    const first = deferredInvoke<typeof info>("get_discussion_message");
    stubCommand("get_discussion_message", { ...info, topMsgId: 101 });
    stubCommand("get_replies", empty);
    const view = await openThread();
    expect(callsOf("get_discussion_message")).toHaveLength(1);
    if (action === "account") activateAccount("222");
    else {
      document.querySelector<HTMLButtonElement>(".comments-panel .sheet-close-btn")!.click();
      await settle();
      if (action === "reopen") {
        view.target.querySelector<HTMLButtonElement>(".comments-btn")!.click();
        await settle();
      }
    }
    first.resolve(info);
    await settle();
    expect(callsOf("get_replies").map((entry) => entry.args[0])).toEqual(action === "reopen"
      ? [expect.objectContaining({ msgId: 101 })] : []);
  });

  it("retains the server count when a live post update precedes the send receipt", async () => {
    stubCommand("get_discussion_message", info);
    stubCommand("get_replies", empty);
    const pending = deferredInvoke("send_message");
    const view = await openThread();
    const textarea = document.querySelector<HTMLTextAreaElement>(".comments-panel .composer-input")!;
    textarea.value = "reply";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(callsOf("send_message")).toHaveLength(1);
    view.component.receive({ type: "edited", message: makeMessage(1, { comments: true, repliesCount: 1 }) });
    await settle();
    pending.resolve(makeMessage(101, { outgoing: true, peerId: 9001, text: "reply" }));
    await settle();
    expect(view.target.querySelector(".comments-btn")?.textContent).toContain("1 комментарий");
    expect(document.querySelector(".comments-count")?.textContent).toContain("1 комментарий");
  });
});
