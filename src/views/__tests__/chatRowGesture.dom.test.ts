import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { settings } from "../../lib/settings.svelte";
import { messageMenuAction, messageElement, mountChat, query, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, lastCallOf, stubCommand } from "../../lib/test-setup/tauri";

async function doubleClick(id: number, child = "") {
  const target = document.querySelector(`.row[data-row-key="${id}"] ${child}`.trim());
  if (!target) throw new Error("Missing gesture target for row " + id);
  target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
  await settle();
}

describe("Chat author navigation", () => {
  it.each([false, true])("opens the author profile from a message (deleted: %s)", async (deleted) => {
    const { handlers } = mountChat({
      dialog: { id: -7, kind: "group" },
      cached: [makeMessage(1, { outgoing: false, senderId: 55, senderName: "Автор", deleted })],
    });
    await settle();
    const name = query('.row[data-row-key="1"] button.sender');
    const avatar = query('.row[data-row-key="1"] button.msg-avatar-btn');
    expect(name).not.toBeNull();
    expect(avatar).not.toBeNull();
    name!.click();
    avatar!.click();
    await settle();
    expect(handlers.onopenprofile.mock.calls).toEqual([[55], [55]]);
    expect(handlers.onopenchat).not.toHaveBeenCalled();
    expect(query(".compose-bar")).toBeNull();
  });
});

