import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import MessageCleanerModal from "../MessageCleanerModal.svelte";
import ChannelFeedModal from "../ChannelFeedModal.svelte";
import MirrorModal from "../MirrorModal.svelte";
import { activateAccount, type FeedPost } from "../ipc";
import { mountChat, settle } from "../test-setup/chat";
import { makeDialog, makeMessage, makeSettings } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, resolveNext, stubCommand } from "../test-setup/tauri";

describe("Global audit Batch C regressions", () => {
  it("Chat suppresses auto mark_read on live incoming messages when Ghost Read is enabled", async () => {
    const view = mountChat({
      slot: "111",
      dialog: { id: 7, unread: 0 },
      cached: [makeMessage(1, { peerId: 7, text: "older" })],
      appSettings: makeSettings({ ghostRead: true }),
    });
    await settle();
    expect(callsOf("mark_read")).toHaveLength(0);

    view.component.receive({
      type: "message",
      message: makeMessage(2, { peerId: 7, text: "live incoming", outgoing: false }),
      peer: { title: "Alice", kind: "user", photoId: null },
      silent: false,
      hiddenByBlockList: false,
    });
    await settle();

    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it("MessageCleanerModal cancels the running slot on account switch rather than the new slot", async () => {
    activateAccount("slot-a");
    const purgeDef = deferredInvoke<void>("cleaner_purge_own");
    stubCommand("cleaner_cancel", undefined);

    const dialogA = makeDialog({ id: 101, title: "Chat A" });
    const dialogB = makeDialog({ id: 202, title: "Chat B" });
    const view = render(MessageCleanerModal, {
      props: {
        dialogs: [dialogA],
        initialPeerId: 101,
        slot: "slot-a",
        onclose: vi.fn(),
      },
    });
    await settle();

    const purgeBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Удалить мои сообщения"),
    );
    expect(purgeBtn).toBeTruthy();
    await fireEvent.click(purgeBtn!);
    await settle();

    const confirmBtn = Array.from(document.querySelectorAll(".confirm button")).find((b) =>
      b.textContent?.includes("Удалить"),
    );
    expect(confirmBtn).toBeTruthy();
    await fireEvent.click(confirmBtn!);
    await settle();
    expect(callsOf("cleaner_purge_own")).toHaveLength(1);

    // Switch account slot while purge is still running.
    activateAccount("slot-b");
    await view.rerender({
      dialogs: [dialogB],
      initialPeerId: null,
      slot: "slot-b",
      onclose: vi.fn(),
    });
    await settle();

    const cancelCalls = callsOf("cleaner_cancel");
    expect(cancelCalls.length).toBeGreaterThanOrEqual(1);
    expect(cancelCalls[0].args[0]).toEqual({ slot: "slot-a" });

    purgeDef.resolve(undefined);
    await settle();
  });

  it("ChannelFeedModal clears old slot posts immediately on account switch", async () => {
    const feedA: FeedPost[] = [
      {
        peerId: 500,
        peerTitle: "Secret Channel A",
        peerPhotoId: null,
        isLocal: false,
        message: makeMessage(10, { peerId: 500, text: "Account A post" }),
      },
    ];
    resolveNext("channel_feed", feedA);
    const feedB = deferredInvoke<FeedPost[]>("channel_feed");
    stubCommand("list_local_channels", []);

    const onopenpost = vi.fn();
    const view = render(ChannelFeedModal, {
      props: {
        accountSlot: "slot-a",
        dialogs: [makeDialog({ id: 500, kind: "channel", title: "Secret Channel A" })],
        onclose: vi.fn(),
        onopenpost,
      },
    });
    await settle();
    expect(document.body.textContent).toContain("Account A post");

    await view.rerender({
      accountSlot: "slot-b",
      dialogs: [],
      onclose: vi.fn(),
      onopenpost,
    });
    await settle();

    // While slot-b is still loading, slot-a's posts must already be cleared.
    expect(document.body.textContent).not.toContain("Account A post");
    feedB.resolve([]);
    await settle();
  });

  async function selectMirrorPair(srcVal: string, dstVal: string) {
    const selects = document.querySelectorAll<HTMLSelectElement>("select");
    for (const [sel, val] of [[selects[0], srcVal], [selects[1], dstVal]] as const) {
      const idx = Array.from(sel.options).findIndex((o) => o.value === val);
      sel.selectedIndex = idx;
      const orig = sel.querySelector.bind(sel);
      const spy = vi.spyOn(sel, "querySelector").mockImplementation((s: string) =>
        s === ":checked" ? sel.options[sel.selectedIndex] : orig(s));
      await fireEvent.change(sel);
      spy.mockRestore();
      await settle();
    }
  }

  it("MirrorModal follows a hidden page and stops on a non-advancing cursor", async () => {
    localStorage.clear();
    const pages = [
      { messages: [makeMessage(97, { peerId: 10 })], serverHeadId: 97, nextBeforeId: 95 },
      { messages: [], serverHeadId: 94, nextBeforeId: 79 },
      { messages: [makeMessage(77, { peerId: 10 })], serverHeadId: 77, nextBeforeId: 79 },
    ];
    stubCommand("history", () => pages.shift() ?? { messages: [], serverHeadId: null, nextBeforeId: null });
    stubCommand("forward_messages", { rows: [], skipped: 0, forwardedSourceIds: [77, 97] });
    render(MirrorModal, {
      props: {
        dialogs: [makeDialog({ id: 10, title: "Source" }), makeDialog({ id: 20, title: "Target" })],
        accountSlot: "slot-a",
        onclose: vi.fn(),
      },
    });
    await settle();
    await selectMirrorPair("10", "20");
    const prepareBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Подготовить",
    );
    await fireEvent.click(prepareBtn!);
    await settle();
    expect(callsOf("forward_messages")).toHaveLength(0);
    const confirmBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => /^Копировать \d+ сообщ\. в/.test(b.textContent?.trim() ?? ""),
    );
    await fireEvent.click(confirmBtn!);
    await settle();
    expect(callsOf("history").map((call) => call.args[0])).toEqual(
      [null, 95, 79].map((beforeId) => ({ slot: "slot-a", peerId: 10, beforeId, limit: 100 })),
    );
    expect(callsOf("forward_messages")).toHaveLength(1);
    expect(callsOf("forward_messages")[0].args[0]).toMatchObject({ ids: [77, 97], slot: "slot-a" });
  });

  it("MirrorModal persists dedup strictly under the captured source slot when switching mid-forward", async () => {
    localStorage.clear();
    const fwdDef = deferredInvoke<{ rows: unknown[]; skipped: number; forwardedSourceIds: number[] }>(
      "forward_messages",
    );
    stubCommand("history", () => [makeMessage(77, { peerId: 10, text: "hello" })]);

    const dialogsA = [
      makeDialog({ id: 10, title: "Source A" }),
      makeDialog({ id: 20, title: "Target A" }),
    ];
    const dialogsB = [
      makeDialog({ id: 30, title: "Source B" }),
      makeDialog({ id: 40, title: "Target B" }),
    ];
    const view = render(MirrorModal, {
      props: {
        dialogs: dialogsA,
        accountSlot: "slot-a",
        onclose: vi.fn(),
      },
    });
    await settle();
    await selectMirrorPair("10", "20");

    const prepareBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Подготовить",
    );
    expect(prepareBtn).toBeTruthy();
    await fireEvent.click(prepareBtn!);
    await settle();
    expect(callsOf("history")).toHaveLength(1);
    expect(callsOf("forward_messages")).toHaveLength(0);
    const confirmBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => /^Копировать \d+ сообщ\. в/.test(b.textContent?.trim() ?? ""),
    );
    expect(confirmBtn).toBeTruthy();
    await fireEvent.click(confirmBtn!);
    await settle();
    expect(callsOf("forward_messages")).toHaveLength(1);

    // Switch account slot while forward_messages is still in flight.
    await view.rerender({
      dialogs: dialogsB,
      accountSlot: "slot-b",
      onclose: vi.fn(),
    });
    await settle();

    fwdDef.resolve({ rows: [makeMessage(77)], skipped: 0, forwardedSourceIds: [77] });
    await settle();

    expect(localStorage.getItem("project_alpha:mirror:slot-a:10->20")).toContain("77");
    expect(localStorage.getItem("project_alpha:mirror:slot-b:30->40")).toBeNull();
    expect(localStorage.getItem("project_alpha:mirror:slot-b:10->20")).toBeNull();
  });
});
