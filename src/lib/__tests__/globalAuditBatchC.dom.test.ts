import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import MessageCleanerModal from "../MessageCleanerModal.svelte";
import ChannelFeedModal from "../ChannelFeedModal.svelte";
import MirrorModal from "../MirrorModal.svelte";
import { activateAccount, type ChannelFeedItem } from "../ipc";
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
      peer: { title: "Alice", kind: "user", photoId: null, muted: false },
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

    const dialogA = makeDialog({ id: 101, name: "Chat A" });
    const dialogB = makeDialog({ id: 202, name: "Chat B" });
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
    const feedA: ChannelFeedItem[] = [
      {
        peerId: 500,
        peerTitle: "Secret Channel A",
        peerPhotoId: null,
        isLocal: false,
        message: makeMessage(10, { peerId: 500, text: "Account A post" }),
      },
    ];
    resolveNext("channel_feed", feedA);
    const feedB = deferredInvoke<ChannelFeedItem[]>("channel_feed");
    stubCommand("list_local_channels", []);

    const onopenpost = vi.fn();
    const view = render(ChannelFeedModal, {
      props: {
        accountSlot: "slot-a",
        dialogs: [makeDialog({ id: 500, kind: "channel", name: "Secret Channel A" })],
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

  it("MirrorModal persists dedup strictly under the captured source slot when switching mid-forward", async () => {
    localStorage.clear();
    const fwdDef = deferredInvoke<{ rows: unknown[]; skipped: number; forwardedSourceIds: number[] }>(
      "forward_messages",
    );
    stubCommand("history", () => [makeMessage(77, { peerId: 10, text: "hello" })]);

    const dialogsA = [
      makeDialog({ id: 10, name: "Source A" }),
      makeDialog({ id: 20, name: "Target A" }),
    ];
    const dialogsB = [
      makeDialog({ id: 30, name: "Source B" }),
      makeDialog({ id: 40, name: "Target B" }),
    ];
    const view = render(MirrorModal, {
      props: {
        dialogs: dialogsA,
        accountSlot: "slot-a",
        onclose: vi.fn(),
      },
    });
    await settle();

    const startBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Начать",
    );
    expect(startBtn).toBeTruthy();
    await fireEvent.click(startBtn!);
    await settle();
    expect(callsOf("history")).toHaveLength(1);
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

    expect(localStorage.getItem("kyus:mirror:slot-a:10->20")).toContain("77");
    expect(localStorage.getItem("kyus:mirror:slot-b:30->40")).toBeNull();
    expect(localStorage.getItem("kyus:mirror:slot-b:10->20")).toBeNull();
  });
});