describe("Chat row double-click", () => {
  afterEach(() => {
    document.getSelection()?.removeAllRanges();
    vi.unstubAllGlobals();
  });

  it("ignores service rows and rows in multi-select mode", async () => {
    settings.doubleTapIncoming = "reply";
    mountChat({ cached: [
      makeMessage(1, { outgoing: false, kind: "service" }),
      makeMessage(2, { outgoing: false }),
    ] });
    await settle();
    await doubleClick(1);
    expect(query(".compose-bar")).toBeNull();
    messageMenuAction(2, "Выделить");
    await settle();
    expect(query('.row[data-row-key="2"].selected')).not.toBeNull();
    await doubleClick(2);
    expect(query(".compose-bar")).toBeNull();
  });

  it("blocks copying and repeating protected rows but allows both for ordinary text", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    settings.doubleTapIncoming = "copy";
    settings.doubleTapOutgoing = "repeat";
    mountChat({ cached: [
      makeMessage(1, { outgoing: false, text: "private", exportProtected: true }),
      makeMessage(2, { outgoing: true, text: "private", exportProtected: true }),
      makeMessage(3, { outgoing: false, text: "copy me" }),
      makeMessage(4, { outgoing: true, text: "repeat me" }),
    ] });
    await settle();
    await doubleClick(1);
    await doubleClick(2);
    expect(writeText).not.toHaveBeenCalled();
    expect(callsOf("submit_outgoing")).toHaveLength(0);
    await doubleClick(3);
    await doubleClick(4);
    expect(writeText).toHaveBeenCalledWith("copy me");
    expect(lastCallOf("submit_outgoing")?.args[0]).toMatchObject({
      peerId: 7, submission: { body: "repeat me" },
    });
  });

  it.each(["deleted", "ephemeral"] as const)("blocks copying, repeating and saving %s rows", async (flag) => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    settings.doubleTapIncoming = "copy";
    settings.doubleTapOutgoing = "repeat";
    stubCommand("forward_messages", () => ({}));
    mountChat({ cached: [
      makeMessage(1, { outgoing: false, text: "incoming", [flag]: true }),
      makeMessage(2, { outgoing: true, text: "outgoing", [flag]: true }),
    ] });
    await settle();
    await doubleClick(1);
    await doubleClick(2);
    settings.doubleTapIncoming = "save";
    await doubleClick(1);
    expect(writeText).not.toHaveBeenCalled();
    expect(callsOf("submit_outgoing")).toHaveLength(0);
    expect(callsOf("forward_messages")).toHaveLength(0);
  });

  it("saves to the active account's Saved Messages", async () => {
    settings.doubleTapIncoming = "save";
    stubCommand("forward_messages", () => ({}));
    mountChat({ slot: "111", cached: [makeMessage(1, { outgoing: false })] });
    await settle();
    await doubleClick(1);
    expect(lastCallOf("forward_messages")?.args[0]).toMatchObject({
      slot: "111", fromPeerId: 7, ids: [1], toPeerId: 111,
    });
  });

  it("does not use the save shortcut to forward protected content", async () => {
    settings.doubleTapIncoming = "save";
    stubCommand("forward_messages", () => ({}));
    mountChat({ slot: "111", cached: [makeMessage(1, { outgoing: false, exportProtected: true })] });
    await settle();
    await doubleClick(1);
    expect(callsOf("forward_messages")).toHaveLength(0);
  });

  it("does not forward protected content through configured double-right-click", async () => {
    const { handlers } = mountChat({
      cached: [makeMessage(1, { outgoing: false, exportProtected: true })],
      commandOverrides: {
        "message.reply": null,
        "message.copy": null,
        "message.forward": [{ kind: "mouse", button: 2, clicks: 2 }],
      },
    });
    await settle();
    // The owning callback is available through the shared test helper mount.
    // Exercise the gesture with two native contextmenu events on one row.
    const target = document.querySelector<HTMLElement>('.row[data-row-key="1"]')!;
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    await settle();
    expect(callsOf("forward_messages")).toHaveLength(0);
    expect(handlers.onforward).not.toHaveBeenCalled();
  });

  it("respects a selected range and lets the user double-click a row after collapsing it", async () => {
    settings.doubleTapIncoming = "reply";
    mountChat({ cached: [
      makeMessage(1, { outgoing: false, text: "first" }),
      makeMessage(2, { outgoing: false, text: "second" }),
    ] });
    await settle();
    await doubleClick(1, ".text");
    expect(query(".compose-bar")).toBeNull();
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(messageElement(1).querySelector(".text")!);
    selection.addRange(range);
    expect(selection.toString()).toContain("first");
    await doubleClick(2);
    expect(query(".compose-bar")).toBeNull();
    selection.collapseToEnd();
    await doubleClick(2);
    expect(query(".compose-bar")?.textContent).toContain("second");
  });

  it("edits only the live outgoing row and respects the disabled incoming gesture", async () => {
    settings.doubleTapIncoming = "none";
    settings.doubleTapOutgoing = "edit";
    mountChat({ cached: [
      makeMessage(1, { outgoing: false }),
      makeMessage(2, { outgoing: true, deleted: true, text: "removed" }),
      makeMessage(3, { outgoing: true, text: "editable" }),
    ] });
    await settle();
    await doubleClick(1);
    await doubleClick(2);
    expect(query(".compose-bar")).toBeNull();
    await doubleClick(3);
    expect((query("footer textarea") as HTMLTextAreaElement).value).toBe("editable");
  });

  it("toggles the first allowed quick reaction and ignores a nested reaction button", async () => {
    settings.doubleTapIncoming = "react";
    stubCommand("allowed_reactions", () => ["😢", "🔥"]);
    mountChat({ cached: [makeMessage(1, { outgoing: false })] });
    await settle();
    await doubleClick(1);
    expect(lastCallOf("react")?.args[0]).toMatchObject({ emoji: "🔥", messageId: 1, peerId: 7 });
    await doubleClick(1, ".reaction.mine");
    expect(callsOf("react")).toHaveLength(1);
    await doubleClick(1);
    expect(lastCallOf("react")?.args[0]).toMatchObject({ emoji: "", messageId: 1 });
    expect(query(".reaction.mine")).toBeNull();
  });

  it("does not react when the chat disables all reactions", async () => {
    settings.doubleTapIncoming = "react";
    stubCommand("allowed_reactions", () => []);
    mountChat({ cached: [makeMessage(1, { outgoing: false })] });
    await settle();
    await doubleClick(1);
    expect(callsOf("react")).toHaveLength(0);
    expect(query(".reaction.mine")).toBeNull();
  });

  it("does not send a reaction to a locally retained deleted message", async () => {
    settings.doubleTapIncoming = "react";
    mountChat({ cached: [makeMessage(1, {
      outgoing: false, deleted: true, reactions: [{ emoji: "🔥", count: 1, mine: false }],
    })] });
    await settle();
    expect((query(".reaction") as HTMLButtonElement).disabled).toBe(true);
    await doubleClick(1);
    expect(callsOf("react")).toHaveLength(0);
    expect(query(".reaction.mine")).toBeNull();
  });
});
